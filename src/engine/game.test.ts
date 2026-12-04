import { describe, expect, it } from 'vitest';
import { advanceStreet, applyAction, createTable, startHand, type Action, type EngineState } from './game';
import { createDeck } from './cards';
import { toGameState } from './adapt';

// Hands dealt from a fixed deck with Brian (seat 2) on the button, so Carol
// (seat 3) posts the small blind and Dave (seat 4) the big blind. Preflop,
// Emily (seat 5) acts first, then You (seat 0), Amy, Brian, Carol, Dave.
const DECK = createDeck();

function deal(stacks: number[], holes: Record<number, [string, string]>, board: string[]): EngineState {
  const used = new Set([...Object.values(holes).flat(), ...board]);
  const spare = DECK.filter((c) => !used.has(c.id)).map((c) => c.id);
  const order: string[] = [];
  for (let seat = 0; seat < 6; seat++) order.push(...(holes[seat] ?? [spare.shift()!, spare.shift()!]));
  order.push(...board);
  const rest = DECK.filter((c) => !order.includes(c.id));
  const deck = [...rest, ...order.reverse().map((id) => DECK.find((c) => c.id === id)!)];
  const t = createTable();
  return startHand({ ...t, button: 1, players: t.players.map((p, i) => ({ ...p, stack: stacks[i] })) }, deck);
}

// Each move in turn, dealing the next street whenever its betting is done.
function play(s: EngineState, moves: Action[]): EngineState {
  for (const m of moves) {
    while (s.phase === 'street-complete') s = advanceStreet(s);
    expect(s.phase).toBe('betting');
    s = applyAction(s, m);
  }
  return s;
}

function finish(s: EngineState): EngineState {
  while (s.phase === 'street-complete') s = advanceStreet(s);
  expect(s.phase).toBe('hand-over');
  return s;
}

const fold: Action = { type: 'fold' };
const check: Action = { type: 'check' };
const call: Action = { type: 'call' };
const allin: Action = { type: 'allin' };
const stacks = (s: EngineState) => s.players.map((p) => p.stack);
const winners = (s: EngineState) => s.results!.winners.map((w) => [w.seat, w.amountWon, w.handDescription]);

// The hand from the bug report: your A9 makes a pair of aces, Carol's 99 a
// pair of nines. Carol's all-in ($188) is bigger than your whole stack ($62).
const ACES_VS_NINES = { 0: ['As', '9d'], 3: ['9s', '9c'] } as Record<number, [string, string]>;
const BOARD = ['7c', '8d', 'Ac', '3c', '2d'];

describe('chips no one matched', () => {
  it("go back to the player who bet them when the betting ends, and don't count as won", () => {
    let s = deal([62, 351, 244, 188, 149, 206], ACES_VS_NINES, BOARD);
    // Emily folds, you limp, Amy and Brian fold, Carol moves all-in, Dave folds.
    s = play(s, [fold, call, fold, fold, allin, fold]);
    // Facing it, nothing is gathered yet: no side pot shows.
    expect(toGameState(s).pots).toEqual([]);

    s = play(s, [call]); // you call all-in for $62
    s = advanceStreet(s); // the flop: the bets are gathered
    const carol = s.players[3];
    expect([carol.stack, carol.commit, carol.status]).toEqual([126, 62, 'active']);
    expect(s.pot).toBe(126);
    expect(s.log).toContain('Carol gets back 126 (not called)');
    expect(toGameState(s).pots).toEqual([{ amount: 126, eligibleSeats: [0, 3] }]);

    s = finish(s);
    expect(winners(s)).toEqual([[0, 64, 'One Pair']]);
    expect(s.results!.split).toBe(false);
    expect(stacks(s)).toEqual([126, 351, 244, 126, 147, 206]);
    // Carol isn't all-in any more; you still are.
    expect(toGameState(s).players.map((p) => p.status)).toEqual(['all_in', 'folded', 'folded', 'active', 'folded', 'folded']);
  });

  it('a raise everyone folds to wins just the blinds', () => {
    const s = finish(play(deal([200, 200, 200, 200, 200, 200], {}, BOARD), [{ type: 'raise', amount: 6 }, fold, fold, fold, fold, fold]));
    expect(winners(s)).toEqual([[5, 3, 'opponents folded']]);
    expect(stacks(s)).toEqual([200, 200, 200, 199, 198, 203]);
  });

  it('the big blind wins the small blind when everyone folds to them', () => {
    const s = finish(play(deal([200, 200, 200, 200, 200, 200], {}, BOARD), [fold, fold, fold, fold, fold]));
    expect(winners(s)).toEqual([[4, 1, 'opponents folded']]);
    expect(stacks(s)).toEqual([200, 200, 200, 199, 201, 200]);
  });

  it("an all-in over a raise that then folds: the folder's chips are won, the rest goes back", () => {
    let s = deal([62, 351, 244, 188, 149, 206], ACES_VS_NINES, BOARD);
    // You limp, Carol completes, Dave raises to $80, you call all-in for $62,
    // Carol moves all-in for $188, Dave folds.
    s = play(s, [fold, call, fold, fold, call, { type: 'raise', amount: 80 }, call, allin, fold]);
    s = advanceStreet(s);
    expect(s.log).toContain('Carol gets back 108 (not called)');
    // Main pot: $62 from each of you three. Side pot: $18 each from Carol and
    // Dave, which only Carol can win.
    expect(toGameState(s).pots).toEqual([
      { amount: 186, eligibleSeats: [0, 3] },
      { amount: 36, eligibleSeats: [3] },
    ]);
    s = finish(s);
    // Carol wins the $36 side pot but is $44 behind: not a winner.
    expect(winners(s)).toEqual([[0, 124, 'One Pair']]);
    expect(stacks(s)).toEqual([186, 351, 244, 144, 69, 206]);
  });
});

