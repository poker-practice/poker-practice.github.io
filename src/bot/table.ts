// A bot's decision from the trained tables, as the 6-max engine makes it
// (cfr/sixmax_cfr/src/engine.rs: `seat_map`, `depth_at`, `follow`, `walk`,
// `table_decide`, `fallback_action`):
// 1. the table size: heads-up with two players dealt in, else 6-max with the
//    missing early positions (UTG, then MP, then CO) folded first;
// 2. the stack depth nearest the effective stack in ratio (the bot's stack
//    at the start of the hand against the deepest other player still in);
// 3. the walk along the real history, real sizes translated to the tree's
//    with the hand's seeded randomness; a player who is all-in for real but
//    not in the tree checks or calls where the tree asks them to act;
// 4. the bot's card group and the strategy there, each abstract action
//    turned into a real one at the real pot (the same real action merged).
// Where the tree can't follow the hand, the equity heuristic plays.
import { advanceStreet, applyAction, type Action, type EngineState } from '../engine/game';
import { className, HAND_CARDS, HANDS, handIndex, preflopClass } from './cards';
import { equityVsRandom } from './equity';
import { legalOf, start, step, type Legal, type View } from './replay';
import { handSeed, SmallRng } from './rng';
import tables from './tables.json';
import { actionLabel, actLabel, positionName, sameAction, toReal, translate } from './translate';
import { child, expand, root, roundTiesEven, streetIndex, type Expanded, type Node, type Players } from './tree';

/** Buckets per street (card abstraction g200). */
export const BUCKETS = [169, 200, 200, 200] as const;
export const NO_GROUP = 255;

export interface Depth {
  /** "6p-s200" */
  key: string;
  players: Players;
  stack: number;
  entries: number;
}

const ALL: Depth[] = Object.entries(tables as Record<string, { players: Players; stack: number; entries: number }>).map(([key, t]) => ({
  key,
  players: t.players,
  stack: t.stack,
  entries: t.entries,
}));
/** Trained depths by table size, by stack. */
export const SIX = ALL.filter((d) => d.players === 6).sort((a, b) => a.stack - b.stack);
export const HU = ALL.filter((d) => d.players === 2).sort((a, b) => a.stack - b.stack);

/** Where the strategy and card groups come from (memory, the phone's
 *  files, or the network). */
export interface TableData {
  /** A decision node's strategy bytes for every card group (groups × n,
   *  group-major), the node given by its path from the table's root. */
  row(depth: Depth, path: readonly number[], node: Node, ex: Expanded): Promise<Uint8Array>;
  /** The card group of every hand on a board of 3, 4 or 5 cards (1,326,
   *  `handIndex` order; NO_GROUP where the hand touches the board). */
  groups(board: readonly number[]): Promise<Uint8Array>;
}

/** The probabilities of a row's group (bytes summing to 255). */
export function probsOf(row: Uint8Array, n: number, group: number): number[] {
  const w = row.subarray(group * n, group * n + n);
  const tot = w.reduce((t, x) => t + x, 0);
  return Array.from(w, (x) => (tot > 0 ? x / tot : 1 / n));
}

/** The card group of a hand on a street: its preflop class, or from the board's row. */
export async function groupOf(data: TableData, street: number, hole: readonly [number, number], board: readonly number[]): Promise<number> {
  if (street === 0) return preflopClass(hole[0], hole[1]);
  const g = (await data.groups(board.slice(0, [0, 3, 4, 5][street])))[handIndex(hole[0], hole[1])];
  if (g === NO_GROUP) throw new Error('hole cards on the board');
  return g;
}

/** Where real seats sit in the tree: the tree's seat for each real seat
 *  (null if not dealt in), the players dealt in, and the early positions
 *  that start folded. */
export function seatMap(s: EngineState): { map: (number | null)[]; players: number; missing: number } {
  const order: number[] = [];
  for (let k = 0; k < 6; k++) {
    const i = (s.button + k) % 6;
    if (s.players[i].status !== 'out') order.push(i);
  }
  const n = order.length;
  const map: (number | null)[] = new Array(6).fill(null);
  if (n === 2) {
    map[order[0]] = 0;
    map[order[1]] = 1;
    return { map, players: 2, missing: 0 };
  }
  const missing = 6 - n;
  order.forEach((i, k) => (map[i] = k < 3 ? k : k + missing));
  return { map, players: n, missing };
}

