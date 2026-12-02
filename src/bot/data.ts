// Reading the exported data (layout: format.ts) for the engine: strategy
// rows and card groups, from pieces fetched through a `Source` (the
// network, the phone's saved files, or local files in Node), decoded,
// checked and kept in a memory cache.
import { decompress } from 'fzstd';
import { canonical, handMap } from './canon';
import { boardRank, HANDS } from './cards';
import { crc32 } from './crc32';
import {
  findIndexPiece,
  findSorted,
  GROUP_ROWS,
  pathKey,
  readGroupsHeader,
  readIndexPiece,
  readTableHeader,
  STRATEGY_PIECE,
  type GroupsHeader,
  type IndexRecord,
  type Manifest,
  type PieceRef,
  type TableHeader,
} from './format';
import { BUCKETS, type Depth, type TableData } from './table';
import { child, expand, portionActions, portionOffset, root, type Expanded, type Node } from './tree';

/** Where packed bytes come from. */
export interface Source {
  /** `length` bytes at `offset` of pack `name`. */
  read(name: string, offset: number, length: number, opts?: { reload?: boolean }): Promise<Uint8Array>;
}

export class CorruptPiece extends Error {}

/** A memory cache of decoded blocks, bounded in bytes, least recently used out. */
class Lru<V extends { byteLength: number } | object> {
  private m = new Map<string, { v: V; size: number }>();
  private bytes = 0;
  private limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  get(k: string): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    this.m.delete(k);
    this.m.set(k, e);
    return e.v;
  }
  set(k: string, v: V, size: number) {
    const old = this.m.get(k);
    if (old) {
      this.bytes -= old.size;
      this.m.delete(k);
    }
    this.m.set(k, { v, size });
    this.bytes += size;
    for (const [key, e] of this.m) {
      if (this.bytes <= this.limit || this.m.size <= 1) break;
      this.m.delete(key);
      this.bytes -= e.size;
    }
  }
}

export class ExportData implements TableData {
  readonly manifest: Manifest;
  private source: Source;
  private pieces: Lru<Uint8Array>;
  private inflight = new Map<string, Promise<Uint8Array>>();
  private headers = new Map<string, Promise<TableHeader>>();
  private groupHeaders = new Map<number, Promise<GroupsHeader>>();
  private portions = new Map<string, number>();

  constructor(manifest: Manifest, source: Source, cacheBytes = 64 << 20) {
    this.manifest = manifest;
    this.source = source;
    this.pieces = new Lru<Uint8Array>(cacheBytes);
  }

