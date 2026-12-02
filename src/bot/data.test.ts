import { describe, expect, it } from 'vitest';
import { constants, zstdCompressSync } from 'node:zlib';
import { CorruptPiece, ExportData, type Source } from './data';
import { crc32 } from './crc32';
import { STRATEGY_PIECE, writeTableHeader, type Manifest, type PieceRef } from './format';

// A tiny export in memory: one pack holding two strategy pieces and a
// table header. `damage` spoils the bytes of the first read of a piece.
function tinyExport(damage = new Set<number>()) {
  const raw = Uint8Array.from({ length: STRATEGY_PIECE + 1000 }, (_, i) => (i * 7) & 255);
  const parts: Uint8Array[] = [];
  let at = 0;
  const add = (b: Uint8Array): PieceRef => {
    const z = new Uint8Array(zstdCompressSync(b, { params: { [constants.ZSTD_c_compressionLevel]: 3 } }));
    parts.push(z);
    at += z.length;
    return [0, at - z.length, z.length, crc32(b)];
  };
  const strategy = [add(raw.subarray(0, STRATEGY_PIECE)), add(raw.subarray(STRATEGY_PIECE))];
  const header = add(writeTableHeader({ strategy, index: [], records: 0, first: [] }));
  const pack = new Uint8Array(at);
  let o = 0;
  for (const p of parts) {
    pack.set(p, o);
    o += p.length;
  }
  const manifest = {
    format: 1,
    packs: [{ name: 'p', size: pack.length, chunks: [] }],
    tables: { t: { players: 2, stack: 12, entries: raw.length, header } },
  } as unknown as Manifest;
  const reads: { offset: number; reload: boolean }[] = [];
  const source: Source = {
    async read(_name, offset, length, opts) {
      reads.push({ offset, reload: !!opts?.reload });
      const b = pack.slice(offset, offset + length);
      if (damage.has(offset) && (!opts?.reload || damage.has(-1))) b[b.length >> 1] ^= 0xff;
      return b;
    },
  };
  return { raw, strategy, data: new ExportData(manifest, source, 1 << 20), reads };
}

describe('the data reader', () => {
  it('reads strategy bytes across a piece boundary', async () => {
    const { raw, data } = tinyExport();
    const at = STRATEGY_PIECE - 5;
    expect([...(await data.strategyBytes('t', at, 12))]).toEqual([...raw.subarray(at, at + 12)]);
  });

  it('refetches a damaged piece without the cache, and gives up the second time', async () => {
    const t = tinyExport();
    const bad = t.strategy[1][1];
    const once = tinyExport(new Set([bad]));
    expect((await once.data.strategyBytes('t', STRATEGY_PIECE, 4)).length).toBe(4);
    expect(once.reads.filter((r) => r.offset === bad)).toEqual([
      { offset: bad, reload: false },
      { offset: bad, reload: true },
    ]);
    const always = tinyExport(new Set([bad, -1]));
    await expect(always.data.strategyBytes('t', STRATEGY_PIECE, 4)).rejects.toBeInstanceOf(CorruptPiece);
  });

  it('keeps decoded pieces, and fetches a piece once for simultaneous reads', async () => {
    const { data, reads } = tinyExport();
    await Promise.all([data.strategyBytes('t', 0, 4), data.strategyBytes('t', 100, 4)]);
    await data.strategyBytes('t', 200, 4);
    // The header and the first piece, once each.
    expect(reads.length).toBe(2);
  });
});
