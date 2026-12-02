// The abstract betting tree of one trained table (6 or 2 players at an equal
// stack), as the 6-max engine builds it (cfr/sixmax_cfr/src/tree.rs, menu v1).
//
// The engine builds the whole tree; the browser never does. A node here is
// the abstract hand's state (the app's rules, `src/engine/game.ts`, of which
// the engine's rules are a port) plus the number of bets and raises so far
// on the street, and expanding it gives the same actions in the same order:
// fold (if allowed), check or call, the menu's sizes, all-in. A node is
// identified by its path: the action indexes from the root.
//
// Where a node's strategy bytes are: entries are laid out street by street,
// and within a street in pre-order (depth first, actions in order), each
// decision node taking buckets[street] × n bytes. So a street root's
// same-street portion is contiguous, and a node's offset in it is the number
// of actions at the portion's nodes before it (`portionOffset`).
import { advanceStreet, applyAction, createTable, legalActions, startHand, type Action, type EngineState } from '../engine/game';
import { createDeck } from '../engine/cards';

export type Players = 2 | 6;

export const MENU_V1 = {
  name: 'v1',
  preflop: [[0.6, 1.0], [1.0], [1.0]],
  preflopCap: 3,
  /** Two players in the hand, after the flop. */
  headsUp: [[0.33, 0.75, 1.5], [1.0]],
  headsUpCap: 3,
  /** Three or more players in the hand, after the flop. */
  multiway: [[0.5], [1.0]],
  multiwayCap: 2,
};

export type ActKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

/** An abstract action. `frac` (an f32, as the engine stores it) is the
 *  bet's share of the pot after calling: (to − current bet) / (pot + to call). */
export interface Act {
  kind: ActKind;
  to: number;
  frac: number;
}

export const isAggressive = (a: Act) => a.kind === 'bet' || a.kind === 'raise' || a.kind === 'allin';

export const STREETS = ['preflop', 'flop', 'turn', 'river'] as const;
export const streetIndex = (s: EngineState['street']) => STREETS.indexOf(s);

/** A decision of the abstract hand. */
export interface Node {
  s: EngineState;
  /** Bets and raises so far on this street. */
  raises: number;
}

export interface Expanded {
  player: number;
  street: number;
  acts: Act[];
}

/** A fresh hand with `players` seats (6, or 2 for heads-up: seats 2–5 sit
 *  out) at `stack` chips; the button on seat 0. */
export function startState(players: Players, stack: number): EngineState {
  const t = createTable();
  t.players.forEach((p, i) => {
    p.stack = i < players ? stack : 0;
    p.isHuman = false;
  });
  return startHand(t, createDeck());
}

export const root = (players: Players, stack: number): Node => ({ s: startState(players, stack), raises: 0 });

