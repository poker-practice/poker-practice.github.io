import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTable, startHand, type EngineState } from './game';
import { loadTable, saveTable } from './saved';

// The saved match, against an in-memory localStorage.
let saved: Map<string, string>;
beforeEach(() => {
  saved = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
    removeItem: (k: string) => void saved.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

const save = (stacks: unknown, button: unknown = 2, handNumber: unknown = 7) =>
  saved.set('6max-match', JSON.stringify({ stacks, button, handNumber }));
const seats = (s: EngineState) => s.players.map((p) => p.stack);
/** The table loaded, or null for a new match. */
function load(rebuys: boolean): EngineState | null {
  const s = loadTable(rebuys);
  expect(s.phase).toBe('waiting');
  if (s.handNumber > 0) return s;
  expect(s).toEqual(createTable());
  return null;
}

/** The table between hands with these stacks. */
const after = (stacks: number[], phase: EngineState['phase'] = 'hand-over'): EngineState => {
  const t = createTable();
  return { ...t, phase, button: 3, handNumber: 12, players: t.players.map((p, i) => ({ ...p, stack: stacks[i] })) };
};

describe('the saved match', () => {
  it('comes back between hands, and is forgotten once the match is over', () => {
    expect(load(false)).toBe(null);
    saveTable(after([350, 0, 250, 200, 200, 200]));
    const s = load(false)!;
    expect(seats(s)).toEqual([350, 0, 250, 200, 200, 200]);
    expect([s.button, s.handNumber]).toEqual([3, 12]);
    expect(s.players.map((p) => p.status)).toEqual(['active', 'out', 'active', 'active', 'active', 'active']);
    // A hand in progress doesn't touch it.
    saveTable(startHand(s));
    expect(seats(load(false)!)).toEqual([350, 0, 250, 200, 200, 200]);
    saveTable(after([1200, 0, 0, 0, 0, 0], 'match-over'));
    expect(saved.size).toBe(0);
  });

  it('keeps the chips rebuys added, with rebuys on or off since', () => {
    saveTable(after([1150, 250, 200, 600, 199, 1]));
    for (const rebuys of [true, false]) expect(seats(load(rebuys)!)).toEqual([1150, 250, 200, 600, 199, 1]);
  });

  it('has the busted back in with rebuys on: you, and bots already out', () => {
    saveTable(after([0, 400, 0, 600, 200, 200]));
    const s = load(true)!;
    expect(seats(s)).toEqual([200, 400, 200, 600, 200, 200]);
    expect(s.players.every((p) => p.status === 'active')).toBe(true);
    // They rebuy once: dealing gives no one more.
    const chips = startHand({ ...s, rebuys: true }).players.map((p) => p.stack + p.commit);
    expect(chips).toEqual([200, 400, 200, 600, 200, 200]);
    // In a freezeout, your bust ended that match.
    expect(load(false)).toBe(null);
  });

  it('is over once someone has $1,200', () => {
    save([1200, 0, 0, 0, 0, 0]);
    expect(load(false)).toBe(null);
    expect(load(true)).toBe(null);
    save([200, 200, 1250, 350, 0, 0]);
    expect(load(false)).toBe(null);
    expect(load(true)).toBe(null);
    // Level at the top, they're still playing.
    save([1210, 200, 180, 1210, 200, 200]);
    expect(seats(load(true)!)).toEqual([1210, 200, 180, 1210, 200, 200]);
  });

  it('starts over if the record is damaged or chips are missing', () => {
    const bad: [unknown, unknown?, unknown?][] = [
      [[200, 200, 200, 200, 200]],
      [[200, 200, 200, 200, 200, 199]],
      [[200, 200, 200, 200, 200, 201]],
      [[200, 200, 200, 200, 0, 0]],
      [[400, 400, 400, 200, 0, -200]],
      [[200.5, 199.5, 200, 200, 200, 200]],
      [['200', 200, 200, 200, 200, 200]],
      ['no'],
      [[200, 200, 200, 200, 200, 200], 6],
      [[200, 200, 200, 200, 200, 200], 2, -1],
    ];
    for (const args of bad) {
      save(...args);
      for (const rebuys of [true, false]) expect(load(rebuys), JSON.stringify(args)).toBe(null);
    }
    saved.set('6max-match', '{oops');
    expect(load(true)).toBe(null);
  });
});
