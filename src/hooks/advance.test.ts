import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeck } from '../engine/cards';
import { applyAction, createTable, endHand, legalActions, startHand, type Action, type EngineState } from '../engine/game';
import { advance, AdvanceError, BAR_DELAY_MS, STREET_PAUSE_MS, type Bot, type Thinking } from './advance';

// A bot that checks or calls, after `delay` ms (or fails on the n-th move).
function fakeBot(opts: { delay?: number; live?: boolean; failAt?: number } = {}): Bot & { moves: number } {
  const bot = {
    moves: 0,
    async bestMove(s: EngineState): Promise<Action> {
      bot.moves++;
      if (opts.failAt === bot.moves) throw new Error('no connection');
      await new Promise((r) => setTimeout(r, opts.delay ?? 0));
      const legal = legalActions(s)!;
      return { type: legal.actions.includes('check') ? 'check' : 'call' };
    },
    isLiveSolve: () => opts.live ?? false,
    warm: vi.fn(),
  };
  return bot;
}

// How long it takes here to split a pot before the flop.
const SPLIT_MS = 500;

// `pace` can be changed while it runs: the minimum thinking time (ms),
// whether a newer run took over, and whether busted players rebuy.
function run(bot: Bot, start = startHand(createTable()), pace: { min: number; cancelled: boolean; rebuys?: boolean } = { min: 0, cancelled: false }) {
  const states: EngineState[] = [];
  const times: number[] = []; // when each state came, from the start
  const thinks: (Thinking | null)[] = [];
  const splits: [boolean, number][] = []; // and when
  const t0 = performance.now();
  const done = advance(start, bot, {
    onState: (s) => {
      states.push(s);
      times.push(Math.round(performance.now() - t0));
    },
    onThink: (t) => thinks.push(t),
    cancelled: () => pace.cancelled,
    minThinkMs: () => pace.min,
    rebuys: () => pace.rebuys ?? false,
    onSplitting: (on) => splits.push([on, Math.round(performance.now() - t0)]),
    endHandAway: async (s) => {
      await new Promise((r) => setTimeout(r, SPLIT_MS));
      return endHand(s);
    },
  });
  return { done, states, times, thinks, splits, pace };
}

// The human up preflop, the bots before them having called.
async function toHuman(): Promise<EngineState> {
  const r = run(fakeBot());
  await vi.runAllTimersAsync();
  return r.done;
}

// The preflop betting just closed, everyone having called: the flop is next.
async function toFlop(): Promise<EngineState> {
  let s = await toHuman();
  while (s.phase === 'betting') s = applyAction(s, { type: legalActions(s)!.canCheck ? 'check' : 'call' });
  return s;
}

