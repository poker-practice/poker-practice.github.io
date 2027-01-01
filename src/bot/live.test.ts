// Live decisions through the real solver (npm run build:solver), with the
// table's part played by stand-ins.
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handIndex, HAND_CARDS, HANDS, parseCard } from './cards';
import { decide, type BotMove, type Solvers } from './engine';
import { liveSeats, LiveSolver, TURN_ITERATIONS, type LiveAnswer } from './live';
import { replay, type HistAction, type View } from './replay';
import { tableDecide, tableRanges, type TableData } from './table';
import { timeTurn } from './turn-time';

// Solves take seconds on a slow machine.
vi.setConfig({ testTimeout: 60_000 });
vi.mock('./table', async (original) => ({ ...(await original<typeof import('./table')>()), tableDecide: vi.fn(), tableRanges: vi.fn() }));

const wasm = new WebAssembly.Module(readFileSync(new URL('./generated/live_solver.wasm', import.meta.url)));
const newSolver = () => new LiveSolver(new WebAssembly.Instance(wasm, {}));

// The button (the human, seat 0) raises and the big blind (the bot, seat 2)
// calls; the flop is bet and called.
const act = (seat: number, type: HistAction['type'], to = 0): HistAction => ({ seat, type, to });
const TO_TURN = [act(3, 'fold'), act(4, 'fold'), act(5, 'fold'), act(0, 'raise', 5), act(1, 'fold', 1), act(2, 'call', 5), act(2, 'check'), act(0, 'bet', 5), act(2, 'call', 5)];
const BOARD = ['Js', '8h', '4d', '2c', '7s'].map(parseCard);

function view(then: HistAction[], cards = 4, hole = ['Jh', '8s']): View {
  return { bot: 2, button: 0, stacks: Array(6).fill(200), hole: [parseCard(hole[0]), parseCard(hole[1])], board: BOARD.slice(0, cards), actions: [...TO_TURN, ...then], seed: 7n, human: 0 };
}

const data = {} as TableData; // the stand-ins don't read it
const FROM_TABLE = { action: { type: 'check' }, dist: [], debug: {} } as unknown as Awaited<ReturnType<typeof tableDecide>>;
const answerOf = (m: BotMove) => (m.debug as { live: LiveAnswer }).live;

/** Every 40th hand that the flop and turn allow; the bot's (Jh 8s) too. */
function ranges(own = 1): [Float32Array, Float32Array] {
  const some = (from: number) => new Float32Array(HANDS).map((_, h) => (h % 40 === from && !HAND_CARDS[h].some((c) => BOARD.slice(0, 4).includes(c)) ? 1 : 0));
  const [human, bot] = [some(3), some(11)];
  bot[handIndex(parseCard('Jh'), parseCard('8s'))] = own;
  return [human, bot]; // by seat: the human is seat 0
}

let solver: LiveSolver;
let solvers: Solvers;
const reset = vi.fn();
beforeEach(() => {
  vi.mocked(tableRanges).mockReset().mockImplementation(async () => ranges());
  vi.mocked(tableDecide).mockReset().mockResolvedValue(FROM_TABLE);
  reset.mockClear();
  solver = newSolver();
  solvers = { get: async () => solver, reset };
});

describe('liveSeats', () => {
  const seats = (v: View, turn?: boolean) => liveSeats(v, replay(v), turn);
  const river = [act(2, 'check'), act(0, 'check')];

  it('takes the river always, and the turn when asked to', () => {
    expect(seats(view([]))).toBeNull();
    expect(seats(view([]), true)).toEqual([0, 2]);
    expect(seats(view([act(2, 'check'), act(0, 'bet', 10)]), true)).toEqual([0, 2]);
    expect(seats(view(river, 5))).toEqual([0, 2]);
    expect(seats(view(river, 5), true)).toEqual([0, 2]);
    // Not the flop.
    const flop = { ...view([]), board: BOARD.slice(0, 3), actions: TO_TURN.slice(0, 6) };
    expect(seats(flop, true)).toBeNull();
  });

  it('is only for the human and one bot since the street began', () => {
    expect(seats({ ...view([]), human: 4 }, true)).toBeNull(); // folded
    expect(seats({ ...view([]), human: null }, true)).toBeNull();
    // Three see the turn; the small blind folds there.
    const call = [...TO_TURN.slice(0, 4), act(1, 'call', 5), act(2, 'call', 5), act(1, 'check'), act(2, 'check'), act(0, 'check')];
    const three = { ...view([]), actions: [...call, act(1, 'check'), act(2, 'check'), act(0, 'bet', 10), act(1, 'fold')] };
    expect(seats(three, true)).toBeNull();
    const onRiver = { ...three, board: BOARD, actions: [...three.actions, act(2, 'call', 10)] };
    expect(seats(onRiver)).toEqual([0, 2]);
  });
});