/** The trained depth nearest `eff` chips in ratio (the first of equals). */
function pick(list: Depth[], eff: number): Depth | null {
  const e = Math.max(eff, 1);
  let best: Depth | null = null;
  let bd = Infinity;
  for (const d of list) {
    const x = Math.abs(Math.log(d.stack / e));
    if (x < bd) {
      bd = x;
      best = d;
    }
  }
  return best;
}

/** The depth the engine uses for `seat` at `s` (the hand so far), and the
 *  effective stack. */
export function depthAt(v: View, s: EngineState, seat: number): { depth: Depth; eff: number } | null {
  const players = s.players.filter((p) => p.status !== 'out').length;
  let deepest = -Infinity;
  s.players.forEach((p, i) => {
    if (i !== seat && (p.status === 'active' || p.status === 'allin')) deepest = Math.max(deepest, v.stacks[i]);
  });
  if (deepest === -Infinity) deepest = v.stacks[seat];
  const eff = Math.min(v.stacks[seat], deepest);
  const depth = pick(players === 2 ? HU : SIX, eff);
  return depth && { depth, eff };
}

/** A node of the walk: the abstract state, its expansion and path. */
export interface At {
  node: Node;
  ex: Expanded;
  path: number[];
}

function backMap(map: (number | null)[]): number[] {
  const back = new Array(6).fill(-1);
  map.forEach((t, real) => {
    if (t !== null) back[t] = real;
  });
  return back;
}

/** While the tree asks a player who is all-in for real to act, take the
 *  tree's check or call for them. Returns the node (null at a terminal). */
function skipRealAllins(at: At | null, s: EngineState, back: number[], labels: string[], players: number): At | null {
  while (at) {
    const real = back[at.ex.player];
    if (real < 0 || s.players[real].status !== 'allin') return at;
    const k = Math.max(0, at.ex.acts.findIndex((a) => a.kind === 'check' || a.kind === 'call'));
    labels.push(`${positionName(players, at.ex.player)}: ${actLabel(at.ex.acts[k])} (all-in for real)`);
    at = stepAt(at, k);
  }
  return null;
}

function stepAt(at: At, k: number): At | null {
  const c = child(at.node, at.ex, k);
  return c && { node: c, ex: expand(c), path: [...at.path, k] };
}

/** One real action as the walk read it. */
export interface Visit {
  /** The action's index in the hand. */
  i: number;
  at: At;
  /** The abstract action it was translated to. */
  k: number;
  /** The real state just before it. */
  before: EngineState;
}

export class Diverged extends Error {}

/** Walk the depth's tree along the hand's first `upto` real actions.
 *  Returns where it got (null at a terminal), the real state, and each
 *  action as read; or throws Diverged where the tree can't follow. */
export function follow(v: View, depth: Depth, upto: number, labels: string[], visits?: Visit[]): { at: At | null; s: EngineState } {
  let s = start(v);
  const { map, missing } = seatMap(s);
  const back = backMap(map);
  const r = root(depth.players, depth.stack);
  let at: At | null = { node: r, ex: expand(r), path: [] };
  for (let k = 0; k < missing; k++) {
    const f = at!.ex.acts.findIndex((a) => a.kind === 'fold');
    if (f < 0) throw new Diverged('no fold for an empty seat');
    at = stepAt(at!, f);
  }
  for (let i = 0; i < upto; i++) {
    const a = v.actions[i];
    while (s.phase === 'street-complete') s = advanceStreet(s);
    at = skipRealAllins(at, s, back, labels, depth.players);
    if (!at) throw new Diverged('the abstract hand ended before the real one');
    if (at.ex.player !== map[a.seat] || at.ex.street !== streetIndex(s.street)) throw new Diverged('the abstract and real betting diverged');
    const before = s;
    s = step(s, a, i);
    const ha = s.actions[s.actions.length - 1];
    const k = translate(at.ex.acts, ha, SmallRng.seedFromU64(handSeed(v.seed, i)));
    labels.push(`${positionName(depth.players, at.ex.player)}: ${actLabel(at.ex.acts[k])}`);
    visits?.push({ i, at, k, before });
    at = stepAt(at, k);
  }
  return { at, s };
}