describe('advance', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('shows every bot move as it arrives, and stops for the human', async () => {
    const bot = fakeBot();
    const r = run(bot);
    await vi.runAllTimersAsync();
    const end = await r.done;
    // Seat 0 (the human) is up: every bot before it moved, one state each.
    expect(end.players[end.toAct].isHuman).toBe(true);
    expect(r.states.length).toBe(bot.moves);
    expect(r.states.at(-1)).toBe(end);
    // Fast moves get no bar.
    expect(r.thinks).toEqual([]);
  });

  it('shows the bar after a delay for slow table moves, and at once for live solves', async () => {
    const slow = run(fakeBot({ delay: 400 }));
    await vi.advanceTimersByTimeAsync(BAR_DELAY_MS - 1);
    expect(slow.thinks).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(slow.thinks.length).toBe(1);
    await vi.runAllTimersAsync();
    await slow.done;
    // Each bar goes away when its move arrives.
    expect(slow.thinks.filter((t) => t === null).length).toBe(slow.thinks.filter((t) => t !== null).length);

    const live = run(fakeBot({ delay: 400, live: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.thinks.length).toBe(1);
    await vi.runAllTimersAsync();
    await live.done;
  });

  it('reports a failed move with the state it stopped at', async () => {
    const bot = fakeBot({ failAt: 2 });
    const r = run(bot);
    const caught = r.done.catch((e) => e);
    await vi.runAllTimersAsync();
    const err = await caught;
    expect(err).toBeInstanceOf(AdvanceError);
    expect(err.message).toBe('no connection');
    expect(err.state).toBe(r.states.at(-1));
    expect(r.thinks.at(-1) ?? null).toBe(null);
  });

  it('warms the bots when a street is dealt', async () => {
    // Everyone checks or calls, so the flop comes before the human acts again.
    const bot = fakeBot();
    let s = startHand(createTable());
    const r = run(bot, s);
    await vi.runAllTimersAsync();
    s = await r.done;
    expect(bot.warm).not.toHaveBeenCalled();
    const after = run(bot, applyAction(s, { type: 'call' }));
    await vi.runAllTimersAsync();
    await after.done;
    expect(bot.warm).toHaveBeenCalled();
  });
});

describe('once the human folds', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('ends the hand there: no bot plays on, and nothing waits', async () => {
    // Before the flop (the bots called, and some are still to act), and on it.
    const preflop = await toHuman();
    const called = run(fakeBot(), applyAction(preflop, { type: 'call' }));
    await vi.runAllTimersAsync();
    for (const s of [preflop, await called.done]) {
      for (const min of [0, 3000]) {
        // (Folding when you could check isn't offered, but it ends the same way.)
        const start = applyAction(s, { type: 'fold' });
        const bot = fakeBot();
        const r = run(bot, start, { min, cancelled: false, rebuys: true });
        // All in the same step, without an await.
        expect(r.states).toHaveLength(1);
        await vi.runAllTimersAsync();
        const end = await r.done;
        expect(r.states).toEqual([end]);
        expect(r.times).toEqual([0]);
        expect(r.thinks).toEqual([]);
        expect(r.splits).toEqual([]);
        expect(bot.moves).toBe(0);
        expect(bot.warm).not.toHaveBeenCalled();
        expect(end.phase).toBe('hand-over');
        expect(end.results).toBeTruthy();
        expect(end.community).toEqual(s.community);
        expect(end.rebuys).toBe(true); // the setting as the hand ends
        expect(end.players.reduce((sum, p) => sum + p.stack, 0)).toBe(1200);
      }
    }
  });

  // You limp, the next player makes it $10 and everyone calls. You fold, which
  // leaves your $2 to split.
  async function limpFold(): Promise<EngineState> {
    let s = applyAction(await toHuman(), { type: 'call' });
    s = applyAction(s, { type: 'raise', amount: 10 });
    while (!s.players[s.toAct].isHuman) s = applyAction(s, { type: 'call' });
    return applyAction(s, { type: 'fold' });
  }

  it('shows the bets back at once while a pot is split before the flop', async () => {
    const start = await limpFold();
    const bot = fakeBot();
    const r = run(bot, start);
    // In the same step: the others have their $10, and no one is up.
    expect(r.states).toHaveLength(1);
    const [table] = r.states;
    expect(table.players.map((p) => p.stack)).toEqual([198, 200, 200, 200, 200, 200]);
    expect(table.players.every((p) => p.bet === 0)).toBe(true);
    expect(table).toMatchObject({ pot: 2, toAct: -1, results: null });
    expect(r.splits).toEqual([[true, 0]]);
    // The split follows once it's worked out.
    await vi.advanceTimersByTimeAsync(SPLIT_MS - 1);
    expect(r.states).toHaveLength(1);
    await vi.runAllTimersAsync();
    const end = await r.done;
    expect(r.states).toEqual([table, end]);
    expect(r.splits).toEqual([[true, 0], [false, SPLIT_MS]]);
    expect(end).toEqual(endHand(start));
    expect(bot.moves).toBe(0);
  });

  it("drops the split if a newer run took over meanwhile", async () => {
    const r = run(fakeBot(), await limpFold());
    r.pace.cancelled = true;
    await vi.runAllTimersAsync();
    await r.done;
    expect(r.states).toHaveLength(1);
    expect(r.splits).toEqual([[true, 0]]);
  });
});

describe('rebuys', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('are on or off as the setting has it when the hand ends', async () => {
    // Dealt from an unshuffled deck, you have ace-king and Brian (the big
    // blind) makes the straight 10 to ace. Everyone else folds.
    const brian: Bot = { ...fakeBot(), bestMove: async (s) => ({ type: s.toAct === 2 ? 'call' : 'fold' }) };
    const allin = async (before: boolean, after: boolean) => {
      const dealt = run(brian, startHand(createTable(), createDeck()));
      await vi.runAllTimersAsync();
      const r = run(brian, applyAction(await dealt.done, { type: 'allin' }), { min: 2000, cancelled: false, rebuys: before });
      await vi.advanceTimersByTimeAsync(1000); // Amy is up; Brian hasn't called yet
      r.pace.rebuys = after;
      await vi.runAllTimersAsync();
      const end = await r.done;
      expect(end.players.map((p) => p.stack)).toEqual([0, 199, 401, 200, 200, 200]);
      return end.phase;
    };
    expect(await allin(false, true)).toBe('hand-over');
    expect(await allin(true, true)).toBe('hand-over');
    expect(await allin(true, false)).toBe('match-over');
    expect(await allin(false, false)).toBe('match-over');
  });
});