describe('deciding live', () => {
  it('plays the turn from the table unless told to solve it', async () => {
    const m = await decide(view([]), data, solvers);
    expect(m).toMatchObject({ live: false, liveError: undefined, action: { type: 'check' } });
    expect(tableRanges).not.toHaveBeenCalled();
  });

  it('solves a whole turn, then the river from what the turn told', async () => {
    const pause = vi.fn(async () => {});
    const turn = { liveTurn: true, pause, random: () => 0 };
    const first = await decide(view([]), data, solvers, turn);
    expect(first).toMatchObject({ live: true, action: { type: 'check' } }); // random() 0: the first option
    expect(answerOf(first)).toMatchObject({ iterations: TURN_ITERATIONS, solves: 1, emptyGuess: false });
    expect(answerOf(first).options.reduce((t, o) => t + o.prob, 0)).toBeCloseTo(1, 4);
    expect(pause).toHaveBeenCalledTimes(TURN_ITERATIONS - 1);
    // Both ranges are the table's from the start of the turn.
    expect(vi.mocked(tableRanges).mock.calls.at(-1)!.slice(1, 3)).toEqual([TO_TURN.length, [0, 2]]);

    // The human bets a size no one has on the menu; the bot answers.
    const bet = [act(2, 'check'), act(0, 'bet', 13)];
    const second = await decide(view(bet), data, solvers, { ...turn, random: () => 0.999999 });
    expect(second.live).toBe(true);
    expect(answerOf(second).options.map((o) => o.type)).toEqual(['fold', 'call', 'raise', 'allin']);

    // It calls: the river's ranges come from the turn's solves, not the table.
    vi.mocked(tableRanges).mockClear();
    const river = view([...bet, act(2, 'call', 13)], 5);
    const played = solver.rangesAfterTurn(river)!;
    const own = handIndex(river.hole[0], river.hole[1]);
    const p = (m: BotMove, type: string) => answerOf(m).options.find((o) => o.type === type)!.prob;
    expect(played.bot[own]).toBeCloseTo(p(first, 'check') * p(second, 'call'), 5);
    const sum = (w: Float32Array) => w.reduce((a, b) => a + b, 0);
    expect(sum(played.human)).toBeLessThan(sum(ranges()[0]));
    // (Also with the setting off by now.)
    const third = await decide(river, data, solvers);
    expect(third.live).toBe(true);
    expect(tableRanges).not.toHaveBeenCalled();
    expect(answerOf(third).exploitabilityPct).toBeLessThan(2);
    expect(tableDecide).not.toHaveBeenCalled();
  });

  it('goes on from the table when it began the turn there (the setting came on since)', async () => {
    const m = await decide(view([act(2, 'check'), act(0, 'bet', 13)]), data, solvers, { liveTurn: true });
    expect(m.live).toBe(false);
    expect(m.liveError).toContain("wasn't solved live");
    // And the river is solved from the table's ranges.
    const river = await decide(view([act(2, 'check'), act(0, 'bet', 13), act(2, 'call', 13)], 5), data, solvers, { liveTurn: true });
    expect(river.live).toBe(true);
    expect(tableRanges).toHaveBeenLastCalledWith(expect.anything(), TO_TURN.length + 3, [0, 2], data);
  });

  it('has a strategy for its hand even if the table would not be here with it', async () => {
    vi.mocked(tableRanges).mockResolvedValue(ranges(0));
    // The bot holds the nuts, facing a bet: it never folds.
    const nuts = view([act(2, 'check'), act(0, 'check'), act(2, 'check'), act(0, 'bet', 10)], 5, ['10s', '9s']);
    const m = await decide(nuts, data, solvers);
    expect(m.live).toBe(true);
    expect(answerOf(m).options[0].type).toBe('fold');
    expect(answerOf(m).options[0].prob).toBeLessThan(0.01);
  });

  it('plays the table, and gets a new solver, when the solver crashes', async () => {
    solver.runTurn = () => {
      throw new WebAssembly.RuntimeError('unreachable');
    };
    const m = await decide(view([]), data, solvers, { liveTurn: true });
    expect(m).toMatchObject({ live: false, liveError: 'unreachable' });
    expect(reset).toHaveBeenCalledTimes(1);
  });
});

describe('timeTurn', () => {
  it('times a decision with a full table and one with two players left', async () => {
    const pause = vi.fn(async () => {});
    const { fullTable, headsUp } = await timeTurn(newSolver(), pause);
    expect(fullTable).toBeGreaterThan(50);
    expect(headsUp).toBeGreaterThan(fullTable);
    expect(headsUp).toBeLessThan(600_000);
    expect(pause).toHaveBeenCalledTimes(40);
  });
});
