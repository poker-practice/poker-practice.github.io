// Card groups for the export: read an engine table (u16, board-major by colex
// rank, u16::MAX where the hand touches the board), check that every board's
// row is its canonical board's row through the suit relabelling (for every
// relabelling that reaches it), and keep the canonical rows as u8.
import { closeSync, openSync, readSync } from 'node:fs';
import { canonical, handMap } from '../../src/bot/canon';
import { binom, boardRank, HANDS } from '../../src/bot/cards';
import { NO_GROUP } from '../../src/bot/table';

/** Every k-card board in colex order. */
function* boards(k: number): Generator<number[]> {
  const c = Array.from({ length: k }, (_, i) => i);
  for (;;) {
    yield c.slice();
    // Next combination in colex order: bump the lowest card that can move.
    let i = 0;
    while (i < k - 1 && c[i] + 1 === c[i + 1]) i++;
    if (i === k - 1 && c[i] === 51) return;
    c[i]++;
    for (let j = 0; j < i; j++) c[j] = j;
  }
}

export interface Groups {
  symmetric: boolean;
  /** Canonical boards' colex ranks, ascending, and their rows. */
  boards: Uint32Array;
  rows: Uint8Array[];
}

/** Read `path` (k-card boards) and check its symmetry. */
export function readGroups(path: string, k: number, log: (s: string) => void): Groups {
  const n = binom(52, k);
  const fd = openSync(path, 'r');
  const rowBytes = HANDS * 2;
  const batch = 4096;
  const buf = Buffer.alloc(rowBytes * batch);
  const canon = new Map<number, Uint8Array>();
  const order: number[] = [];
  let bad = 0;
  let idx = 0;
  let pos = 0;
  let left = 0;
  let off = 0;
  for (const b of boards(k)) {
    if (left === 0) {
      const want = Math.min(batch, n - idx) * rowBytes;
      const got = readSync(fd, buf, 0, want, pos);
      if (got !== want) throw new Error(`${path}: short read`);
      pos += got;
      left = want / rowBytes;
      off = 0;
    }
    const r = boardRank(b);
    if (r !== idx) throw new Error(`board order: ${b} has rank ${r}, expected ${idx}`);
    const row = new Uint8Array(HANDS);
    for (let h = 0; h < HANDS; h++) {
      const g = buf.readUInt16LE(off + h * 2);
      if (g !== 0xffff && g >= NO_GROUP) throw new Error(`${path}: group ${g} doesn't fit a byte`);
      row[h] = g === 0xffff ? NO_GROUP : g;
    }
    const c = canonical(b);
    if (c.rank === r) {
      canon.set(r, row);
      order.push(r);
    }
    const crow = canon.get(c.rank)!;
    for (const p of c.perms) {
      const m = handMap(p);
      for (let h = 0; h < HANDS; h++) {
        if (row[h] !== crow[m[h]]) {
          bad++;
          break;
        }
      }
    }
    idx++;
    left--;
    off += rowBytes;
    if (idx % 250000 === 0) log(`  ${idx} of ${n} boards`);
  }
  closeSync(fd);
  if (idx !== n) throw new Error(`${path}: ${idx} boards, expected ${n}`);
  return { symmetric: bad === 0, boards: Uint32Array.from(order), rows: order.map((r) => canon.get(r)!) };
}

/** Every board's row, in colex order (when the table isn't symmetric). */
export function* allRows(path: string, k: number): Generator<Uint8Array> {
  const n = binom(52, k);
  const fd = openSync(path, 'r');
  const raw = Buffer.alloc(HANDS * 2);
  for (let i = 0; i < n; i++) {
    readSync(fd, raw, 0, raw.length, i * raw.length);
    const row = new Uint8Array(HANDS);
    for (let h = 0; h < HANDS; h++) {
      const g = raw.readUInt16LE(h * 2);
      row[h] = g === 0xffff ? NO_GROUP : g;
    }
    yield row;
  }
  closeSync(fd);
}
