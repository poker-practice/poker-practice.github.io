// The engine's equity fallback (`equity_vs_random`): the share of 1,500
// seeded deals a hand wins (ties split) against `opps` random hands, the
// board completed at random. Deterministic per seed, as on the box.
import { compareScores, evaluate7 } from '../engine/evaluator';
import { DECK } from './cards';
import { SmallRng } from './rng';

export function equityVsRandom(hole: readonly [number, number], board: readonly number[], opps: number, seed: bigint): number {
  const rng = SmallRng.seedFromU64(seed);
  const dead = new Set<number>([...hole, ...board]);
  const n = 1500;
  let won = 0;
  for (let it = 0; it < n; it++) {
    const used = new Set(dead);
    const draw = () => {
      for (;;) {
        const c = rng.rangeU8(52);
        if (!used.has(c)) {
          used.add(c);
          return c;
        }
      }
    };
    const opp: [number, number][] = [];
    for (let o = 0; o < opps; o++) opp.push([draw(), draw()]);
    const full = [...board];
    while (full.length < 5) full.push(draw());
    const fullCards = full.map((c) => DECK[c]);
    const me = evaluate7([DECK[hole[0]], DECK[hole[1]], ...fullCards]);
    let best = true;
    let ties = 1;
    for (const [a, b] of opp) {
      const cmp = compareScores(evaluate7([DECK[a], DECK[b], ...fullCards]), me);
      if (cmp > 0) {
        best = false;
        break;
      }
      if (cmp === 0) ties += 1;
    }
    if (best) won += 1 / ties;
  }
  return won / n;
}
