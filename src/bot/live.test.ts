// Live decisions through the real solver (npm run build:solver), with the
// table's part played by stand-ins.
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handIndex, HAND_CARDS, HANDS, parseCard } from './cards';
import { decide, type BotMove, type Solvers } from './engine';
import { FLOP_ITERATIONS, liveSeats, LiveSolver, MULTIWAY_ITERATIONS, RIVER_ITERATIONS, TURN_ITERATIONS, type LiveAnswer } from './live';
import { replay, type HistAction, type View } from './replay';
import { tableDecide, tableRanges, type TableData } from './table';

// Solves take seconds on a slow machine.
vi.setConfig({ testTimeout: 60_000 });
vi.mock('./table', async (original) => ({ ...(await original<typeof import('./table')>()), tableDecide: vi.fn(), tableRanges: vi.fn() }));

const wasm = new WebAssembly.Module(readFileSync(new URL('./generated/live_solver.wasm', import.meta.url)));
const net = readFileSync(new URL('../../solver/nets/flop.bin', import.meta.url));
const newSolver = () => new LiveSolver(new WebAssembly.Instance(wasm, {}), net);

// The button (the human, seat 0) raises and the big blind (the bot, seat 2)
// calls; the flop is bet and called.
const act = (seat: number, type: HistAction['type'], to = 0): HistAction => ({ seat, type, to });
const TO_TURN = [act(3, 'fold'), act(4, 'fold'), act(5, 'fold'), act(0, 'raise', 5), act(1, 'fold', 1), act(2, 'call', 5), act(2, 'check'), act(0, 'bet', 5), act(2, 'call', 5)];
const BOARD = ['Js', '8h', '4d', '2c', '7s'].map(parseCard);

function view(then: HistAction[], cards = 4, hole = ['Jh', '8s']): View {
  return { bot: 2, button: 0, stacks: Array(6).fill(200), hole: [parseCard(hole[0]), parseCard(hole[1])], board: BOARD.slice(0, cards), actions: [...TO_TURN, ...then], seed: 7n, human: 0 };
}

/** The bot's first decision on the flop, or after `then`. */
const flop = (then: HistAction[] = []): View => ({ ...view([]), board: BOARD.slice(0, 3), actions: [...TO_TURN.slice(0, 6), ...then] });

// The button (the human) raises and the first `players` - 1 of the big blind,
// the small blind, UTG, MP and CO call; they all check until the street, where
// `then` is played.
function pot(players: number, then: HistAction[], street: 'turn' | 'river', bot = 2, hole?: string[]): View {
  const callers = [2, 1, 3, 4, 5].slice(0, players - 1).sort();
  const limp = [3, 4, 5].map((seat) => (callers.includes(seat) ? act(seat, 'call', 2) : act(seat, 'fold')));
  const blinds = [1, 2].map((seat) => (callers.includes(seat) ? act(seat, 'call', 5) : act(seat, 'fold', seat)));
  const limpers = callers.filter((seat) => seat > 2).map((seat) => act(seat, 'call', 5));
  const checks = [...callers, 0].map((seat) => act(seat, 'check'));
  const actions = [...limp, act(0, 'raise', 5), ...blinds, ...limpers, ...checks, ...(street === 'river' ? checks : []), ...then];
  return { ...view([], street === 'river' ? 5 : 4, hole), bot, actions };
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
  const seats = (v: View) => liveSeats(v, replay(v));
  const river = [act(2, 'check'), act(0, 'check')];

  it('takes the river with up to four players, and the flop and turn with two', () => {
    const checks = (...of: number[]) => of.map((seat) => act(seat, 'check'));
    expect(seats(pot(2, [], 'river'))).toEqual([0, 2]);
    expect(seats(pot(3, checks(1), 'river'))).toEqual([0, 1, 2]);
    expect(seats(pot(4, checks(1), 'river'))).toEqual([0, 1, 2, 3]);
    expect(seats(pot(4, [...checks(1, 2, 3), act(0, 'bet', 10), act(1, 'fold')], 'river'))).toEqual([0, 1, 2, 3]);
    expect(seats(pot(5, checks(1), 'river'))).toBeNull();
    expect(seats(pot(6, checks(1), 'river'))).toBeNull();
    // Not even when all but two have folded since.
    expect(seats(pot(5, [...checks(1), act(2, 'bet', 10), act(3, 'fold'), act(4, 'fold'), act(0, 'raise', 40), act(1, 'fold')], 'river'))).toBeNull();
    expect(seats(pot(2, [], 'turn'))).toEqual([0, 2]);
    expect(seats(pot(3, checks(1), 'turn'))).toBeNull();
  });

  it('takes every decision there, unless the flop is too deep for the net', () => {
    expect(seats(view([]))).toEqual([0, 2]);
    expect(seats(view([act(2, 'check'), act(0, 'bet', 10)]))).toEqual([0, 2]);
    expect(seats(view(river, 5))).toEqual([0, 2]);
    expect(seats(flop())).toEqual([0, 2]);
    // Not before the flop, and not with more chips left than the net has seen
    // (45 times the pot of 11).
    expect(seats({ ...flop(), board: [], actions: TO_TURN.slice(0, 5) })).toBeNull();
    expect(seats({ ...flop(), stacks: Array(6).fill(500) })).toEqual([0, 2]);
    expect(seats({ ...flop(), stacks: Array(6).fill(501) })).toBeNull();
    // Nor with three.
    const three = [...TO_TURN.slice(0, 4), act(1, 'call', 5), act(2, 'call', 5), act(1, 'check')];
    expect(seats({ ...flop(), actions: three })).toBeNull();
  });

  it('goes by who was in when the street began, the human among them', () => {
    expect(seats({ ...view([]), human: 4 })).toBeNull(); // folded
    expect(seats({ ...view([]), human: null })).toBeNull();
    // Three see the turn; the small blind folds there.
    const call = [...TO_TURN.slice(0, 4), act(1, 'call', 5), act(2, 'call', 5), act(1, 'check'), act(2, 'check'), act(0, 'check')];
    const three = { ...view([]), actions: [...call, act(1, 'check'), act(2, 'check'), act(0, 'bet', 10), act(1, 'fold')] };
    expect(seats(three)).toBeNull();
    const onRiver = { ...three, board: BOARD, actions: [...three.actions, act(2, 'call', 10)] };
    expect(seats(onRiver)).toEqual([0, 2]);
  });
});

