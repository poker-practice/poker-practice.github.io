// How long the bots take to solve a turn decision on this device, for the
// Settings page: two typical ones are started and their iterations timed.
import { HAND_CARDS, handIndex, HANDS, parseCard } from './cards';
import { TURN_ITERATIONS, type LiveSolver } from './live';
import type { HistAction, View } from './replay';

/** How long a turn decision takes to solve, on average (ms). */
export interface TurnTimes {
  /** With everyone still in the match. */
  fullTable: number;
  /** With only the bot and the human left: they play far more hands. */
  headsUp: number;
}

interface Typical {
  view: View;
  botHands: number;
  humanHands: number;
}

// A raised pot, bet and called on the flop, with the bot to act on the turn.
// What the solve costs depends most on how many hands the two may have. With
// these many it costs what such decisions do on average (they vary a lot, up
// to three times that).
const FULL_TABLE: Typical = { view: spot([200, 200, 200, 200, 200, 200], 2, [3, 4, 5], [1]), botHands: 370, humanHands: 240 };
const HEADS_UP: Typical = { view: spot([600, 0, 600, 0, 0, 0], 2, [], []), botHands: 900, humanHands: 580 };

/** The human (seat 0, on the button) raises and bets the flop; `bot` calls. */
function spot(stacks: number[], bot: number, foldFirst: number[], foldNext: number[]): View {
  const act = (seat: number, type: HistAction['type'], to = 0): HistAction => ({ seat, type, to });
  return {
    bot,
    button: 0,
    stacks,
    hole: [parseCard('Ah'), parseCard('Jh')],
    board: ['Js', '8h', '4d', '2c'].map(parseCard),
    actions: [
      ...foldFirst.map((seat) => act(seat, 'fold')),
      act(0, 'raise', 5),
      ...foldNext.map((seat) => act(seat, 'fold', 1)),
      act(bot, 'call', 5),
      act(bot, 'check'),
      act(0, 'bet', 5),
      act(bot, 'call', 5),
    ],
    seed: 1n,
    human: 0,
  };
}

/** `n` hands, spread over the deck. */
function someHands(n: number, board: number[]): Float32Array {
  const onBoard = (h: number) => HAND_CARDS[h].some((c) => board.includes(c));
  const all = Array.from({ length: HANDS }, (_, i) => (i * 617) % HANDS).filter((h) => !onBoard(h));
  const w = new Float32Array(HANDS);
  for (const h of all.slice(0, n)) w[h] = 1;
  return w;
}

/** How long a decision takes to solve, from `timed` of its iterations after
 *  `first` others. */
async function time(solver: LiveSolver, { view, botHands, humanHands }: Typical, first: number, timed: number, pause: () => Promise<void>): Promise<number> {
  const ranges = { bot: someHands(botHands, view.board), human: someHands(humanHands, view.board) };
  ranges.bot[handIndex(view.hole[0], view.hole[1])] = 1;
  const { error } = solver.startTurn(view, ranges);
  if (error) throw new Error(error);
  const ms: number[] = [];
  for (let i = 0; i < first + timed; i++) {
    const t = performance.now();
    solver.runTurn(1);
    if (i >= first) ms.push(performance.now() - t);
    await pause();
  }
  // The median, as other work can hold an iteration up.
  return ms.sort((a, b) => a - b)[timed >> 1] * TURN_ITERATIONS;
}

/** Times both on a new `solver`. `pause` runs between iterations. */
export async function timeTurn(solver: LiveSolver, pause: () => Promise<void>): Promise<TurnTimes> {
  // The browser compiles the solver better as it runs: the first iterations
  // don't count.
  const fullTable = await time(solver, FULL_TABLE, 15, 15, pause);
  const headsUp = await time(solver, HEADS_UP, 3, 7, pause);
  return { fullTable, headsUp };
}
