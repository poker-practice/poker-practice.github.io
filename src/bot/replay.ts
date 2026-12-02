// Rebuilding a hand from what the bot knows, as the 6-max engine does
// (cfr/sixmax_cfr/src/engine.rs: `View`, `deck_for`, `start`, `step`,
// `state_at_street`, `replay`): every seat's stack before the blinds, the
// button, the bot's own cards, the board and the actions so far, replayed
// through the app's rules with a deck that deals the bot its cards and the
// board its cards (the others get filler).
import {
  advanceStreet,
  applyAction,
  createTable,
  legalActions,
  SEATS,
  startHand,
  type EngineState,
  type HandAction,
  type Street,
} from '../engine/game';
import { DECK } from './cards';

export type HistKind = 'fold' | 'check' | 'call' | 'bet' | 'raise';

/** One betting action of the hand so far. */
export interface HistAction {
  seat: number;
  /** An all-in is the call, bet or raise it amounts to. */
  type: HistKind;
  /** The actor's street bet after the action (the raise-to for bet/raise). */
  to: number;
}

/** What the bot knows when it must act. */
export interface View {
  bot: number;
  button: number;
  /** Every seat's stack at the start of the hand, before the blinds (0 = sitting out). */
  stacks: number[];
  hole: [number, number];
  board: number[];
  actions: HistAction[];
  /** The hand's seed (FNV-1a of its id). */
  seed: bigint;
  /** The human's seat (live solving is only against the human). */
  human: number | null;
}

/** A deck (cards popped off the end) that deals `v` as the app did. */
function deckFor(v: View): number[] {
  const used = new Array<boolean>(52).fill(false);
  for (const c of [...v.hole, ...v.board]) {
    if (!(c >= 0 && c < 52) || used[c]) throw new Error(`bad or repeated card ${c}`);
    used[c] = true;
  }
  const spare = [...Array(52).keys()].filter((c) => !used[c]);
  let next = 0;
  const order: number[] = [];
  for (let seat = 0; seat < SEATS; seat++) {
    if (v.stacks[seat] <= 0) continue;
    if (seat === v.bot) order.push(...v.hole);
    else order.push(spare[next++], spare[next++]);
  }
  order.push(...v.board, ...spare.slice(next));
  return order.reverse();
}

/** A fresh hand dealt per the view: the button where the app had it. */
export function start(v: View): EngineState {
  if (!(v.bot >= 0 && v.bot < SEATS && v.button >= 0 && v.button < SEATS)) throw new Error('bad seat');
  if (v.stacks.length !== SEATS || v.stacks.some((s) => s < 0) || v.stacks[v.bot] <= 0 || v.stacks[v.button] <= 0) {
    throw new Error(`bad stacks ${JSON.stringify(v.stacks)}`);
  }
  const t = createTable();
  t.players.forEach((p, i) => {
    p.stack = v.stacks[i];
    p.isHuman = false;
  });
  t.button = (v.button + SEATS - 1) % SEATS; // startHand moves it on one live seat
  const s = startHand(t, deckFor(v).map((c) => DECK[c]));
  if (s.phase !== 'betting' || s.button !== v.button) throw new Error("couldn't deal the hand as the app did");
  return s;
}

/** Apply real action `a` (the hand's `i`-th), checking it replays as recorded. */
export function step(s: EngineState, a: HistAction, i: number): EngineState {
  while (s.phase === 'street-complete') s = advanceStreet(s);
  if (s.phase !== 'betting' || s.toAct < 0 || s.toAct !== a.seat) throw new Error(`action ${i}: seat ${a.seat} is not to act`);
  const s2 = applyAction(s, a.type === 'bet' || a.type === 'raise' ? { type: a.type, amount: a.to } : { type: a.type });
  const rec = s2.actions[s2.actions.length - 1];
  if (s2 === s || rec.type !== a.type || rec.to !== a.to) {
    throw new Error(`action ${i}: replayed as ${rec?.type} to ${rec?.to} (sent ${a.type} to ${a.to})`);
  }
  return s2;
}

const STREET_ORDER: Street[] = ['preflop', 'flop', 'turn', 'river'];

/** The state at the start of `street` (betting open), whose history is the
 *  hand's first `n` actions. */
export function stateAtStreet(v: View, n: number, street: Street): EngineState {
  let s = start(v);
  v.actions.slice(0, n).forEach((a, i) => (s = step(s, a, i)));
  while (s.phase === 'street-complete' && STREET_ORDER.indexOf(s.street) < STREET_ORDER.indexOf(street)) s = advanceStreet(s);
  if (s.street !== street || s.phase !== 'betting') throw new Error(`no betting at the start of the ${street}`);
  return s;
}

/** The real state at the bot's decision. */
export function replay(v: View): EngineState {
  let s = start(v);
  v.actions.forEach((a, i) => (s = step(s, a, i)));
  while (s.phase === 'street-complete' && s.community.length < v.board.length) s = advanceStreet(s);
  if (s.phase !== 'betting' || s.toAct < 0 || s.toAct !== v.bot) throw new Error("it is not the bot's turn");
  const board = s.community.map((c) => c.id).join(' ');
  if (board !== v.board.map((c) => DECK[c].id).join(' ')) throw new Error('board mismatch');
  return s;
}

/** Index of the street's first action in the hand history. */
export function streetStart(actions: readonly HandAction[], street: Street): number {
  const i = actions.findIndex((a) => a.street === street);
  return i < 0 ? actions.length : i;
}

/** The betting options at `s`, in the engine's terms (its `Legal`). */
export interface Legal {
  canFold: boolean;
  canCheck: boolean;
  canRaise: boolean;
  opening: boolean;
  toCall: number;
  minRaiseTo: number;
  maxRaiseTo: number;
}

export function legalOf(s: EngineState): Legal {
  const l = legalActions(s);
  if (!l) throw new Error('no legal actions');
  return {
    canFold: l.actions.includes('fold'),
    canCheck: l.canCheck,
    canRaise: l.actions.includes('bet') || l.actions.includes('raise'),
    opening: s.currentBet === 0,
    toCall: l.toCall,
    minRaiseTo: l.minRaiseTo,
    maxRaiseTo: l.maxRaiseTo,
  };
}

/** Players in the hand (active or all-in): exactly two, or null. */
export function twoLeft(s: EngineState): [number, number] | null {
  const live = s.players.flatMap((p, i) => (p.status === 'active' || p.status === 'allin' ? [i] : []));
  return live.length === 2 ? [live[0], live[1]] : null;
}