describe('the minimum thinking time', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const pace = (min: number) => ({ min, cancelled: false });

  it('holds a quick move until the minimum, with the bar up meanwhile', async () => {
    const r = run(fakeBot({ delay: 5 }), undefined, pace(3000));
    await vi.advanceTimersByTimeAsync(BAR_DELAY_MS);
    expect(r.thinks.length).toBe(1);
    await vi.advanceTimersByTimeAsync(3000 - BAR_DELAY_MS - 1);
    expect(r.states).toEqual([]);
    expect(r.thinks.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.states.length).toBe(1);
    expect(r.thinks).toEqual([expect.anything(), null]);
    await vi.runAllTimersAsync();
    await r.done;
    // Every bot takes it, from when its turn starts.
    expect(r.times).toEqual(r.times.map((_, i) => 3000 * (i + 1)));
  });

  it("doesn't hold a move that took longer", async () => {
    const r = run(fakeBot({ delay: 800 }), undefined, pace(500));
    await vi.runAllTimersAsync();
    await r.done;
    expect(r.times).toEqual(r.times.map((_, i) => 800 * (i + 1)));
  });

  it('reports a failed move at once', async () => {
    const r = run(fakeBot({ failAt: 1 }), undefined, pace(3000));
    const caught = r.done.catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(await caught).toBeInstanceOf(AdvanceError);
  });

  it('keeps the last move of a street up before the next card', async () => {
    const start = applyAction(await toHuman(), { type: 'call' });
    const r = run(fakeBot(), start, pace(2000));
    await vi.runAllTimersAsync();
    await r.done;
    const flop = r.states.findIndex((s) => s.community.length === 3);
    expect(r.states[flop - 1].phase).toBe('street-complete');
    expect(r.states[flop - 1].players.some((p) => !p.isHuman && p.lastAction)).toBe(true);
    expect(r.times[flop] - r.times[flop - 1]).toBe(STREET_PAUSE_MS);
    expect(r.times[flop + 1] - r.times[flop]).toBe(2000);
  });

  it('deals an all-in one street at a time, then the result', async () => {
    // All-in, and everyone calls for it all.
    const start = applyAction(await toHuman(), { type: 'allin' });
    const r = run(fakeBot(), start, pace(2000));
    await vi.runAllTimersAsync();
    await r.done;
    const called = r.states.findIndex((s) => s.phase === 'street-complete');
    const after = r.states.slice(called);
    expect(after.map((s) => s.community.length)).toEqual([0, 3, 4, 5, 5]);
    expect(after.at(-1)!.results).toBeTruthy();
    const t = r.times.slice(called);
    expect(t.slice(1).map((x, i) => x - t[i])).toEqual([1000, 1000, 1000, 1000]);
  });

  it('shows the result at once when everyone else folds', async () => {
    const start = applyAction(await toHuman(), { type: 'allin' });
    const bot: Bot = { ...fakeBot(), bestMove: async () => ({ type: 'fold' }) };
    const r = run(bot, start, pace(2000));
    await vi.runAllTimersAsync();
    await r.done;
    expect(r.states.at(-1)!.results!.reveal).toBe(false);
    expect(r.times.at(-1)).toBe(r.times.at(-2));
  });

  it('lets a waiting bot go when the setting is lowered', async () => {
    const r = run(fakeBot(), undefined, pace(300_000));
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.states).toEqual([]);
    r.pace.min = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect(r.states.length).toBeGreaterThan(0);
  });

  it('plays and warms nothing after a newer run took over', async () => {
    const waiting = run(fakeBot(), undefined, pace(3000));
    await vi.advanceTimersByTimeAsync(1000);
    waiting.pace.cancelled = true;
    await vi.runAllTimersAsync();
    await waiting.done;
    expect(waiting.states).toEqual([]);

    // In the pause before a card.
    const s = await toFlop();
    const bot = fakeBot();
    const paused = run(bot, s, pace(3000));
    await vi.advanceTimersByTimeAsync(500);
    paused.pace.cancelled = true;
    await vi.runAllTimersAsync();
    await paused.done;
    expect(paused.states).toEqual([]);
    expect(bot.warm).not.toHaveBeenCalled();
  });

  it('at 0, deals the next street in the same step', async () => {
    const s = await toFlop();
    const r = run(fakeBot(), s);
    expect(r.states[0]?.community.length).toBe(3);
    await vi.runAllTimersAsync();
    await r.done;
  });
});
