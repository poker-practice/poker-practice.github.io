import { describe, expect, it } from 'vitest';
import { createDeck, type Card } from './cards';
import { compareScores, evaluate7 } from './evaluator';
import { equityShares } from './equity';

const DECK = createDeck();
const cards = (ids: string) => ids.split(' ').map((id) => DECK.find((c) => c.id === id)!);

// The same deals every time (mulberry32).
function dealer(seed: number): (from: readonly Card[], n: number) => Card[] {
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return (from, n) => {
    const left = from.slice();
    return Array.from({ length: n }, () => left.splice(Math.floor(random() * left.length), 1)[0]);
  };
}

// The same shares by evaluator.ts, one board at a time.
function byEvaluator(pots: { amount: number; eligible: number[] }[], hands: Card[][], board: Card[]): number[] {
  const inPots = hands.map((_, seat) => pots.some((pot) => pot.eligible.includes(seat)));
  const known = [...board, ...hands.filter((_, seat) => inPots[seat]).flat()];
  const deck = DECK.filter((c) => !known.includes(c));
  const won = hands.map(() => 0);
  let boards = 0;
  const deal = (from: number, full: Card[]): void => {
    if (full.length < 5) {
      for (let i = from; i < deck.length; i++) deal(i + 1, [...full, deck[i]]);
      return;
    }
    boards++;
    const scores = hands.map((h, seat) => (inPots[seat] ? evaluate7([...h, ...full]) : []));
    for (const { amount, eligible } of pots) {
      const best = eligible.filter((a) => eligible.every((b) => compareScores(scores[a], scores[b]) >= 0));
      for (const seat of best) won[seat] += amount / best.length;
    }
  };
  deal(0, board);
  return won.map((w) => w / boards);
}

describe('equityShares', () => {
  it('ranks hands as evaluator.ts does', () => {
    // Full decks, and short ones that make the rare hands common: five ranks,
    // the low straights' six, and two suits.
    const decks = [DECK, DECK.filter((c) => c.rank >= 10), DECK.filter((c) => c.rank <= 6 || c.rank === 14), DECK.filter((c) => 'hs'.includes(c.suit))];
    const deal = dealer(1);
    const seen = new Set<number>();
    for (let i = 0; i < 6000; i++) {
      const c = deal(decks[i % decks.length], 9);
      const [a, b, board] = [c.slice(0, 2), c.slice(2, 4), c.slice(4)];
      const [x, y] = [evaluate7([...a, ...board]), evaluate7([...b, ...board])];
      const want = (Math.sign(compareScores(x, y)) + 1) / 2;
      const [got] = equityShares([{ amount: 1, eligible: [0, 1] }], [a, b], board);
      if (got !== want) expect.fail(`${[a, b, board].map((h) => h.map((k) => k.id).join(' ')).join(' | ')}: ${got}, not ${want}`);
      seen.add(x[0]);
    }
    expect(seen.size).toBe(9); // every category
  });

  it('deals every board that can still come', () => {
    const deal = dealer(2);
    for (const [players, dealt] of [[2, 3], [3, 3], [5, 3], [3, 4], [5, 4], [4, 5]]) {
      const c = deal(DECK, 2 * 6 + dealt);
      const hands = Array.from({ length: 6 }, (_, i) => c.slice(2 * i, 2 * i + 2));
      const board = c.slice(12);
      const all = Array.from({ length: players }, (_, i) => i + 1);
      // Everyone still in can win the first pot, and two of them the second. The
      // other seats folded.
      const pots = [{ amount: 31, eligible: all }, { amount: 8, eligible: all.slice(0, 2) }];
      const got = equityShares(pots, hands, board);
      byEvaluator(pots, hands, board).forEach((share, seat) => expect(got[seat]).toBeCloseTo(share, 9));
      expect(got.reduce((a, b) => a + b)).toBeCloseTo(39, 9);
      expect(got.filter((share, seat) => share > 0 && !all.includes(seat))).toEqual([]);
    }
  });

  it("deals all 1,712,304 boards of two hands before the flop", () => {
    const [ak, qq] = equityShares([{ amount: 1, eligible: [0, 1] }], [cards('Ah Kh'), cards('Qs Qc')], []);
    // Counted with evaluator.ts: 787,966 wins, 6,732 ties, 917,606 losses.
    expect(ak).toBe((787_966 + 6_732 / 2) / 1_712_304);
    expect(qq).toBe((917_606 + 6_732 / 2) / 1_712_304);
  });

  it('splits a tie evenly, among three too', () => {
    const hands = [cards('2c 3d'), cards('2d 3h'), cards('2h 3s'), cards('9c 9d')];
    const royal = cards('As Ks Qs Js 10s');
    expect(equityShares([{ amount: 10, eligible: [0, 1, 2] }], hands, royal)).toEqual([10 / 3, 10 / 3, 10 / 3, 0]);
  });
});
