// The hosted data's layout, written by tools/export and read by the bot
// engine (src/bot/files.ts).
//
// Everything is cut into pieces, each compressed with zstd on its own and
// checked by the CRC-32 of its decoded bytes. Pieces are concatenated into
// packs (`packs/<hash>.bin`, at most PACK_LIMIT bytes, a piece never split);
// a piece is addressed by [pack, offset, length, crc]. The manifest
// (`manifest.<hash>.json`) lists the packs and, per strategy table and per
// street of card groups, where its header piece is.
//
// - A strategy table (`strategy.u8` of one table size and depth) is cut into
//   STRATEGY_PIECE-byte pieces. Its header lists those pieces and its tree
//   index's pieces, and the index directory (each index piece's first path).
// - The tree index: one record per preflop decision node and per street root
//   after it, sorted by path (the action indexes from the root, which sorts
//   as the tree's pre-order). A record is the node's base (where its
//   strategy bytes start) and, for street roots, the actions in its
//   same-street portion.
// - Card groups: one byte per hand (NO_GROUP where it touches the board), a
//   row of 1,326 per board, GROUP_ROWS rows per piece. With `canonical`
//   rows, only each suit class's canonical board is stored (`canon.ts`) and
//   the header lists their colex ranks, sorted; otherwise every board's row
//   is stored, by colex rank.

export const STRATEGY_PIECE = 256 << 10;
export const GROUP_ROWS = 48;
export const INDEX_RECORDS = 1500;
export const PACK_LIMIT = 256 << 20;
export const CHUNK_BYTES = 8 << 20;
export const ZSTD_LEVEL = 15;

/** [pack, offset, length, crc of the decoded bytes]. */
export type PieceRef = [number, number, number, number];

export interface Manifest {
  format: 1;
  created: string;
  /** The engine release the data comes from. */
  source: { strategy: string; abstraction: string };
  packs: { name: string; size: number; /** SHA-256 of each CHUNK_BYTES chunk */ chunks: string[] }[];
  tables: Record<string, { players: 2 | 6; stack: number; entries: number; header: PieceRef }>;
  groups: { canonical: boolean; flop: PieceRef; turn: PieceRef; river: PieceRef };
}

export class Writer {
  private buf = new Uint8Array(1 << 16);
  private n = 0;

