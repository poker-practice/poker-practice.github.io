import { describe, expect, it } from 'vitest';
import { advanceStreet, applyAction, createTable, endHand, matchWinner, startHand, type Action, type EngineState } from './game';
import { createDeck } from './cards';
import { toGameState } from './adapt';

// Hands dealt from a fixed deck with Brian (seat 2) on the button, unless told
// otherwise, so Carol (seat 3) posts the small blind and Dave (seat 4) the big
// blind. Preflop, Emily (seat 5) acts first, then You (seat 0), Amy, Brian,
// Carol, Dave.
const DECK = createDeck();

function deal(stacks: number[], holes: Record<number, [string, string]>, board: string[], rebuys = false, button = 2): EngineState {
  const used = new Set([...Object.values(holes).flat(), ...board]);
  const spare = DECK.filter((c) => !used.has(c.id)).map((c) => c.id);
  const order: string[] = [];
  for (let seat = 0; seat < 6; seat++) if (stacks[seat] > 0) order.push(...(holes[seat] ?? [spare.shift()!, spare.shift()!]));
  order.push(...board);
  expect(new Set(order).size, 'a card dealt twice').toBe(order.length);
  const rest = DECK.filter((c) => !order.includes(c.id));
  const deck = [...rest, ...order.reverse().map((id) => DECK.find((c) => c.id === id)!)];
  const t = createTable();
  return startHand({ ...t, rebuys, button: (button + 5) % 6, players: t.players.map((p, i) => ({ ...p, stack: stacks[i] })) }, deck);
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

function finish(s: EngineState, phase = 'hand-over'): EngineState {
  while (s.phase === 'street-complete') s = advanceStreet(s);
  expect(s.phase).toBe(phase);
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

// Your all-in, called by Carol alone: with everyone at $200 it takes all of
// the loser's chips. (Dave's big blind, $2, goes to the winner too.)
const SHOWDOWN = [fold, allin, fold, fold, call, fold];
const NINES_VS_ACES = { 0: ['9s', '9c'], 3: ['As', '9d'] } as Record<number, [string, string]>;
const EVEN = [200, 200, 200, 200, 200, 200];
const message = (s: EngineState) => toGameState(s).gameOverMessage;
const inPlay = (s: EngineState) => s.players.reduce((sum, p) => sum + p.stack + p.commit, 0);

describe('a freezeout', () => {
  it('leaves a busted bot out of the next hands', () => {
    const s = finish(play(deal(EVEN, ACES_VS_NINES, BOARD), SHOWDOWN));
    expect(stacks(s)).toEqual([402, 200, 200, 0, 198, 200]);
    const next = startHand(s);
    expect(next.phase).toBe('betting');
    expect(next.players[3]).toMatchObject({ status: 'out', stack: 0, holeCards: [] });
    expect(next.button).toBe(4); // Carol's turn, skipped
    expect(inPlay(next)).toBe(1200);
  });

  it('is over when you bust, whoever is ahead', () => {
    const s = finish(play(deal(EVEN, NINES_VS_ACES, BOARD), SHOWDOWN), 'match-over');
    expect(stacks(s)).toEqual([0, 200, 200, 402, 198, 200]);
    expect(matchWinner(s)).toBe(null);
    expect(message(s)).toBe('You busted — game over');
    // Heads-up, that gives Carol every chip.
    const last = finish(play(deal([600, 0, 0, 600, 0, 0], NINES_VS_ACES, BOARD), [allin, call]), 'match-over');
    expect(matchWinner(last)!.name).toBe('Carol');
    expect(message(last)).toBe('You busted — game over');
  });

  it('is won with every chip', () => {
    const s = finish(play(deal([600, 0, 0, 600, 0, 0], ACES_VS_NINES, BOARD), [allin, call]), 'match-over');
    expect(stacks(s)).toEqual([1200, 0, 0, 0, 0, 0]);
    expect(message(s)).toBe('You win the match!');
  });
});

describe('rebuys', () => {
  it('give a busted bot a full stack for the next hand', () => {
    const s = finish(play(deal(EVEN, ACES_VS_NINES, BOARD, true), SHOWDOWN));
    // Until then the table shows they lost it all.
    expect(stacks(s)).toEqual([402, 200, 200, 0, 198, 200]);
    const next = startHand(s);
    expect(next.button).toBe(3); // Carol, in her turn
    expect(next.players[3]).toMatchObject({ status: 'active', stack: 200 });
    expect(next.players[3].holeCards).toHaveLength(2);
    expect(inPlay(next)).toBe(1400);
  });

  it("give you one too: busting doesn't end the match", () => {
    const s = finish(play(deal(EVEN, NINES_VS_ACES, BOARD, true), SHOWDOWN));
    expect(stacks(s)[0]).toBe(0);
    expect(message(s)).toBe(null);
    const next = startHand(s);
    expect(next.phase).toBe('betting');
    expect(next.players[0]).toMatchObject({ status: 'active', stack: 200 });
    expect(inPlay(next)).toBe(1400);
  });

  it('are only for players with nothing left', () => {
    const s = finish(play(deal([198, 200, 200, 200, 202, 200], ACES_VS_NINES, BOARD, true), SHOWDOWN));
    expect(stacks(s)).toEqual([398, 200, 200, 2, 200, 200]);
    const next = startHand(s);
    expect(next.players[3]).toMatchObject({ stack: 2, commit: 0 });
    expect(inPlay(next)).toBe(1200);
  });

  it('the first player to $1,200 wins, with others still in', () => {
    // You win $202 each time.
    const from = (you: number) => play(deal([you, 200, 200, 200, 200, 200], ACES_VS_NINES, BOARD, true), SHOWDOWN);
    const short = finish(from(997));
    expect(stacks(short)[0]).toBe(1199);
    expect(matchWinner(short)).toBe(null);
    const there = finish(from(998), 'match-over');
    expect(stacks(there)).toEqual([1200, 200, 200, 0, 198, 200]);
    expect(message(there)).toBe('You win the match!');
  });

  it('a bot can get there first, even with your last chips', () => {
    const s = finish(play(deal([200, 200, 200, 1100, 100, 200], NINES_VS_ACES, BOARD, true), SHOWDOWN), 'match-over');
    expect(stacks(s)).toEqual([0, 200, 200, 1302, 98, 200]);
    expect(message(s)).toBe('Carol wins the match');
  });

  it('two get there in the same hand: the one with more wins, and level they play on', () => {
    // You and Carol tie with a royal flush on the board and split what Emily
    // (and Dave, $2) put in before folding.
    const ROYAL = ['Ah', 'Kh', 'Qh', 'Jh', '10h'];
    const hand = (emily: number) =>
      play(deal([1190, 200, 200, 1190, 220, 200], { 0: ['2c', '3d'], 3: ['4c', '5d'] }, ROYAL, true), [
        { type: 'raise', amount: emily }, call, fold, fold, call, fold,
        check, check, { type: 'bet', amount: 2 }, call, fold,
        check, check, check, check,
      ]);
    const level = finish(hand(20));
    expect([stacks(level)[0], stacks(level)[3]]).toEqual([1201, 1201]);
    expect(message(level)).toBe(null);
    expect(startHand(level).phase).toBe('betting');
    // An odd chip goes to Carol, the first left of the button.
    const ahead = finish(hand(21), 'match-over');
    expect([stacks(ahead)[0], stacks(ahead)[3]]).toEqual([1201, 1202]);
    expect(message(ahead)).toBe('Carol wins the match');
  });

  it('turned on, bring back the players already out', () => {
    // Carol, on the button, folds her small blind.
    const s = finish(play(deal([600, 0, 0, 600, 0, 0], ACES_VS_NINES, BOARD), [fold]));
    const next = startHand({ ...s, rebuys: true });
    expect(next.players.map((p) => p.stack + p.commit)).toEqual([601, 200, 200, 599, 200, 200]);
    expect(next.players.every((p) => p.status === 'active')).toBe(true);
  });

  it('turned off after you bust, end the match at the deal, the last hand still showing', () => {
    const s = finish(play(deal(EVEN, NINES_VS_ACES, BOARD, true), SHOWDOWN));
    const next = startHand({ ...s, rebuys: false });
    expect(next).toEqual({ ...s, rebuys: false, phase: 'match-over' });
    expect(message(next)).toBe('You busted — game over');
  });

  it('turned off with extra chips in play, leave the match to be won at $1,200', () => {
    const s = finish(play(deal([998, 200, 200, 200, 200, 200], ACES_VS_NINES, BOARD), SHOWDOWN), 'match-over');
    expect(stacks(s)).toEqual([1200, 200, 200, 0, 198, 200]);
    expect(message(s)).toBe('You win the match!');
  });
});

// You fold with others still in, and the hand ends there.
describe('a hand you fold', () => {
  const bet = (amount: number): Action => ({ type: 'bet', amount });
  const raise = (amount: number): Action => ({ type: 'raise', amount });
  type Holes = Record<number, [string, string]>;
  // The others hold low clubs, out of the way.
  const BLANKS: Holes = { 1: ['3c', '4c'], 2: ['5c', '6c'], 5: ['8c', '10c'] };
  // On the turn Carol has three aces and Dave four to the flush. Of the 44 cards
  // not in sight, 7 win it for him: the hearts but the 2 and the 9, which pair
  // the board and give her a full house. (You folded two of the 7, but no one
  // knows that.)
  const SET_VS_DRAW: Holes = { ...BLANKS, 0: ['3h', '4h'], 3: ['As', 'Ad'], 4: ['Kh', 'Qh'] };
  const TURN = ['Ah', '7h', '2c', '9s', '5h'];
  // You make it $10 and only Carol and Dave call; then everyone checks the flop.
  const TO_TURN = [fold, raise(10), fold, fold, call, call, check, check, check];

  it("gives the street's bets back, and splits the pot from before them by equity", () => {
    // On the turn Carol bets $20, Dave calls and you fold.
    let s = play(deal(EVEN, SET_VS_DRAW, TURN), [...TO_TURN, bet(20), call, fold]);
    expect([s.phase, s.community.length]).toEqual(['street-complete', 4]);
    s = endHand(s);
    expect(s.log).toContain('Carol gets back 20');
    expect(s.log).toContain('Dave gets back 20');
    // 7/44 of the $30 is $4.77: Dave gets $5, and Carol $25.
    expect(stacks(s)).toEqual([190, 200, 200, 215, 195, 200]);
    expect(winners(s)).toEqual([[3, 15, '84% equity']]);
    expect(s.log).toContain('Split by equity: Carol 84%, Dave 16%');
    expect(s).toMatchObject({ phase: 'hand-over', pot: 0, toAct: -1 });
    // No more cards came, and no one had to show.
    expect(s.community).toHaveLength(4);
    const ui = toGameState(s);
    expect(ui).toMatchObject({ phase: 'hand_complete', showdown: false, splitPot: false, betsReturned: false, totalPot: 0, humanCanAct: false });
    expect(ui.players.every((p) => p.currentBet === 0 && !p.mucked)).toBe(true);
  });

  it('does the same while someone could still answer', () => {
    // Dave bets $50, or raises Carol's $20 to $60, and you fold before she acts.
    for (const moves of [[check, bet(50)], [bet(20), raise(60)]]) {
      const before = play(deal(EVEN, SET_VS_DRAW, TURN), [...TO_TURN, ...moves, fold]);
      expect([before.phase, before.toAct]).toEqual(['betting', 3]);
      const s = endHand(before);
      expect(stacks(s)).toEqual([190, 200, 200, 215, 195, 200]);
      expect(winners(s)).toEqual([[3, 15, '84% equity']]);
    }
  });

  it('leaves your own bet in the pot', () => {
    // You bet $10 on the turn, Carol makes it $30, Dave calls and you fold.
    const s = endHand(play(deal(EVEN, SET_VS_DRAW, TURN), [...TO_TURN, check, check, bet(10), raise(30), call, fold]));
    // 7/44 of the $40 is $6.36: Dave gets $6, and Carol $34.
    expect(stacks(s)).toEqual([180, 200, 200, 224, 196, 200]);
    expect(winners(s)).toEqual([[3, 24, '84% equity']]);
  });

  it('gives everything back before the flop if no one folded any chips', () => {
    const nothing = (s: EngineState) => {
      expect(stacks(s)).toEqual(EVEN);
      expect(winners(s)).toEqual([]);
      expect(toGameState(s)).toMatchObject({ phase: 'hand_complete', showdown: false, splitPot: false, betsReturned: true });
      expect(s.community).toEqual([]);
    };
    // Only the blinds are in, and Carol's aces are far ahead of Dave's 7-2.
    nothing(endHand(play(deal(EVEN, { ...BLANKS, 3: ['As', 'Ac'], 4: ['7h', '2d'] }, []), [fold, fold])));
    // You're on the button. Carol raises and Dave calls; the blinds, Amy and
    // Brian, are still to act.
    nothing(endHand(play(deal(EVEN, {}, [], false, 0), [raise(6), call, fold, fold])));
  });

  it('splits what was folded before the flop', () => {
    // You limp, Amy makes it $10 and Brian calls; the blinds and you fold: $5.
    const holes: Holes = { 1: ['Qs', 'Qc'], 2: ['Ah', 'Kh'] };
    const s = endHand(play(deal(EVEN, holes, []), [fold, call, raise(10), call, fold, fold, fold]));
    // 53.8% of it is $2.69.
    expect(stacks(s)).toEqual([198, 203, 202, 199, 198, 200]);
    expect(winners(s)).toEqual([[1, 3, '54% equity'], [2, 2, '46% equity']]);
  });

  // Amy has a royal flush on the flop, and Dave can't catch Carol's three aces.
  const ROYAL: Holes = { ...BLANKS, 0: ['3h', '4h'], 1: ['Ks', 'Qs'], 3: ['Ah', 'Ad'], 4: ['2d', '3d'] };
  const ROYAL_BOARD = ['As', 'Js', '10s', '9c', '9d'];

  it('keeps the side pots of the earlier streets', () => {
    // Amy is all-in for $20, called by Carol, Dave and you: $80. On the flop
    // those three put in $15 each on the side: $45. On the turn Carol bets $30,
    // Dave calls and you fold.
    const s = endHand(
      play(deal([200, 20, 200, 200, 200, 200], ROYAL, ROYAL_BOARD), [
        fold, raise(20), call, fold, call, call,
        bet(15), call, call,
        bet(30), call, fold,
      ]),
    );
    expect(stacks(s)).toEqual([165, 80, 200, 210, 165, 200]);
    expect(winners(s)).toEqual([[1, 60, '64% equity'], [3, 10, '36% equity']]);
  });

  it('lets a short all-in win only as much of your bet as they matched', () => {
    // $40 before the turn. There you bet $10, Amy calls with her last $5, Carol
    // makes it $30, Dave calls and you fold. Amy can win $5 of your $10, and
    // Carol wins the rest of it.
    const s = endHand(
      play(deal([200, 15, 200, 200, 200, 200], ROYAL, ROYAL_BOARD), [
        fold, raise(10), call, fold, call, call,
        check, check, check, check,
        check, check, bet(10), call, raise(30), call, fold,
      ]),
    );
    expect(stacks(s)).toEqual([180, 50, 200, 195, 190, 200]);
    expect(winners(s)).toEqual([[1, 35, '90% equity']]);
  });

  it('gives the odd chip of level shares to the first left of the button', () => {
    // Carol and Dave both flop the straight to the ace, which nothing can beat.
    // Amy's last $3 are in too: $39 in all.
    const holes: Holes = { ...BLANKS, 3: ['As', 'Kd'], 4: ['Ad', 'Ks'] };
    const s = endHand(
      play(deal([200, 3, 200, 200, 200, 200], holes, ['Qh', 'Jh', '10d', '2h', '7h']), [
        fold, raise(12), call, fold, call, call,
        bet(10), call, fold,
      ]),
    );
    expect(stacks(s)).toEqual([188, 0, 200, 208, 207, 200]);
    expect(winners(s)).toEqual([[3, 8, '50% equity'], [4, 7, '50% equity']]);
  });

  it('goes to the best hand on the river, unshown while the betting was open', () => {
    // The 5 of hearts makes Dave's flush. He bets $50 and you fold, with Carol
    // still to answer.
    const s = endHand(play(deal(EVEN, SET_VS_DRAW, TURN), [...TO_TURN, check, check, check, check, bet(50), fold]));
    expect(stacks(s)).toEqual([190, 200, 200, 190, 220, 200]);
    expect(winners(s)).toEqual([[4, 20, '100% equity']]);
    expect(toGameState(s).showdown).toBe(false);
  });

  it("goes to showdown if your fold ends the river's betting, and its bets go back too", () => {
    const s = endHand(play(deal(EVEN, SET_VS_DRAW, TURN), [...TO_TURN, check, check, check, bet(50), call, fold]));
    expect(stacks(s)).toEqual([190, 200, 200, 190, 220, 200]);
    expect(winners(s)).toEqual([[4, 20, 'Flush']]);
    expect(toGameState(s).showdown).toBe(true);
  });

  it('goes to the last player left, as ever', () => {
    const before = play(deal(EVEN, {}, BOARD), [raise(6), fold, fold, fold, fold, fold]);
    const s = endHand(before);
    expect(s).toEqual(advanceStreet(before));
    expect(winners(s)).toEqual([[5, 3, 'opponents folded']]);
  });

  it('shows the hands of an all-in with nothing left to decide', () => {
    // On the turn Carol moves all-in for $36 and Dave calls, then you fold.
    const s = endHand(play(deal([200, 200, 200, 46, 200, 200], SET_VS_DRAW, TURN), [...TO_TURN, allin, call, fold]));
    expect(stacks(s)).toEqual([190, 200, 200, 61, 195, 200]);
    const ui = toGameState(s);
    expect(ui.showdown).toBe(true);
    // No one mucks, and no hand is named before the board is complete.
    expect(ui.players.map((p) => [p.mucked, p.handDescription])).toEqual(Array(6).fill([false, undefined]));
  });

  it("doesn't show an all-in that could still be called", () => {
    // On the turn Dave moves all-in for $36 and you fold, with Carol to answer.
    const s = endHand(play(deal([200, 200, 200, 200, 46, 200], SET_VS_DRAW, TURN), [...TO_TURN, check, allin, fold]));
    expect(stacks(s)).toEqual([190, 200, 200, 215, 41, 200]);
    expect(toGameState(s).showdown).toBe(false);
  });

  it('can bust a player with no chance left, and win the match', () => {
    // Dave's last $10 went in before the flop; on the turn Carol has four aces.
    const holes: Holes = { ...SET_VS_DRAW, 4: ['7d', '7c'] };
    const hand = (carol: number) =>
      endHand(
        play(deal([200, 200, 200, carol, 10, 200], holes, ['Ah', '7h', '2c', 'Ac', '9s'], true), [
          fold, raise(10), fold, fold, call, call,
          check, check,
          bet(5), fold,
        ]),
      );
    const short = hand(1179);
    expect(stacks(short)).toEqual([190, 200, 200, 1199, 0, 200]);
    expect(short.phase).toBe('hand-over');
    const there = hand(1180);
    expect(there.phase).toBe('match-over');
    expect(message(there)).toBe('Carol wins the match');
  });
});
