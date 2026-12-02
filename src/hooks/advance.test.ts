import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyAction, createTable, legalActions, startHand, type Action, type EngineState } from '../engine/game';
import { advance, AdvanceError, BAR_DELAY_MS, type Bot, type Thinking } from './advance';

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
    expectedMs: () => 1000,
    warm: vi.fn(),
  };
  return bot;
}

function run(bot: Bot, start = startHand(createTable())) {
  const states: EngineState[] = [];
  const thinks: (Thinking | null)[] = [];
  const done = advance(start, bot, { onState: (s) => states.push(s), onThink: (t) => thinks.push(t), cancelled: () => false });
  return { done, states, thinks };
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
    expect(slow.thinks[0]?.ms).toBe(1000 - BAR_DELAY_MS);
    await vi.runAllTimersAsync();
    await slow.done;
    // Each bar goes away when its move arrives.
    expect(slow.thinks.filter((t) => t === null).length).toBe(slow.thinks.filter((t) => t !== null).length);

    const live = run(fakeBot({ delay: 400, live: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.thinks[0]?.ms).toBe(1000);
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
