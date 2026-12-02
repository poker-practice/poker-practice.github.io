import { describe, expect, it } from 'vitest';
import { applyAction, advanceStreet, createTable, legalActions, startHand, type Action, type EngineState } from '../engine/game';
import { cardNum } from './cards';
import { replay, type View } from './replay';

/** A random legal action (bets and raises at random sizes in the legal band). */
function randomAction(s: EngineState, rnd: () => number): Action {
  const l = legalActions(s)!;
  const t = l.actions[Math.floor(rnd() * l.actions.length)];
  if (t === 'bet' || t === 'raise') {
    if (rnd() < 0.2) return { type: 'allin' };
    return { type: t, amount: l.minRaiseTo + Math.floor(rnd() * (l.maxRaiseTo - l.minRaiseTo + 1)) };
  }
  return { type: t };
}

function lcg(seed: number) {
  let x = seed;
  return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
}

describe('replaying a hand from the bot’s view', () => {
  it('rebuilds the real state at every bot decision of random hands', () => {
    const rnd = lcg(7);
    let checked = 0;
    for (let hand = 0; hand < 300; hand++) {
      // Random stacks (some seats out), random button.
      const t = createTable();
      t.players.forEach((p) => {
        p.stack = rnd() < 0.15 ? 0 : 1 + Math.floor(rnd() * 400);
        p.isHuman = false;
      });
      if (t.players.filter((p) => p.stack > 0).length < 2) continue;
      t.button = Math.floor(rnd() * 6);
      const stacks = t.players.map((p) => p.stack);
      let s = startHand(t);
      while (s.phase === 'betting' || s.phase === 'street-complete') {
        if (s.phase === 'street-complete') {
          const notFolded = s.players.filter((p) => p.status !== 'folded' && p.status !== 'out').length;
          if (notFolded === 1 || s.street === 'river') break;
          s = advanceStreet(s);
          continue;
        }
        const bot = s.toAct;
        const v: View = {
          bot,
          button: s.button,
          stacks,
          hole: [cardNum(s.players[bot].holeCards[0]), cardNum(s.players[bot].holeCards[1])],
          board: s.community.map(cardNum),
          actions: s.actions.map((a) => ({ seat: a.seat, type: a.type, to: a.to })),
          seed: 1n,
          human: null,
        };
        const r = replay(v);
        for (const k of ['pot', 'currentBet', 'minRaise', 'toAct', 'street'] as const) expect(r[k]).toEqual(s[k]);
        expect(r.players.map((p) => [p.stack, p.bet, p.commit, p.status, p.hasActed])).toEqual(
          s.players.map((p) => [p.stack, p.bet, p.commit, p.status, p.hasActed]),
        );
        expect(r.actions).toEqual(s.actions);
        checked++;
        s = applyAction(s, randomAction(s, rnd));
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });
});
