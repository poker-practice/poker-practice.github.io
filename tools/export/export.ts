// Export the engine's release (strategies v1, card groups g200) for the
// browser: pieces compressed one by one, packed, with headers and a
// manifest (layout: src/bot/format.ts).
//
//   npx tsx tools/export/export.ts ~/poker-data/raw/files ~/poker-data/v1 [table keys...]
//
// Writes <out>/packs/<hash>.bin and <out>/manifest.<hash>.json, and
// src/bot/data-version.ts naming the manifest. With table keys, only those
// tables (for trying it out): data-version.ts is left alone, and the app
// reads the trial export when built with VITE_MANIFEST=<the name printed>.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { constants, crc32, zstdCompressSync } from 'node:zlib';
import {
  CHUNK_BYTES,
  GROUP_ROWS,
  PACK_LIMIT,
  STRATEGY_PIECE,
  writeGroupsHeader,
  writeTableHeader,
  type Manifest,
  type PieceRef,
} from '../../src/bot/format';
import { HANDS } from '../../src/bot/cards';
import { allRows, readGroups } from './groups';
import type { IndexJob, IndexResult } from './index.worker';
import { Pool } from './pool';

const [rawDir, outDir, ...only] = process.argv.slice(2);
const t0 = Date.now();
const log = (s: string) => console.error(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${s}`);

const sums = new Map(
  readFileSync(join(rawDir, '..', 'SHA256SUMS'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .map(([h, f]) => [f, h] as [string, string]),
);

// --- packs -----------------------------------------------------------------

const packDir = join(outDir, 'packs');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(packDir, { recursive: true });

class Packs {
  private files: string[] = [];
  private fd = -1;
  private size = 0;

  add(packed: Uint8Array, crc: number): PieceRef {
    if (packed.length > PACK_LIMIT) throw new Error('piece larger than a pack');
    if (this.fd < 0 || this.size + packed.length > PACK_LIMIT) this.open();
    const ref: PieceRef = [this.files.length - 1, this.size, packed.length, crc];
    writeSync(this.fd, packed);
    this.size += packed.length;
    return ref;
  }

  private open() {
    if (this.fd >= 0) closeSync(this.fd);
    const f = join(packDir, `pack-${this.files.length}.tmp`);
    this.files.push(f);
    this.fd = openSync(f, 'w');
    this.size = 0;
  }

  /** Name packs by content and hash their chunks. */
  finish(): Manifest['packs'] {
    if (this.fd >= 0) closeSync(this.fd);
    return this.files.map((f) => {
      const data = readFileSync(f);
      const name = `${createHash('sha256').update(data).digest('hex').slice(0, 24)}.bin`;
      const chunks: string[] = [];
      for (let o = 0; o < data.length; o += CHUNK_BYTES) chunks.push(createHash('sha256').update(data.subarray(o, o + CHUNK_BYTES)).digest('hex'));
      renameSync(f, join(packDir, name));
      return { name, size: data.length, chunks };
    });
  }
}

const packs = new Packs();
const compressPool = new Pool<Uint8Array, { packed: Uint8Array; crc: number; raw: number }>(new URL('./compress.worker.ts', import.meta.url), Math.max(1, cpus().length - 2));

/** Compress pieces in parallel and pack them in order. */
async function packAll(pieces: Iterable<Uint8Array>): Promise<PieceRef[]> {
  const refs: PieceRef[] = [];
  const window: Promise<{ packed: Uint8Array; crc: number }>[] = [];
  const flush = async () => {
    const r = await window.shift()!;
    refs.push(packs.add(r.packed, r.crc));
  };
  for (const p of pieces) {
    window.push(compressPool.run(p, [p.buffer as ArrayBuffer]));
    if (window.length >= 64) await flush();
  }
  while (window.length) await flush();
  return refs;
}

/** One small block, compressed here. */
function packOne(raw: Uint8Array): PieceRef {
  const z = zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: 19 } });
  return packs.add(new Uint8Array(z), crc32(raw));
}

function sha256(path: string): string {
  const h = createHash('sha256');
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(16 << 20);
  for (let pos = 0; ; ) {
    const n = readSync(fd, buf, 0, buf.length, pos);
    if (n === 0) break;
    h.update(buf.subarray(0, n));
    pos += n;
  }
  closeSync(fd);
  return h.digest('hex');
}

function checkFile(rel: string) {
  const want = sums.get(rel);
  if (!want) throw new Error(`${rel} isn't in SHA256SUMS`);
  if (sha256(join(rawDir, rel)) !== want) throw new Error(`${rel}: checksum mismatch`);
}

// --- card groups -------------------------------------------------------------