/** The tree's node at the bot's decision, or throws Diverged. */
export function walk(v: View, depth: Depth, labels: string[]): At {
  let { at, s } = follow(v, depth, v.actions.length, labels);
  while (s.phase === 'street-complete') s = advanceStreet(s);
  const { map } = seatMap(s);
  at = skipRealAllins(at, s, backMap(map), labels, depth.players);
  if (!at) throw new Diverged('the abstract hand already ended');
  if (at.ex.player !== map[v.bot] || at.ex.street !== streetIndex(s.street)) throw new Diverged('the abstract and real turns diverged');
  return at;
}

export interface Opt {
  /** The abstract action. */
  label: string;
  /** The real action it becomes. */
  action: string;
  prob: number;
}

export interface Debug {
  table: string;
  players: number;
  effectiveBb: number;
  strategyBb: number;
  street: string;
  bucket?: number;
  bucketLabel?: string;
  path: string[];
  options: Opt[];
  chosen: string;
  fallback?: string;
  depth?: string;
}

export interface Decision {
  action: Action;
  /** The probabilities the action was sampled from, over real actions. */
  dist: [Action, number][];
  debug: Debug;
}

/** The pot after the actor calls: everything in plus what they owe. */
export function potAfterCall(s: EngineState, seat: number): number {
  return s.pot + s.players.reduce((t, p) => t + p.bet, 0) + (s.currentBet - s.players[seat].bet);
}

/** The equity heuristic: call when the equity beats the pot odds by a
 *  margin, jam the strongest hands, bet good hands when checked to. */
export function fallbackAction(eq: number, opps: number, legal: Legal, s: EngineState): Action {
  const potTotal = s.pot + s.players.reduce((t, p) => t + p.bet, 0);
  const toCall = legal.toCall;
  const strong = 1 - 0.2 / Math.sqrt(Math.max(opps, 1));
  if (toCall > 0) {
    const odds = toCall / (potTotal + toCall);
    if (eq > strong && legal.canRaise) return { type: 'allin' };
    if (eq >= odds + 0.05) return { type: 'call' };
    return { type: 'fold' };
  }
  if (eq > strong - 0.05 && legal.canRaise) {
    return toReal({ kind: 'bet', to: 0, frac: 0.75 }, legal, s.currentBet, potAfterCall(s, s.toAct));
  }
  return { type: 'check' };
}

/** Sample from weighted options (`x` uniform in [0, 1)). */
export function sample<T>(dist: [T, number][], x: number): T {
  const total = dist.reduce((t, d) => t + d[1], 0);
  let r = x * total;
  for (const [a, w] of dist) {
    if (r < w) return a;
    r -= w;
  }
  return dist[dist.length - 1][0];
}

/** The table's decision at `s` (the replayed state of `v`). */
export async function tableDecide(v: View, s: EngineState, data: TableData, random: () => number = Math.random): Promise<Decision> {
  const legal = legalOf(s);
  const { players } = seatMap(s);
  const d = depthAt(v, s, v.bot);
  if (!d) throw new Error('no strategies for this table size');
  const { depth, eff } = d;
  const street = streetIndex(s.street);
  const debug: Debug = {
    table: players === 2 ? 'heads-up' : `6-max (${players} players)`,
    players,
    effectiveBb: eff / 2,
    strategyBb: depth.stack / 2,
    street: s.street,
    path: [],
    options: [],
    chosen: '',
    depth: depth.key,
  };
  let at: At;
  try {
    at = walk(v, depth, debug.path);
  } catch (e) {
    if (!(e instanceof Diverged)) throw e;
    debug.fallback = e.message;
    const opps = s.players.filter((p, i) => i !== v.bot && (p.status === 'active' || p.status === 'allin')).length;
    const board = v.board.slice(0, s.community.length);
    const eq = equityVsRandom(v.hole, board, Math.min(opps, 5), handSeed(v.seed, 1000 + s.actions.length));
    const action = fallbackAction(eq, opps, legal, s);
    debug.chosen = `${actionLabel(action)} (equity ${roundTiesEven(eq * 100)}% against ${opps} random hand${opps === 1 ? '' : 's'})`;
    return { action, dist: [[action, 1]], debug };
  }
  const n = at.ex.acts.length;
  const pac = potAfterCall(s, v.bot);
  const bucket = await groupOf(data, street, v.hole, v.board);
  const p = probsOf(await data.row(depth, at.path, at.node, at.ex), n, bucket);
  const dist: [Action, number][] = [];
  at.ex.acts.forEach((a, k) => {
    const real = toReal(a, legal, s.currentBet, pac);
    debug.options.push({ label: actLabel(a), action: actionLabel(real), prob: p[k] });
    const m = dist.find((x) => sameAction(x[0], real));
    if (m) m[1] += p[k];
    else dist.push([real, p[k]]);
  });
  const action = sample(dist, random());
  debug.bucket = bucket;
  debug.bucketLabel = street === 0 ? className(bucket) : `hand group ${bucket} of ${BUCKETS[street]}`;
  debug.chosen = actionLabel(action);
  return { action, dist, debug };
}

