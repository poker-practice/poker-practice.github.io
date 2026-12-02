import { describe, expect, it } from 'vitest';
import golden from './golden.json';
import { parseCard } from './cards';
import { equityVsRandom } from './equity';
import { fnv1a64, handSeed, SmallRng } from './rng';

describe('the engine’s seeded randomness (golden values from rand 0.8.8)', () => {
  it('hashes hand ids', () => {
    for (const { id, hash } of golden.fnv1a) expect(fnv1a64(id)).toBe(BigInt(hash));
  });

  it('reproduces SmallRng streams and hand seeds', () => {
    for (const s of golden.streams) {
      const seed = BigInt(s.seed);
      const r = SmallRng.seedFromU64(seed);
      expect(s.u64.map(() => r.nextU64())).toEqual(s.u64.map(BigInt));
      expect(s.f64.map(() => r.nextF64())).toEqual(s.f64);
      expect(s.rangeU8_52.map(() => r.rangeU8(52))).toEqual(s.rangeU8_52);
      expect([0, 1, 7, 1000].map((i) => handSeed(seed, i))).toEqual(s.handSeed_0_1_7_1000.map(BigInt));
    }
  });

  it('reproduces the equity fallback', () => {
    for (const e of golden.equity) {
      const hole = [parseCard(e.hole[0]), parseCard(e.hole[1])] as [number, number];
      expect(equityVsRandom(hole, e.board.map(parseCard), e.opps, BigInt(e.seed))).toBe(e.equity);
    }
  });
});