describe('deciding live', () => {
  it('solves a whole turn, then the river from what the turn told', async () => {
    const pause = vi.fn(async () => {});
    const turn = { pause, random: () => 0 };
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
    const played = solver.rangesSoFar(river)!;
    const own = handIndex(river.hole[0], river.hole[1]);
    const p = (m: BotMove, type: string) => answerOf(m).options.find((o) => o.type === type)!.prob;
    expect(played[1][own]).toBeCloseTo(p(first, 'check') * p(second, 'call'), 5);
    const sum = (w: Float32Array) => w.reduce((a, b) => a + b, 0);
    expect(sum(played[0])).toBeLessThan(sum(ranges()[0]));
    const third = await decide(river, data, solvers);
    expect(third.live).toBe(true);
    expect(tableRanges).not.toHaveBeenCalled();
    expect(answerOf(third).exploitabilityPct).toBeLessThan(2);
    expect(tableDecide).not.toHaveBeenCalled();
  });

  it('solves the flop, then the turn from what the flop told', async () => {
    const pause = vi.fn(async () => {});
    const first = await decide(flop(), data, solvers, { pause, random: () => 0 });
    expect(first).toMatchObject({ live: true, action: { type: 'check' } });
    expect(answerOf(first)).toMatchObject({ iterations: FLOP_ITERATIONS, solves: 1 });
    expect(pause).toHaveBeenCalledTimes(FLOP_ITERATIONS / 12 - 1);
    expect(vi.mocked(tableRanges).mock.calls.at(-1)!.slice(1, 3)).toEqual([6, [0, 2]]);
    const bet = [act(2, 'check'), act(0, 'bet', 7)];
    const second = await decide(flop(bet), data, solvers);
    expect(second.live).toBe(true);
    const turn = { ...view([]), actions: [...TO_TURN.slice(0, 6), ...bet, act(2, 'call', 7)] };
    const own = handIndex(turn.hole[0], turn.hole[1]);
    const p = (m: BotMove, type: string) => answerOf(m).options.find((o) => o.type === type)!.prob;
    expect(solver.rangesSoFar(turn)![1][own]).toBeCloseTo(p(first, 'check') * p(second, 'call'), 5);
    vi.mocked(tableRanges).mockClear();
    expect((await decide(turn, data, solvers)).live).toBe(true);
    expect(tableRanges).not.toHaveBeenCalled();
    expect(tableDecide).not.toHaveBeenCalled();
  });

  it('goes on from the table when it began the turn there (the solver had crashed)', async () => {
    const m = await decide(view([act(2, 'check'), act(0, 'bet', 13)]), data, solvers);
    expect(m.live).toBe(false);
    expect(m.liveError).toContain("wasn't solved live");
    // And the river is solved from the table's ranges.
    const river = await decide(view([act(2, 'check'), act(0, 'bet', 13), act(2, 'call', 13)], 5), data, solvers);
    expect(river.live).toBe(true);
    expect(tableRanges).toHaveBeenLastCalledWith(expect.anything(), TO_TURN.length + 3, [0, 2], data);
  });

  it('has a strategy for its hand even if the table would not be here with it', async () => {
    vi.mocked(tableRanges).mockResolvedValue(ranges(0));
    // The bot holds the nuts, facing a bet: it never folds.
    const nuts = view([act(2, 'check'), act(0, 'check'), act(2, 'check'), act(0, 'bet', 10)], 5, ['10s', '9s']);
    const m = await decide(nuts, data, solvers);
    expect(m.live).toBe(true);
    expect(answerOf(m).iterations).toBe(RIVER_ITERATIONS);
    expect(answerOf(m).options[0].type).toBe('fold');
    expect(answerOf(m).options[0].prob).toBeLessThan(0.01);
  });

  it('solves a river with two bots once for both, until a bet changes it', async () => {
    const holes: Record<number, string[]> = { 1: ['Jh', '8s'], 2: ['Ah', 'Jd'] };
    const up = (bot: number, ...then: HistAction[]) => pot(3, then, 'river', bot, holes[bot]);
    vi.mocked(tableRanges).mockImplementation(async (_v, _upto, seats) => {
      const r = seats.map((_, q) => new Float32Array(HANDS).map((_, h) => (h % 12 === q && !HAND_CARDS[h].some((c) => BOARD.includes(c)) ? 1 : 0)));
      for (const bot of [1, 2]) r[bot][handIndex(parseCard(holes[bot][0]), parseCard(holes[bot][1]))] = 1;
      return r;
    });
    const pause = vi.fn(async () => {});
    const first = answerOf(await decide(up(1), data, solvers, { pause }));
    expect(first).toMatchObject({ solves: 1, iterations: MULTIWAY_ITERATIONS, emptyGuess: false });
    // (All-in would be for more than ten times the pot.)
    expect(first.options.map((o) => o.type)).toEqual(['check', 'bet']);
    expect(first.exploitabilityPct).toBeLessThan(2);
    // In parts, with pauses in between.
    expect(pause.mock.calls.length).toBeGreaterThanOrEqual(10);
    // Every player's range is the table's up to the river.
    expect(vi.mocked(tableRanges).mock.calls.at(-1)!.slice(1, 3)).toEqual([up(1).actions.length, [0, 1, 2]]);

    // The other bot plays by the same solve, without running it again.
    pause.mockClear();
    const second = answerOf(await decide(up(2, act(1, 'check')), data, solvers, { pause }));
    expect(second).toMatchObject({ solves: 0, iterations: MULTIWAY_ITERATIONS, decisionNodes: first.decisionNodes });
    expect(pause).not.toHaveBeenCalled();
    // The human bets a size that isn't in it.
    const bet = [act(1, 'check'), act(2, 'check'), act(0, 'bet', 11)];
    const third = answerOf(await decide(up(1, ...bet), data, solvers, { pause }));
    expect(third).toMatchObject({ solves: 1, iterations: MULTIWAY_ITERATIONS });
    expect(third.options.map((o) => o.type)).toEqual(['fold', 'call', 'raise', 'allin']);
    expect(answerOf(await decide(up(2, ...bet, act(1, 'fold')), data, solvers, { pause })).solves).toBe(0);
    expect(tableDecide).not.toHaveBeenCalled();
  });

  it('stops a solve when another decision comes in', async () => {
    const [v, nextHand] = [7n, 8n].map((seed) => ({ ...pot(2, [], 'river'), seed }));
    let next: Promise<BotMove> | undefined;
    const pause = vi.fn(async () => {
      next ??= decide(nextHand, data, solvers);
      await next;
    });
    expect(await decide(v, data, solvers, { pause })).toMatchObject({ live: false, liveError: 'another decision came in' });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(await next).toMatchObject({ live: true });
  });

  it('plays the table, and gets a new solver, when the solver crashes', async () => {
    solver.run = () => {
      throw new WebAssembly.RuntimeError('unreachable');
    };
    const m = await decide(view([]), data, solvers);
    expect(m).toMatchObject({ live: false, liveError: 'unreachable' });
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