/** Each of `seats`' ranges after the hand's first `upto` actions as the
 *  table would have played them (`Engine::table_ranges`): per hand, the
 *  product (in f32) of the table's probabilities of the real actions that
 *  seat took, each in the depth the engine used for it then. An action's
 *  probability is that of every abstract action that becomes exactly that
 *  real action there, or, for an off-menu size, of the one it translates
 *  to. Where the real hand leaves a tree, the rest of its actions count as
 *  uninformative. Hands touching the board of an action's street get 0. */
export async function tableRanges(v: View, upto: number, seats: [number, number], data: TableData): Promise<[Float32Array, Float32Array]> {
  const r: [Float32Array, Float32Array] = [new Float32Array(HANDS).fill(1), new Float32Array(HANDS).fill(1)];
  // The depth each of the two seats' actions was decided with.
  const which: (string | null)[] = new Array(upto).fill(null);
  let s = start(v);
  for (let i = 0; i < upto; i++) {
    while (s.phase === 'street-complete') s = advanceStreet(s);
    const a = v.actions[i];
    if (seats.includes(a.seat)) which[i] = depthAt(v, s, a.seat)?.depth.key ?? null;
    s = step(s, a, i);
  }
  // In the engine's order: by table size (6-max first), then by stack.
  const order = [...SIX, ...HU];
  const groups = order.filter((d) => which.includes(d.key));
  for (const depth of groups) {
    const visits: Visit[] = [];
    try {
      follow(v, depth, upto, [], visits);
    } catch (e) {
      if (!(e instanceof Diverged)) throw e;
    }
    for (const { i, at, k, before: st } of visits) {
      if (which[i] !== depth.key) continue;
      const real = v.actions[i];
      const q = seats.indexOf(real.seat);
      const street = at.ex.street;
      const board = v.board.slice(0, [0, 3, 4, 5][street]);
      const legal = legalOf(st);
      const pac = potAfterCall(st, real.seat);
      // The abstract actions that make the real one.
      const take: number[] = [];
      at.ex.acts.forEach((a, j) => {
        const x = applyAction(st, toReal(a, legal, st.currentBet, pac));
        const rec = x.actions[x.actions.length - 1];
        if (rec.type === real.type && rec.to === real.to) take.push(j);
      });
      if (take.length === 0) take.push(k);
      const n = at.ex.acts.length;
      const row = await data.row(depth, at.path, at.node, at.ex);
      const groupsRow = street === 0 ? null : await data.groups(board);
      const w = r[q];
      for (let h = 0; h < HANDS; h++) {
        if (w[h] === 0) continue;
        const [c1, c2] = HAND_CARDS[h];
        if (board.includes(c1) || board.includes(c2)) {
          w[h] = 0;
          continue;
        }
        const g = groupsRow ? groupsRow[h] : preflopClass(c1, c2);
        const tot = sumRange(row, g * n, n);
        let p = 0;
        for (const j of take) p += tot > 0 ? row[g * n + j] / tot : 1 / n;
        w[h] = Math.fround(w[h] * Math.fround(p));
      }
    }
  }
  return r;
}

function sumRange(row: Uint8Array, o: number, n: number): number {
  let t = 0;
  for (let a = 0; a < n; a++) t += row[o + a];
  return t;
}