  /** A piece's decoded bytes (cached; refetched once if it fails its check). */
  piece(ref: PieceRef): Promise<Uint8Array> {
    const key = `${ref[0]}:${ref[1]}`;
    const hit = this.pieces.get(key);
    if (hit) return Promise.resolve(hit);
    let p = this.inflight.get(key);
    if (!p) {
      p = this.load(ref).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private async load(ref: PieceRef): Promise<Uint8Array> {
    const [pack, offset, length, crc] = ref;
    const name = this.manifest.packs[pack].name;
    for (let attempt = 0; ; attempt++) {
      const packed = await this.source.read(name, offset, length, { reload: attempt > 0 });
      let out: Uint8Array | null = null;
      try {
        if (packed.length === length) out = decompress(packed);
      } catch {
        out = null;
      }
      if (out && crc32(out) === crc) {
        this.pieces.set(`${pack}:${offset}`, out, out.byteLength);
        return out;
      }
      if (attempt >= 1) throw new CorruptPiece(`piece ${pack}:${offset} is corrupt`);
    }
  }

  tableHeader(key: string): Promise<TableHeader> {
    let h = this.headers.get(key);
    if (!h) {
      const t = this.manifest.tables[key];
      if (!t) return Promise.reject(new Error(`no table ${key}`));
      h = this.piece(t.header).then(readTableHeader);
      h.catch(() => this.headers.delete(key));
      this.headers.set(key, h);
    }
    return h;
  }

  groupsHeader(street: 1 | 2 | 3): Promise<GroupsHeader> {
    let h = this.groupHeaders.get(street);
    if (!h) {
      const ref = this.manifest.groups[(['', 'flop', 'turn', 'river'] as const)[street] as 'flop' | 'turn' | 'river'];
      h = this.piece(ref).then(readGroupsHeader);
      h.catch(() => this.groupHeaders.delete(street));
      this.groupHeaders.set(street, h);
    }
    return h;
  }

  /** The index record at `path` of a table. */
  async record(key: string, path: readonly number[]): Promise<IndexRecord> {
    const h = await this.tableHeader(key);
    const k = pathKey(path);
    const i = findIndexPiece(h.first, k);
    if (i < 0) throw new Error(`${key}: no index piece for ${k}`);
    const recs = readIndexPiece(await this.piece(h.index[i]));
    let lo = 0;
    let hi = recs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (recs[mid].path === k) return recs[mid];
      if (recs[mid].path < k) lo = mid + 1;
      else hi = mid - 1;
    }
    throw new Error(`${key}: no index record for ${k}`);
  }

  /** Where a node's strategy bytes start. Preflop nodes have a record; a
   *  later node's base is its street root's plus the actions before it in
   *  the root's same-street portion (rebuilt here), times the groups. */
  async base(depth: Depth, path: readonly number[], ex: Expanded): Promise<number> {
    if (ex.street === 0) return (await this.record(depth.key, path)).base;
    // Walk the path from the table's root to find where this street began.
    let n = root(depth.players, depth.stack);
    let j = 0;
    for (; j < path.length; j++) {
      const e = expand(n);
      if (e.street === ex.street) break;
      n = child(n, e, path[j])!;
    }
    const rootPath = path.slice(0, j);
    const rec = await this.record(depth.key, rootPath);
    if (rec.street !== ex.street) throw new Error(`${depth.key}: the street root's record is for street ${rec.street}`);
    const pk = `${depth.key}:${pathKey(rootPath)}`;
    if (!this.portions.has(pk)) {
      const total = portionActions(n);
      if (total !== rec.portion) throw new Error(`${depth.key}: the rebuilt portion has ${total} actions, the index says ${rec.portion}`);
      this.portions.set(pk, total);
    }
    const { offset } = portionOffset(n, path.slice(j));
    return rec.base + BUCKETS[ex.street] * offset;
  }

  /** `length` strategy bytes from `base` (across pieces if need be). */
  async strategyBytes(key: string, base: number, length: number): Promise<Uint8Array> {
    const h = await this.tableHeader(key);
    const out = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const at = base + got;
      const p = Math.floor(at / STRATEGY_PIECE);
      if (p >= h.strategy.length) throw new Error(`${key}: strategy byte ${at} is past the end`);
      const piece = await this.piece(h.strategy[p]);
      const from = at - p * STRATEGY_PIECE;
      const n = Math.min(length - got, piece.length - from);
      out.set(piece.subarray(from, from + n), got);
      got += n;
    }
    return out;
  }

  async row(depth: Depth, path: readonly number[], _node: Node, ex: Expanded): Promise<Uint8Array> {
    const base = await this.base(depth, path, ex);
    return this.strategyBytes(depth.key, base, BUCKETS[ex.street] * ex.acts.length);
  }

  async groups(board: readonly number[]): Promise<Uint8Array> {
    const street = (board.length - 2) as 1 | 2 | 3;
    if (street < 1 || street > 3) throw new Error(`a board of ${board.length} cards`);
    const h = await this.groupsHeader(street);
    let idx: number;
    let perm: readonly number[] | null = null;
    if (h.boards) {
      const c = canonical(board);
      idx = findSorted(h.boards, c.rank);
      if (idx < 0) throw new Error('the canonical board is missing');
      perm = c.perms[0];
    } else {
      idx = boardRank(board);
    }
    const piece = await this.piece(h.pieces[Math.floor(idx / GROUP_ROWS)]);
    const row = piece.subarray((idx % GROUP_ROWS) * HANDS, (idx % GROUP_ROWS + 1) * HANDS);
    if (!perm) return row.slice();
    const m = handMap(perm);
    const out = new Uint8Array(HANDS);
    for (let x = 0; x < HANDS; x++) out[x] = row[m[x]];
    return out;
  }
}