describe('the result', () => {
  // Both blinds play a royal flush on the board.
  const ROYAL = ['Ah', 'Kh', 'Qh', 'Jh', '10h'];
  const BLINDS = { 3: ['2c', '3d'], 4: ['4c', '5d'] } as Record<number, [string, string]>;

  it('says split pot when the tied hands just get back what they put in', () => {
    // The blinds check it down.
    const s = finish(play(deal([200, 200, 200, 200, 200, 200], BLINDS, ROYAL), [fold, fold, fold, fold, call, check, ...Array(6).fill(check)]));
    expect(winners(s)).toEqual([]);
    expect(s.results!.split).toBe(true);
    expect(toGameState(s).splitPot).toBe(true);
    expect(stacks(s)).toEqual([200, 200, 200, 200, 200, 200]);
  });

  it("lists each tied hand that gained from a folded player's chips", () => {
    // You limp; on the flop you bet $2, Carol folds, Dave calls; you and Dave
    // split Carol's $2.
    const s = finish(
      play(deal([200, 200, 200, 200, 200, 200], BLINDS, ROYAL), [
        fold, call, fold, fold, call, check,
        check, check, { type: 'bet', amount: 2 }, fold, call,
        check, check, check, check,
      ]),
    );
    expect(winners(s)).toEqual([[4, 1, 'Straight Flush'], [0, 1, 'Straight Flush']]);
    expect(s.results!.split).toBe(false);
  });

  it("doesn't list a player who won a side pot but lost more than that", () => {
    let s = deal([20, 200, 200, 290, 290, 200], { 0: ['As', 'Ah'], 3: ['Kd', 'Kc'], 4: ['Qd', 'Qc'] }, ['2c', '7d', '9h', 'Js', '4c']);
    // You're all-in for $20 preflop; Carol and Dave call. On the flop Carol
    // bets $10 and Dave calls.
    s = play(s, [fold, allin, fold, fold, call, call, { type: 'bet', amount: 10 }]);
    // The $10 in front of Carol isn't in a pot yet.
    expect(toGameState(s).pots).toEqual([{ amount: 60, eligibleSeats: [0, 3, 4] }]);
    s = play(s, [call]);
    s = advanceStreet(s);
    expect(toGameState(s).pots).toEqual([
      { amount: 60, eligibleSeats: [0, 3, 4] },
      { amount: 20, eligibleSeats: [3, 4] },
    ]);
    s = finish(play(s, [check, check, check, check]));
    // Carol's kings beat Dave's queens for the $20 side pot, but she put in $30.
    expect(winners(s)).toEqual([[0, 40, 'One Pair']]);
    expect(stacks(s)).toEqual([60, 200, 200, 280, 260, 200]);
  });
});
