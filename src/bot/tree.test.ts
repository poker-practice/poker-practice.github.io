import { describe, expect, it } from 'vitest';
import tables from './tables.json';
import { BUCKETS } from './table';
import { countTree, expand, portionActions, portionOffset, root, streetStart, child, walkSubtree, type Players } from './tree';
import { actLabel } from './translate';

// The whole tree of every table matches its strategy file's size (entries =
// Σ groups × actions per street). The big 6-max tables take minutes: run
// them with ALL_TABLES=1.
const all = process.env.ALL_TABLES === '1';
const list = Object.entries(tables as Record<string, { players: Players; stack: number; entries: number }>).filter(
  ([k, t]) => all || t.players === 2 || k === '6p-s12',
);

describe('the abstract trees match the trained tables', () => {
  for (const [k, t] of list) {
    it(k, () => {
      const c = countTree(t.players, t.stack);
      expect(streetStart(c.actions, BUCKETS)[4]).toBe(t.entries);
    }, 600_000);
  }

  it('opens from UTG as the engine does', () => {
    const r = root(6, 200);
    expect(expand(r).acts.map(actLabel)).toEqual(['fold', 'call', 'raise to 5 (60% pot)', 'raise to 7 (100% pot)', 'all-in 200']);
    expect(expand(root(2, 200)).player).toBe(0);
  });

  it('5-, 4- and 3-handed tables are the 6-max tree after UTG, MP and CO fold', () => {
    let n = root(6, 200);
    for (const seat of [3, 4, 5, 0, 1]) {
      const ex = expand(n);
      expect(ex.player).toBe(seat);
      expect(ex.acts[0].kind).toBe('fold');
      n = child(n, ex, 0)!;
    }
  });

  it('finds a node’s offset in its street root’s portion', () => {
    // Every node of a flop portion: the offset equals the pre-order sum.
    const flopRoot = (() => {
      let n = root(2, 50);
      // BTN calls, BB checks: the flop.
      n = child(n, expand(n), 1)!;
      n = child(n, expand(n), 0)!;
      return n;
    })();
    expect(flopRoot.s.street).toBe('flop');
    let running = 0;
    let checked = 0;
    walkSubtree(flopRoot, (_, ex, path) => {
      expect(portionOffset(flopRoot, path).offset).toBe(running);
      running += ex.acts.length;
      checked++;
    }, 1);
    expect(running).toBe(portionActions(flopRoot));
    expect(checked).toBeGreaterThan(10);
  });
});
