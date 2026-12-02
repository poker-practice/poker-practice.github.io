import { crc32 as zlibCrc } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { canonical, handMap, PERMS } from './canon';
import { boardRank } from './cards';
import { crc32 } from './crc32';
import { findIndexPiece, pathKey, readGroupsHeader, readIndexPiece, readTableHeader, writeGroupsHeader, writeIndexPiece, writeTableHeader } from './format';
import { root, walkSubtree } from './tree';

describe('the data layout', () => {
  it('computes zlib’s CRC-32', () => {
    for (const n of [0, 1, 7, 1000, 65537]) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i * 131 + 7) & 255);
      expect(crc32(b)).toBe(zlibCrc(b));
    }
  });

  it('path keys sort in the tree’s pre-order', () => {
    const keys: string[] = [];
    walkSubtree(root(2, 50), (_, __, path) => keys.push(pathKey(path)));
    expect(keys.length).toBeGreaterThan(1000);
    expect([...keys].sort()).toEqual(keys);
  });

  it('round-trips headers and index pieces', () => {
    const recs = [
      { path: '', street: 0, base: 0, portion: 0 },
      { path: '013', street: 1, base: 2 ** 34 + 5, portion: 12345 },
      { path: '0132', street: 2, base: 77, portion: 9 },
    ];
    expect(readIndexPiece(writeIndexPiece(recs))).toEqual(recs);
    const th = { strategy: [[0, 5, 6, 7], [1, 0, 9, 10]] as [number, number, number, number][], index: [[2, 3, 4, 5]] as [number, number, number, number][], records: 3, first: ['013'] };
    expect(readTableHeader(writeTableHeader(th))).toEqual(th);
    const gh = { rows: 3, pieces: [[0, 1, 2, 3]] as [number, number, number, number][], boards: Uint32Array.from([3, 70, 1000]) };
    expect(readGroupsHeader(writeGroupsHeader(gh))).toEqual(gh);
    expect(findIndexPiece(['', '013', '2'], '0134')).toBe(1);
    expect(findIndexPiece(['', '013', '2'], '012')).toBe(0);
    expect(findIndexPiece(['', '013', '2'], '3')).toBe(2);
  });

  it('finds the canonical boards: 1,755 flops', () => {
    const seen = new Set<number>();
    for (let c = 2; c < 52; c++) {
      for (let b = 1; b < c; b++) {
        for (let a = 0; a < b; a++) {
          const { rank } = canonical([a, b, c]);
          seen.add(rank);
          // The canonical board is the lowest-ranked of its class.
          expect(rank).toBeLessThanOrEqual(boardRank([a, b, c]));
        }
      }
    }
    expect(seen.size).toBe(1755);
    expect(PERMS.length).toBe(24);
    const m = handMap(PERMS[5]);
    expect(new Set(m).size).toBe(1326);
    expect(boardRank([0, 1, 2])).toBe(0);
  });
});
