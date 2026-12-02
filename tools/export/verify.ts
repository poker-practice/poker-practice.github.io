// Check an export against the raw release files (Checkpoint 3):
// - every strategy piece decodes (Node's zstd) to exactly the raw bytes,
//   and a sample through fzstd (what the browser uses) too;
// - card groups: random boards' rows through the browser's reader (suit
//   canonicalization included) equal the raw u16 tables, hand by hand;
// - every pack's chunk hashes match the manifest.
//
//   npx tsx tools/export/verify.ts ~/poker-data/raw/files ~/poker-data/v1 [boards=20000]
import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, zstdDecompressSync } from 'node:zlib';
import { decompress } from 'fzstd';
import { binom, boardRank, HANDS } from '../../src/bot/cards';
import { ExportData, type Source } from '../../src/bot/data';
import { CHUNK_BYTES, STRATEGY_PIECE, type Manifest, type PieceRef } from '../../src/bot/format';
import { NO_GROUP } from '../../src/bot/table';

const [rawDir, dir, boardsArg] = process.argv.slice(2);
const BOARDS = Number(boardsArg ?? 20000);
const t0 = Date.now();
const log = (s: string) => console.error(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${s}`);
const manifest = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => f.startsWith('manifest.'))!), 'utf8')) as Manifest;
const fds = manifest.packs.map((p) => openSync(join(dir, 'packs', p.name), 'r'));
const packed = (ref: PieceRef) => {
  const b = Buffer.alloc(ref[2]);
  readSync(fds[ref[0]], b, 0, ref[2], ref[1]);
  return b;
};
const source: Source = {
  async read(name, offset, length) {
    const b = Buffer.alloc(length);
    readSync(fds[manifest.packs.findIndex((p) => p.name === name)], b, 0, length, offset);
    return b;
  },
};
const data = new ExportData(manifest, source, 512 << 20);
let failures = 0;
const fail = (s: string) => {
  failures++;
  if (failures <= 20) console.log(`FAIL ${s}`);
};

// --- packs' chunk hashes -------------------------------------------------------
for (const [i, p] of manifest.packs.entries()) {
  const buf = Buffer.alloc(CHUNK_BYTES);
  for (let c = 0; c < p.chunks.length; c++) {
    const n = readSync(fds[i], buf, 0, Math.min(CHUNK_BYTES, p.size - c * CHUNK_BYTES), c * CHUNK_BYTES);
    if (createHash('sha256').update(buf.subarray(0, n)).digest('hex') !== p.chunks[c]) fail(`${p.name} chunk ${c}`);
  }
}
log(`${manifest.packs.length} packs' chunk hashes checked`);

// --- strategies ------------------------------------------------------------------
let pieces = 0;
let fz = 0;
for (const [key] of Object.entries(manifest.tables)) {
  const h = await data.tableHeader(key);
  const fd = openSync(join(rawDir, 'strategies/v1', key, 'strategy.u8'), 'r');
  const raw = Buffer.alloc(STRATEGY_PIECE);
  for (const [i, ref] of h.strategy.entries()) {
    const n = readSync(fd, raw, 0, STRATEGY_PIECE, i * STRATEGY_PIECE);
    const z = packed(ref);
    const out = zstdDecompressSync(z);
    if (out.length !== n || !out.equals(raw.subarray(0, n)) || crc32(out) !== ref[3]) fail(`${key} piece ${i}`);
    // fzstd on every 97th piece.
    if (i % 97 === 0) {
      const f = decompress(z);
      if (!Buffer.from(f.buffer, f.byteOffset, f.length).equals(out)) fail(`${key} piece ${i} through fzstd`);
      fz++;
    }
    pieces++;
  }
  closeSync(fd);
  log(`${key}: ${h.strategy.length} pieces match`);
}

// --- card groups -----------------------------------------------------------------
// Random boards (by colex rank), each row compared in full.
let seed = 12345;
const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
function unrank(r: number, k: number): number[] {
  const b: number[] = [];
  for (let i = k; i >= 1; i--) {
    let c = i - 1;
    while (binom(c + 1, i) <= r) c++;
    b.unshift(c);
    r -= binom(c, i);
  }
  return b;
}
let lookups = 0;
for (const [street, k] of [['flop', 3], ['turn', 4], ['river', 5]] as const) {
  const fd = openSync(join(rawDir, 'data/g200', `${street}.u16`), 'r');
  const raw = Buffer.alloc(HANDS * 2);
  const n = binom(52, k);
  for (let t = 0; t < BOARDS; t++) {
    const r = Math.floor(rand() * n);
    const board = unrank(r, k);
    if (boardRank(board) !== r) throw new Error('unrank');
    // Shuffle the board's order: the reader must not care.
    board.sort(() => rand() - 0.5);
    readSync(fd, raw, 0, raw.length, r * raw.length);
    const row = await data.groups(board);
    for (let x = 0; x < HANDS; x++) {
      const g = raw.readUInt16LE(x * 2);
      if (row[x] !== (g === 0xffff ? NO_GROUP : g)) {
        fail(`${street} board ${r} hand ${x}: ${row[x]} vs ${g}`);
        break;
      }
    }
    lookups += HANDS;
  }
  closeSync(fd);
  log(`${street}: ${BOARDS} boards checked`);
}

console.log(`${pieces} strategy pieces (${fz} through fzstd) and ${lookups} card-group lookups checked: ${failures ? `${failures} FAILURES` : 'ALL MATCH'}`);
process.exit(failures ? 1 : 0);