  private room(k: number) {
    if (this.n + k <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.n + k) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  u8(x: number) {
    this.room(1);
    this.buf[this.n++] = x;
  }
  u16(x: number) {
    this.room(2);
    new DataView(this.buf.buffer).setUint16(this.n, x, true);
    this.n += 2;
  }
  u32(x: number) {
    this.room(4);
    new DataView(this.buf.buffer).setUint32(this.n, x >>> 0, true);
    this.n += 4;
  }
  /** An integer below 2^48. */
  u48(x: number) {
    this.u32(x % 2 ** 32);
    this.u16(Math.floor(x / 2 ** 32));
  }
  bytes(b: Uint8Array) {
    this.room(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

export class Reader {
  private dv: DataView;
  pos = 0;
  constructor(private b: Uint8Array) {
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  u8() {
    return this.b[this.pos++];
  }
  u16() {
    const x = this.dv.getUint16(this.pos, true);
    this.pos += 2;
    return x;
  }
  u32() {
    const x = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    return x;
  }
  u48() {
    const lo = this.u32();
    return this.u16() * 2 ** 32 + lo;
  }
  bytes(n: number) {
    const x = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return x;
  }
}

function magic(w: Writer, m: string) {
  for (const ch of m) w.u8(ch.charCodeAt(0));
}
function expect(r: Reader, m: string) {
  for (const ch of m) if (r.u8() !== ch.charCodeAt(0)) throw new Error(`not a ${m} block`);
}

/** Pieces, columnar (packs, offsets, lengths, crcs): compresses well. */
function writePieces(w: Writer, ps: readonly PieceRef[]) {
  w.u32(ps.length);
  for (const p of ps) w.u16(p[0]);
  for (const p of ps) w.u32(p[1]);
  for (const p of ps) w.u32(p[2]);
  for (const p of ps) w.u32(p[3]);
}
function readPieces(r: Reader): PieceRef[] {
  const n = r.u32();
  const ps: PieceRef[] = Array.from({ length: n }, () => [0, 0, 0, 0]);
  for (let k = 0; k < 4; k++) for (const p of ps) p[k] = k === 0 ? r.u16() : r.u32();
  return ps;
}

/** A path as bytes (action indexes) and as a string key ("0" + ...). */
export const pathKey = (path: readonly number[]) => String.fromCharCode(...path.map((k) => 48 + k));

export interface TableHeader {
  strategy: PieceRef[];
  index: PieceRef[];
  records: number;
  /** Each index piece's first path key. */
  first: string[];
}

export function writeTableHeader(h: TableHeader): Uint8Array {
  const w = new Writer();
  magic(w, 'PTH1');
  w.u32(h.records);
  writePieces(w, h.strategy);
  writePieces(w, h.index);
  for (const f of h.first) {
    w.u8(f.length);
    for (const ch of f) w.u8(ch.charCodeAt(0) - 48);
  }
  return w.done();
}

export function readTableHeader(b: Uint8Array): TableHeader {
  const r = new Reader(b);
  expect(r, 'PTH1');
  const records = r.u32();
  const strategy = readPieces(r);
  const index = readPieces(r);
  const first = index.map(() => pathKey(Array.from(r.bytes(r.u8()))));
  return { strategy, index, records, first };
}

export interface IndexRecord {
  /** Path key. */
  path: string;
  street: number;
  base: number;
  /** Actions in the same-street portion (street roots; 0 preflop). */
  portion: number;
}

export function writeIndexPiece(recs: readonly IndexRecord[]): Uint8Array {
  const w = new Writer();
  magic(w, 'PIX1');
  w.u32(recs.length);
  let prev = '';
  for (const rec of recs) {
    let shared = 0;
    while (shared < prev.length && shared < rec.path.length && prev[shared] === rec.path[shared]) shared++;
    w.u8(shared);
    w.u8(rec.path.length - shared);
    for (const ch of rec.path.slice(shared)) w.u8(ch.charCodeAt(0) - 48);
    w.u8(rec.street);
    w.u48(rec.base);
    w.u32(rec.portion);
    prev = rec.path;
  }
  return w.done();
}

export function readIndexPiece(b: Uint8Array): IndexRecord[] {
  const r = new Reader(b);
  expect(r, 'PIX1');
  const n = r.u32();
  const out: IndexRecord[] = [];
  let prev = '';
  for (let i = 0; i < n; i++) {
    const shared = r.u8();
    const rest = r.u8();
    const path = prev.slice(0, shared) + pathKey(Array.from(r.bytes(rest)));
    out.push({ path, street: r.u8(), base: r.u48(), portion: r.u32() });
    prev = path;
  }
  return out;
}

export interface GroupsHeader {
  /** Boards per street with a stored row. */
  rows: number;
  pieces: PieceRef[];
  /** Canonical mode: the stored boards' colex ranks, ascending. */
  boards: Uint32Array | null;
}

export function writeGroupsHeader(h: GroupsHeader): Uint8Array {
  const w = new Writer();
  magic(w, 'PGH1');
  w.u8(h.boards ? 1 : 0);
  w.u32(h.rows);
  writePieces(w, h.pieces);
  if (h.boards) {
    // Deltas: small numbers, compress well.
    let prev = 0;
    for (const b of h.boards) {
      w.u32(b - prev);
      prev = b;
    }
  }
  return w.done();
}

export function readGroupsHeader(b: Uint8Array): GroupsHeader {
  const r = new Reader(b);
  expect(r, 'PGH1');
  const canonical = r.u8() === 1;
  const rows = r.u32();
  const pieces = readPieces(r);
  let boards: Uint32Array | null = null;
  if (canonical) {
    boards = new Uint32Array(rows);
    let prev = 0;
    for (let i = 0; i < rows; i++) boards[i] = prev += r.u32();
  }
  return { rows, pieces, boards };
}

/** The index of `x` in ascending `xs`, or -1. */
export function findSorted(xs: Uint32Array, x: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] === x) return mid;
    if (xs[mid] < x) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/** The last index piece whose first key is ≤ `key` (keys sort as paths). */
export function findIndexPiece(first: readonly string[], key: string): number {
  let lo = 0;
  let hi = first.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (first[mid] <= key) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}