const groupRefs: Partial<Record<'flop' | 'turn' | 'river', PieceRef>> = {};
let canonicalAll = true;
for (const [street, k] of [['flop', 3], ['turn', 4], ['river', 5]] as const) {
  const rel = `data/g200/${street}.u16`;
  log(`${rel}: checking`);
  checkFile(rel);
  const g = readGroups(join(rawDir, rel), k, log);
  log(`${rel}: ${g.boards.length} canonical boards; symmetric: ${g.symmetric}`);
  let pieces: PieceRef[];
  let rows: number;
  let list: Uint32Array | null = g.boards;
  if (g.symmetric) {
    rows = g.rows.length;
    pieces = await packAll(
      (function* () {
        for (let i = 0; i < g.rows.length; i += GROUP_ROWS) {
          const rs = g.rows.slice(i, i + GROUP_ROWS);
          const b = new Uint8Array(rs.length * HANDS);
          rs.forEach((r, j) => b.set(r, j * HANDS));
          yield b;
        }
      })(),
    );
  } else {
    canonicalAll = false;
    list = null;
    rows = 0;
    pieces = await packAll(
      (function* () {
        let batch: Uint8Array[] = [];
        for (const r of allRows(join(rawDir, rel), k)) {
          batch.push(r);
          rows++;
          if (batch.length === GROUP_ROWS) {
            const b = new Uint8Array(batch.length * HANDS);
            batch.forEach((x, j) => b.set(x, j * HANDS));
            yield b;
            batch = [];
          }
        }
        if (batch.length) {
          const b = new Uint8Array(batch.length * HANDS);
          batch.forEach((x, j) => b.set(x, j * HANDS));
          yield b;
        }
      })(),
    );
  }
  groupRefs[street] = packOne(writeGroupsHeader({ rows, pieces, boards: list }));
  log(`${rel}: ${pieces.length} pieces`);
}
if (!canonicalAll) log('NOTE: some street is not suit-symmetric; it is stored in full');

// --- strategies --------------------------------------------------------------

const stratRoot = join(rawDir, 'strategies/v1');
const keys = readdirSync(stratRoot)
  .filter((k) => existsSync(join(stratRoot, k, 'strategy.u8')) && (only.length === 0 || only.includes(k)))
  .sort((a, b) => statSync(join(stratRoot, a, 'strategy.u8')).size - statSync(join(stratRoot, b, 'strategy.u8')).size);

const indexPool = new Pool<IndexJob, IndexResult>(new URL('./index.worker.ts', import.meta.url), 3);
const metas = new Map(keys.map((k) => [k, JSON.parse(readFileSync(join(stratRoot, k, 'meta.json'), 'utf8'))]));
// Index builds run alongside the compression; biggest first.
const indexes = new Map(
  [...keys].reverse().map((k) => {
    const m = metas.get(k);
    return [k, indexPool.run({ key: k, players: m.players, stack: m.stack, entries: m.entries })];
  }),
);

const tables: Manifest['tables'] = {};
for (const key of keys) {
  const meta = metas.get(key);
  const file = join(stratRoot, key, 'strategy.u8');
  checkFile(`strategies/v1/${key}/meta.json`);
  checkFile(`strategies/v1/${key}/strategy.u8`);
  const size = statSync(file).size;
  if (size !== meta.entries) throw new Error(`${key}: ${size} bytes, meta says ${meta.entries}`);
  log(`${key}: ${(size / 1e9).toFixed(2)} GB`);
  const strategy = await packAll(
    (function* () {
      const fd = openSync(file, 'r');
      for (let pos = 0; pos < size; pos += STRATEGY_PIECE) {
        const b = new Uint8Array(Math.min(STRATEGY_PIECE, size - pos));
        if (readSync(fd, b, 0, b.length, pos) !== b.length) throw new Error('short read');
        yield b;
      }
      closeSync(fd);
    })(),
  );
  const ix = await indexes.get(key)!;
  const index = await packAll(ix.pieces);
  const header = packOne(writeTableHeader({ strategy, index, records: ix.records, first: ix.first }));
  tables[key] = { players: meta.players, stack: meta.stack, entries: meta.entries, header };
  log(`${key}: ${strategy.length} strategy pieces, ${ix.records} index records in ${index.length} pieces (${ix.checked} portion checks)`);
}
await indexPool.close();
await compressPool.close();

// --- manifest ----------------------------------------------------------------

const manifest: Manifest = {
  format: 1,
  created: new Date().toISOString(),
  source: { strategy: 'v1', abstraction: 'g200' },
  packs: packs.finish(),
  tables,
  groups: { canonical: canonicalAll, flop: groupRefs.flop!, turn: groupRefs.turn!, river: groupRefs.river! },
};
const text = JSON.stringify(manifest);
const name = `manifest.${createHash('sha256').update(text).digest('hex').slice(0, 16)}.json`;
writeFileSync(join(outDir, name), text);
const total = manifest.packs.reduce((t, p) => t + p.size, 0);
if (only.length === 0) {
  writeFileSync(
    new URL('../../src/bot/data-version.ts', import.meta.url),
    `// Written by tools/export/export.ts: the data the bots read.\nexport const MANIFEST = '${name}';\nexport const DATA_BYTES = ${total};\n`,
  );
} else {
  // A trial export: the app reads it only when asked to.
  console.log(`VITE_MANIFEST=${name}`);
}
log(`${name}: ${manifest.packs.length} packs, ${(total / 1e9).toFixed(2)} GB`);