/** Round half to even (Rust's `round_ties_even`). */
export function roundTiesEven(x: number): number {
  const r = Math.round(x); // half up
  return r - x === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

function sizes(street: number, raises: number, inHand: number): number[] {
  const lists = street === 0 ? MENU_V1.preflop : inHand >= 3 ? MENU_V1.multiway : MENU_V1.headsUp;
  return lists[Math.min(raises, lists.length - 1)];
}

function cap(street: number, inHand: number): number {
  return street === 0 ? MENU_V1.preflopCap : inHand >= 3 ? MENU_V1.multiwayCap : MENU_V1.headsUpCap;
}

/** The actions at a decision (`Builder::decision`). */
export function expand(node: Node): Expanded {
  const { s, raises } = node;
  const legal = legalActions(s);
  if (!legal) throw new Error('not a decision');
  const i = s.toAct;
  const street = streetIndex(s.street);
  const inHand = s.players.filter((p) => p.status === 'active' || p.status === 'allin').length;
  const othersCanAct = s.players.some((p, j) => j !== i && p.status === 'active');
  const canFold = legal.actions.includes('fold');
  const canRaise = legal.actions.includes('bet') || legal.actions.includes('raise');
  const opening = s.currentBet === 0;
  const acts: Act[] = [];
  if (canFold) acts.push({ kind: 'fold', to: 0, frac: NaN });
  acts.push({ kind: legal.canCheck ? 'check' : 'call', to: 0, frac: NaN });
  if (canRaise && othersCanAct) {
    const potTotal = s.pot + s.players.reduce((t, p) => t + p.bet, 0);
    const pac = potTotal + legal.toCall;
    const frac = (to: number) => Math.fround(Math.fround(to - s.currentBet) / Math.fround(pac));
    if (raises < cap(street, inHand)) {
      const seen: number[] = [];
      for (const f of sizes(street, raises, inHand)) {
        const to = Math.max(roundTiesEven(s.currentBet + f * pac), legal.minRaiseTo);
        if (to >= legal.maxRaiseTo || seen.includes(to)) continue;
        seen.push(to);
        acts.push({ kind: opening ? 'bet' : 'raise', to, frac: frac(to) });
      }
    }
    acts.push({ kind: 'allin', to: legal.maxRaiseTo, frac: frac(legal.maxRaiseTo) });
  }
  return { player: i, street, acts };
}

/** The rules' action for an abstract one. */
export function toRules(a: Act): Action {
  switch (a.kind) {
    case 'bet':
    case 'raise':
      return { type: a.kind, amount: a.to };
    default:
      return { type: a.kind };
  }
}

/** Whether the hand is over once the betting has closed (`StreetComplete`)
 *  at `s`: one player left, or the river's betting done. A run-out with no
 *  more decisions isn't over yet; `settle` would finish it. */
function handEnds(s: EngineState): boolean {
  const notFolded = s.players.filter((p) => p.status !== 'folded' && p.status !== 'out').length;
  return notFolded === 1 || s.street === 'river';
}

/** Move `s` (after an action) to the next decision, dealing streets as
 *  needed; null if the hand ends with no more decisions. */
export function nextDecision(s: EngineState, raises: number): Node | null {
  for (;;) {
    if (s.phase === 'betting') return { s, raises };
    if (s.phase !== 'street-complete') throw new Error(`unexpected phase ${s.phase}`);
    if (handEnds(s)) return null;
    s = advanceStreet(s); // deals the next street (the hand isn't over: no settling)
    raises = 0;
  }
}

/** The child after action `k` (null at a terminal). */
export function child(node: Node, ex: Expanded, k: number): Node | null {
  const a = ex.acts[k];
  const s2 = applyAction(node.s, toRules(a));
  return nextDecision(s2, isAggressive(a) ? node.raises + 1 : node.raises);
}

export interface Counts {
  /** Decision nodes per street. */
  nodes: number[];
  /** Actions summed over decision nodes, per street. */
  actions: number[];
}

/** Every decision of the subtree at `node`, in pre-order, with its path
 *  (relative to `node`). With `street`, only that street's portion. */
export function walkSubtree(node: Node, visit: (n: Node, ex: Expanded, path: number[]) => void, street?: number): void {
  const path: number[] = [];
  const go = (n: Node) => {
    const ex = expand(n);
    if (street !== undefined && ex.street !== street) return;
    visit(n, ex, path);
    for (let k = 0; k < ex.acts.length; k++) {
      const c = child(n, ex, k);
      if (!c) continue;
      path.push(k);
      go(c);
      path.pop();
    }
  };
  go(node);
}

/** Per-street node and action counts of a whole table's tree. */
export function countTree(players: Players, stack: number): Counts {
  const nodes = [0, 0, 0, 0];
  const actions = [0, 0, 0, 0];
  walkSubtree(root(players, stack), (_, ex) => {
    nodes[ex.street]++;
    actions[ex.street] += ex.acts.length;
  });
  return { nodes, actions };
}

/** Where each street's entries start (and the total), from the per-street
 *  action counts and buckets per street. */
export function streetStart(actions: number[], buckets: readonly number[]): number[] {
  const out = [0];
  for (let k = 0; k < 4; k++) out.push(out[k] + actions[k] * buckets[k]);
  return out;
}

/** Actions in the same-street portion of `node` (`node` itself included). */
export function portionActions(node: Node): number {
  let total = 0;
  const street = streetIndex(node.s.street);
  walkSubtree(node, (_, ex) => (total += ex.acts.length), street);
  return total;
}

/** The offset (in actions) of the node at `path` within the same-street
 *  portion of `from`, and that node. The path must stay on the street. */
export function portionOffset(from: Node, path: readonly number[]): { offset: number; node: Node } {
  let offset = 0;
  let node = from;
  for (const k of path) {
    const ex = expand(node);
    offset += ex.acts.length;
    for (let j = 0; j < k; j++) {
      const c = child(node, ex, j);
      if (c && c.s.street === node.s.street) offset += portionActions(c);
    }
    const c = child(node, ex, k);
    if (!c || c.s.street !== node.s.street) throw new Error('the path leaves the street');
    node = c;
  }
  return { offset, node };
}
