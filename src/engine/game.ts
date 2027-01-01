// Pure No-Limit Texas Hold'em rules for a 6-max table. No React, no DOM.
//
// The whole game is a plain immutable-ish state object; every function here
// takes a state and returns a new one (we shallow-clone what we touch). The UI
// (via the useGameState hook + adapter) owns orchestration — whose turn it is,
// running out streets — and calls into these pure transitions:
//
//   createTable()           -> seated table, no hand dealt (phase 'waiting')
//   createGame()            -> table with the first hand already dealt
//   startHand(state)        -> deal the next hand
//   legalActions(state)     -> what the player to act may do
//   applyAction(state, act) -> apply one player's action
//   advanceStreet(state)    -> deal the next street / run out / go to showdown
//   endHand(state)          -> end the hand where it stands (the human folded)
//
// Chip model: blinds 1/2, everyone starts at 200 (100bb). The first player to
// have 1200, everyone's starting chips together, wins the match. What happens
// to a player who busts is the match's format (EngineState.rebuys):
//   freezeout — they're 'out' until a new game, so 1200 is every chip; and the
//               match is over the moment the human busts.
//   rebuys    — they rebuy for a full 200 before the next hand, human included,
//               so the chips in play grow by 200 each time.

import { createDeck, shuffle } from "./cards";
import type { Card } from "./cards";
import { evaluate7, compareScores, categoryName } from "./evaluator";
import type { Score } from "./evaluator";
import { equityShares } from "./equity";

export const SEATS = 6;
export const SMALL_BLIND = 1;
export const BIG_BLIND = 2;
export const STARTING_STACK = 200;
// The first player to have this many chips wins the match.
export const WINNING_STACK = SEATS * STARTING_STACK;

// Seat 0 is the human; the bots follow clockwise in A-to-E order.
export const BOT_NAMES = [
  "You",
  "Amy",
  "Brian",
  "Carol",
  "Dave",
  "Emily",
];

// --- types ------------------------------------------------------------------

// Player.status:
//   'active' — in the hand, has chips, can still act
//   'allin'  — in the hand, no chips left to act with
//   'folded' — out of this hand
//   'out'    — busted, until a new game (or a rebuy)
export type EngineStatus = "active" | "allin" | "folded" | "out";
export type Street = "preflop" | "flop" | "turn" | "river";
// phase drives the orchestration layer:
//   'waiting'         — table seated, no hand dealt yet (Deal button)
//   'betting'         — waiting on state.toAct to act
//   'street-complete' — betting closed; caller runs advanceStreet
//   'hand-over'       — hand decided (fold-out or showdown); await next hand
//   'match-over'      — someone won the match, or the human busted out of it
export type EnginePhase =
  | "waiting"
  | "betting"
  | "street-complete"
  | "hand-over"
  | "match-over";

export interface EnginePlayer {
  id: number;
  name: string;
  isHuman: boolean;
  stack: number;
  holeCards: Card[];
  status: EngineStatus;
  bet: number; // chips committed on the current street
  commit: number; // chips committed across the whole hand (for side pots)
  hasActed: boolean;
  // The street's bet level (currentBet) right after this player last acted.
  // Only meaningful while hasActed is true: a player who has acted may raise
  // again only once the bet has grown by a full raise since then (a short
  // all-in alone doesn't reopen the betting for them).
  actedAt: number;
  // The player's most recent action on the current street (drives the seat
  // label: CALL / CHECK / FOLD / BET / RAISE / ALL-IN). Cleared each street.
  lastAction: ActionType | null;
}

export type ActionType = "fold" | "check" | "call" | "bet" | "raise" | "allin";
export interface Action {
  type: ActionType;
  amount?: number;
}

// One betting action in the current hand, in order (blind posts excluded).
// Also decides who shows first at showdown (see showdownMucks).
export interface HandAction {
  seat: number;
  street: Street;
  // The concrete action taken ('allin' is normalized to call/bet/raise; see
  // the allin flag).
  type: "fold" | "check" | "call" | "bet" | "raise";
  allin: boolean; // the action put the player all-in
  to: number; // the player's street bet after the action
  added: number; // chips the action put in
  potBefore: number; // gathered pot + every street bet, before the action
  currentBetBefore: number; // street bet level to match, before the action
  stackBefore: number; // the actor's stack before the action
}

export interface LegalActions {
  actions: ActionType[];
  toCall: number;
  callTo: number;
  minRaiseTo: number;
  maxRaiseTo: number;
  canCheck: boolean;
}

export interface PotLayer {
  amount: number;
  eligible: number[];
}
export interface PotResult {
  amount: number;
  winners: number[];
  score: Score;
}
export interface WinnerRecord {
  seat: number;
  // What the player gained in the hand: chips won, less chips put in.
  amountWon: number;
  // Their hand ("Two Pair"), "opponents folded", or their part of the pots when
  // those were split by equity ("54% equity").
  handDescription: string;
}
export interface Results {
  // Each pot and who won it; none when they were split by equity (endHand).
  pots: PotResult[];
  // The players who came out of the hand ahead. Winning a pot isn't enough:
  // a player who wins a small side pot but loses the main pot is behind.
  winners: WinnerRecord[];
  // A showdown that left no one ahead: the tied hands got back just what
  // they put in.
  split: boolean;
  // The human's fold left no pot to win: every bet went back (endHand).
  betsReturned: boolean;
  // At showdown the still-in players' cards are turned face up; a hand won by
  // everyone else folding stays concealed, and so do those that could still
  // have been bet when the human folded (endHand).
  reveal: boolean;
  // Seats that mucked at showdown instead of showing (see showdownMucks).
  mucked: number[];
}

export interface EngineState {
  players: EnginePlayer[];
  // The match's format: a busted player rebuys for a full stack before the
  // next hand, or (a freezeout) is out. It counts when a hand is dealt and when
  // one ends, and can change in between (hooks/useGameState.ts sets it from the
  // player's settings).
  rebuys: boolean;
  button: number;
  sbSeat: number;
  bbSeat: number;
  handNumber: number;
  street: Street;
  community: Card[];
  deck: Card[];
  pot: number; // chips already gathered from earlier streets
  currentBet: number; // highest per-street bet to match
  minRaise: number; // smallest legal raise increment
  toAct: number;
  phase: EnginePhase;
  results: Results | null;
  log: string[];
  actions: HandAction[]; // this hand's betting actions, oldest first
}

// --- table / hand setup -----------------------------------------------------

function createPlayers(): EnginePlayer[] {
  return BOT_NAMES.map((name, i) => ({
    id: i,
    name,
    isHuman: i === 0,
    stack: STARTING_STACK,
    holeCards: [],
    status: "active",
    bet: 0,
    commit: 0,
    hasActed: false,
    actedAt: 0,
    lastAction: null,
  }));
}

// A seated table with no hand dealt — the Deal button starts hand 1.
export function createTable(): EngineState {
  return {
    players: createPlayers(),
    rebuys: false,
    button: -1, // startHand advances it, so the first hand's button is seat 0
    sbSeat: -1,
    bbSeat: -1,
    handNumber: 0,
    street: "preflop",
    community: [],
    deck: [],
    pot: 0,
    currentBet: 0,
    minRaise: BIG_BLIND,
    toAct: -1,
    phase: "waiting",
    results: null,
    log: [],
    actions: [],
  };
}

// A table with the first hand already dealt (used by tests/headless play).
export function createGame(): EngineState {
  return startHand(createTable());
}

// --- seat-order helpers -----------------------------------------------------

function contenders(players: EnginePlayer[]): EnginePlayer[] {
  return players.filter((p) => p.stack > 0);
}

// Next seat index (clockwise) after `from` whose player passes `pred`.
// Returns -1 if none.
function nextSeat(
  players: EnginePlayer[],
  from: number,
  pred: (p: EnginePlayer) => boolean,
): number {
  for (let step = 1; step <= SEATS; step++) {
    const i = (from + step) % SEATS;
    if (pred(players[i])) return i;
  }
  return -1;
}

// Every busted player rebuys: back in with a full stack.
export function rebuyBusted(state: EngineState): EngineState {
  return {
    ...state,
    players: state.players.map((p) =>
      p.stack === 0 ? { ...p, stack: STARTING_STACK, status: "active" } : p,
    ),
  };
}

// `deck` (optional, for the bot engine's replays): the cards to deal, popped
// off the end; a fresh shuffled deck when left out.
export function startHand(prev: EngineState, deck?: Card[]): EngineState {
  const seated = prev.rebuys ? rebuyBusted(prev) : prev;
  const players: EnginePlayer[] = seated.players.map((p) => ({
    ...p,
    holeCards: [],
    bet: 0,
    commit: 0,
    hasActed: false,
    actedAt: 0,
    lastAction: null,
    // Anyone with chips is dealt in; the busted are out.
    status: p.stack > 0 ? "active" : "out",
  }));

  // No hand to deal: the match ends here, with the last hand still on the
  // table. (The human busted with rebuys on, and they were turned off since.)
  const live = contenders(players);
  if (live.length < 2 || humanBusted(players)) {
    return { ...prev, phase: "match-over" };
  }

  const button = nextSeat(players, prev.button, (p) => p.stack > 0);
  const headsUp = live.length === 2; // heads-up: button posts the small blind

  const sbSeat = headsUp
    ? button
    : nextSeat(players, button, (p) => p.stack > 0);
  const bbSeat = nextSeat(players, sbSeat, (p) => p.stack > 0);

  postBlind(players[sbSeat], SMALL_BLIND);
  postBlind(players[bbSeat], BIG_BLIND);

  // Deal two hole cards to every contender. Deal order is cosmetic in a
  // shuffled deck, so we simply go seat by seat.
  const cards = deck ? deck.slice() : shuffle(createDeck());
  for (const p of players) {
    if (p.status !== "out") {
      p.holeCards = [cards.pop()!, cards.pop()!];
    }
  }

  const firstToAct = nextSeat(players, bbSeat, (p) => p.status === "active");

  const log = [`--- Hand #${prev.handNumber + 1} ---`];
  log.push(`${players[sbSeat].name} posts SB ${SMALL_BLIND}`);
  log.push(`${players[bbSeat].name} posts BB ${BIG_BLIND}`);

  return {
    ...prev,
    players,
    button,
    sbSeat,
    bbSeat,
    handNumber: prev.handNumber + 1,
    street: "preflop",
    community: [],
    deck: cards,
    pot: 0,
    currentBet: BIG_BLIND,
    minRaise: BIG_BLIND,
    toAct: firstToAct,
    phase: "betting",
    results: null,
    log,
    actions: [],
  };
}

// Post a blind, capping at the player's stack (short stacks post all-in).
function postBlind(player: EnginePlayer, amount: number): void {
  const posted = Math.min(amount, player.stack);
  player.stack -= posted;
  player.bet = posted;
  player.commit = posted;
  if (player.stack === 0) player.status = "allin";
}

// --- legal actions ----------------------------------------------------------

// Describes what the player to act may legally do. Bet/raise amounts are
// expressed as a *raise-to* total (the player's `bet` after the action), which
// keeps the caller's arithmetic simple.
export function legalActions(state: EngineState): LegalActions | null {
  const p = state.players[state.toAct];
  if (!p || p.status !== "active") return null;

  const toCall = state.currentBet - p.bet;
  const maxTo = p.bet + p.stack; // shove: commit the whole stack

  const actions: ActionType[] = [];

  // Fold is offered only when there's something to call, matching how a real
  // table plays (folding when checking is free is pointless).
  if (toCall > 0) actions.push("fold");

  if (toCall <= 0) actions.push("check");
  else actions.push("call");

  // Opening bet vs. raising an existing bet.
  const opening = state.currentBet === 0;
  // Smallest legal raise-to; capped by an all-in that can't reach it.
  const minTo = Math.min(
    opening ? BIG_BLIND : state.currentBet + state.minRaise,
    maxTo,
  );
  // A raise/bet is only possible if the player can put more in than a call
  // and the betting is still open to them.
  if (maxTo > state.currentBet && hasRaiseRights(state, p)) {
    actions.push(opening ? "bet" : "raise");
  }

  return {
    actions,
    toCall: Math.min(toCall, p.stack),
    callTo: Math.min(state.currentBet, maxTo),
    minRaiseTo: minTo,
    maxRaiseTo: maxTo,
    canCheck: toCall <= 0,
  };
}

// Whether `p` may still bet/raise on this street. Someone who hasn't acted yet
// always may. Someone who has acted may raise again only once the bet has
// grown by at least a full raise since they acted: an all-in short of a full
// raise doesn't reopen the betting for them, though several short all-ins
// that add up to a full raise do. (A full raise also resets everyone else's
// hasActed, so they're covered by the first case.)
function hasRaiseRights(state: EngineState, p: EnginePlayer): boolean {
  return !p.hasActed || state.currentBet - p.actedAt >= state.minRaise;
}

// --- applying an action -----------------------------------------------------

// For bet/raise, `action.amount` is the raise-to total. 'allin' is shorthand
// for a bet/raise/call to the player's maximum.
export function applyAction(state: EngineState, action: Action): EngineState {
  const players = state.players.map((p) => ({ ...p }));
  const i = state.toAct;
  const p = players[i];
  const legal = legalActions(state);
  if (!legal) return state;

  let currentBet = state.currentBet;
  let minRaise = state.minRaise;
  const log = state.log.slice();

  const maxTo = p.bet + p.stack;
  const commit = (to: number): void => {
    const delta = to - p.bet;
    p.stack -= delta;
    p.commit += delta;
    p.bet = to;
    if (p.stack === 0) p.status = "allin";
  };

  const stackBefore = p.stack;
  const betBefore = p.bet;
  const potBefore = state.pot + state.players.reduce((s, q) => s + q.bet, 0);

  let type: ActionType = action.type;
  let amount = action.amount;
  // Normalize an 'allin' into the concrete action it represents.
  if (type === "allin") {
    amount = maxTo;
    if (maxTo <= currentBet) type = currentBet - p.bet > 0 ? "call" : "check";
    else type = currentBet === 0 ? "bet" : "raise";
  }
  // A bet/raise (or all-in for more) when the betting isn't open to this
  // player is just a call.
  const canRaise =
    legal.actions.includes("bet") || legal.actions.includes("raise");
  if ((type === "bet" || type === "raise") && !canRaise) {
    type = currentBet - p.bet > 0 ? "call" : "check";
  }

  switch (type) {
    case "fold":
      p.status = "folded";
      p.hasActed = true;
      log.push(`${p.name} folds`);
      break;

    case "check":
      p.hasActed = true;
      log.push(`${p.name} checks`);
      break;

    case "call": {
      const to = Math.min(currentBet, maxTo);
      const put = to - p.bet;
      commit(to);
      p.hasActed = true;
      log.push(`${p.name} calls ${put}${p.status === "allin" ? " (all in)" : ""}`);
      break;
    }

    case "bet":
    case "raise": {
      let to = amount ?? legal.minRaiseTo;
      // Clamp to the legal band. An all-in that can't reach a full raise is
      // still allowed (it just may not reopen the betting — see below).
      to = Math.max(Math.min(to, maxTo), Math.min(legal.minRaiseTo, maxTo));
      const raiseSize = to - currentBet;
      commit(to);
      p.hasActed = true;
      // A raise of at least a full min-raise reopens the action: everyone who
      // already acted must respond again. A short all-in does not.
      if (raiseSize >= minRaise) {
        minRaise = raiseSize;
        for (const other of players) {
          if (other.id !== p.id && other.status === "active")
            other.hasActed = false;
        }
      }
      currentBet = Math.max(currentBet, to);
      const verb = type === "bet" ? `bets ${to}` : `raises to ${to}`;
      log.push(`${p.name} ${verb}${p.status === "allin" ? " (all in)" : ""}`);
      break;
    }

    default:
      return state;
  }

  p.lastAction = p.status === "allin" ? "allin" : type;
  p.actedAt = currentBet;

  const actions = state.actions.slice();
  actions.push({
    seat: i,
    street: state.street,
    type,
    allin: p.status === "allin",
    to: p.bet,
    added: p.bet - betBefore,
    potBefore,
    currentBetBefore: state.currentBet,
    stackBefore,
  });

  const next: EngineState = {
    ...state,
    players,
    currentBet,
    minRaise,
    log,
    actions,
  };

  // Is the betting round finished?
  if (bettingClosed(next)) {
    return { ...next, phase: "street-complete" };
  }
  next.toAct = nextActor(next, i);
  next.phase = "betting";
  return next;
}

// The betting round closes when no 'active' player still owes an action — i.e.
// everyone active has acted and matched the current bet. Also closes the
// instant only one non-folded player remains.
function bettingClosed(state: EngineState): boolean {
  const inHand = state.players.filter(
    (p) => p.status === "active" || p.status === "allin",
  );
  if (inHand.length <= 1) return true;

  for (const p of state.players) {
    if (p.status !== "active") continue;
    if (!p.hasActed || p.bet < state.currentBet) return false;
  }
  return true;
}

// Next seat after `from` that still owes an action.
function nextActor(state: EngineState, from: number): number {
  return nextSeat(
    state.players,
    from,
    (p) => p.status === "active" && (!p.hasActed || p.bet < state.currentBet),
  );
}

// --- moving between streets -------------------------------------------------

const NEXT_STREET: Record<Street, Street | undefined> = {
  preflop: "flop",
  flop: "turn",
  turn: "river",
  river: undefined,
};
const DEAL_COUNT: Record<Street, number> = {
  preflop: 0,
  flop: 3,
  turn: 1,
  river: 1,
};

// When the betting ends, the part of the street's biggest bet that no one
// matched goes back to the player who made it, before the bets are gathered,
// as a dealer hands back an uncalled bet. Everyone else folded or is all-in
// for less, so no one can call it any more. A player who was all-in for that
// bet has chips again.
function returnUnmatched(players: EnginePlayer[], log: string[]): void {
  const bets = players.map((p) => p.bet).sort((a, b) => b - a);
  const extra = bets[0] - bets[1];
  if (extra <= 0) return;
  const p = players.find((q) => q.bet === bets[0])!;
  p.bet -= extra;
  p.commit -= extra;
  p.stack += extra;
  if (p.status === "allin") p.status = "active";
  log.push(`${p.name} gets back ${extra} (not called)`);
}

// The street's betting is over: what no one matched goes back, and the bets
// are swept into the central pot.
function gatherBets(state: EngineState): EngineState {
  const players = state.players.map((p) => ({ ...p }));
  const log = state.log.slice();
  returnUnmatched(players, log);
  let pot = state.pot;
  for (const p of players) {
    pot += p.bet;
    p.bet = 0;
    p.hasActed = false;
  }
  return { ...state, players, pot, log };
}

function stillIn(players: EnginePlayer[]): EnginePlayer[] {
  return players.filter((p) => p.status !== "folded" && p.status !== "out");
}

// Called once the current street's betting is complete (phase
// 'street-complete'). Gathers bets into the pot, then either ends the hand or
// deals the next street. When two-plus players are all-in with nothing left to
// decide, it deals ONE street at a time and stays in 'street-complete' so the
// run-out can be revealed street by street.
export function advanceStreet(state: EngineState): EngineState {
  const gathered = gatherBets(state);
  const { players, pot, log } = gathered;

  // Everyone folded to one player: they win without a showdown.
  if (stillIn(players).length === 1) return settle(gathered, buildPots(players), false);

  // River already dealt and its betting done -> showdown.
  if (state.street === "river") return settle(gathered, buildPots(players), true);

  // Deal the next street.
  const deck = state.deck.slice();
  const street = NEXT_STREET[state.street]!;
  // New street, fresh seat labels (a fold stays visible via the folded status).
  for (const p of players) p.lastAction = null;
  const dealt: Card[] = [];
  for (let k = 0; k < DEAL_COUNT[street]; k++) dealt.push(deck.pop()!);
  const community = [...state.community, ...dealt];

  log.push(
    `${street[0].toUpperCase() + street.slice(1)}: ${dealt
      .map((c) => c.id)
      .join(" ")}`,
  );

  const canAct = players.filter((p) => p.status === "active");
  const base: EngineState = {
    ...state,
    players,
    pot,
    deck,
    community,
    street,
    currentBet: 0,
    minRaise: BIG_BLIND,
    log,
  };

  // Fewer than two players can still act -> no betting; keep running out.
  if (canAct.length < 2) {
    return { ...base, toAct: -1, phase: "street-complete" };
  }

  return {
    ...base,
    toAct: nextSeat(players, state.button, (p) => p.status === "active"),
    phase: "betting",
  };
}

// What a player takes back when the human's fold ends the hand: if they're still
// in, all they bet on this street.
function takesBack(p: EnginePlayer): number {
  return p.status === "folded" ? 0 : p.bet;
}

// The table once the human's fold has ended the hand with others still in, but
// for who wins the pot. The others have back what they bet on this street,
// called or not (before the flop, the blinds too). The pot is the rest: the
// chips from the earlier streets, and all that folded players put in.
export function returnBets(state: EngineState): EngineState {
  const players = state.players.map((p) => ({
    ...p,
    stack: p.stack + takesBack(p),
    commit: p.commit - takesBack(p),
    bet: 0,
  }));
  const pot = players.reduce((sum, p) => sum + p.commit, 0);
  const log = state.log.slice();
  for (const p of state.players) if (takesBack(p) > 0) log.push(`${p.name} gets back ${takesBack(p)}`);
  return { ...state, players, pot, toAct: -1, log };
}

// End the hand where it stands, once the human has folded: no one bets any more
// and no more cards come. If one player is left, they take the pot as ever.
// Otherwise this street's bets go back (returnBets), and the pots that are left
// are split by equity, or go to showdown if the river's betting was done.
export function endHand(state: EngineState): EngineState {
  if (stillIn(state.players).length === 1) return advanceStreet(state);

  const left = returnBets(state);
  const pots = buildPots(state.players, (p) => p.commit - takesBack(p));
  const closed = state.phase === "street-complete";
  if (closed && state.street === "river") return settle(left, pots, true);
  // With no betting left to come (at most one of them isn't all-in), the hands
  // are face up, as for any all-in.
  const canAct = left.players.filter((p) => p.status === "active");
  return splitByEquity(left, pots, closed && canAct.length < 2);
}

// --- showdown / settling the pot -------------------------------------------

// Build main + side pots from each player's total commitment. Returns
// [{ amount, eligible: [ids] }], smallest layer first. When some chips go back
// (endHand), `kept` is how many of a player's stay in, the first they put in;
// the player can still win all that they had matched.
export function buildPots(
  players: EnginePlayer[],
  kept: (p: EnginePlayer) => number = (p) => p.commit,
): PotLayer[] {
  const contrib = players
    .filter((p) => p.commit > 0)
    .map((p) => ({ id: p.id, amt: p.commit, kept: kept(p), folded: p.status === "folded" }));

  const pots: (PotLayer & { key: string })[] = [];
  while (true) {
    const positive = contrib.filter((c) => c.amt > 0);
    if (positive.length === 0) break;
    const layer = Math.min(...positive.map((c) => c.amt));
    let amount = 0;
    for (const c of positive) {
      const chips = Math.min(layer, c.kept);
      amount += chips;
      c.kept -= chips;
      c.amt -= layer;
    }
    if (amount === 0) continue;
    const eligible = positive.filter((c) => !c.folded).map((c) => c.id);
    // Merge into the previous pot if the eligible set is identical.
    const key = eligible.join(",");
    const last = pots[pots.length - 1];
    if (last && last.key === key) last.amount += amount;
    else pots.push({ amount, eligible, key });
  }
  return pots.map(({ amount, eligible }) => ({ amount, eligible }));
}

// Who mucks at showdown. All-in hands are always tabled. The others show in
// turn, clockwise from the river's last bettor or raiser (or, if the river was
// checked through, the first of them left of the button); each shows only a
// hand that wins or ties the best of theirs shown so far, and a beaten hand is
// mucked. (Everyone not all-in matched the same bets, so they contest the
// same pots: a hand beaten by one of theirs can't win anything.)
function showdownMucks(
  state: EngineState,
  players: EnginePlayer[],
  scores: Map<number, Score>,
): number[] {
  const canMuck = (p: EnginePlayer) => scores.has(p.id) && p.status !== "allin";
  let first = nextSeat(players, state.button, canMuck);
  if (first === -1) return [];
  for (let i = state.actions.length - 1; i >= 0; i--) {
    const a = state.actions[i];
    if (a.street === "river" && (a.type === "bet" || a.type === "raise")) {
      first = a.seat;
      break;
    }
  }
  const mucked: number[] = [];
  let best: Score | null = null;
  for (let step = 0; step < SEATS; step++) {
    const id = (first + step) % SEATS;
    if (!canMuck(players[id])) continue;
    const s = scores.get(id)!;
    if (best && compareScores(s, best) < 0) {
      mucked.push(id);
    } else {
      best = s;
    }
  }
  return mucked;
}

// A seat's place clockwise from the button: 0 for the first to its left.
function leftOfButton(state: EngineState, seat: number): number {
  return (seat - state.button - 1 + SEATS) % SEATS;
}

// Decide the hand: each pot goes to the best hand that can win it.
function settle(state: EngineState, pots: PotLayer[], reveal: boolean): EngineState {
  const { players } = state;

  // Best hand score per still-in player.
  const scores = new Map<number, Score>();
  for (const p of players) {
    if (p.status === "folded" || p.status === "out") continue;
    scores.set(p.id, evaluate7([...p.holeCards, ...state.community]));
  }

  const potResults: PotResult[] = [];
  const awarded = new Map<number, number>(); // seat -> chips won
  for (const pot of pots) {
    const eligible = pot.eligible.filter((id) => scores.has(id));
    if (eligible.length === 0) continue;
    let best: Score | null = null;
    let winners: number[] = [];
    for (const id of eligible) {
      const s = scores.get(id)!;
      const cmp = best ? compareScores(s, best) : 1;
      if (cmp > 0) {
        best = s;
        winners = [id];
      } else if (cmp === 0) {
        winners.push(id);
      }
    }
    // Split, awarding odd chips to the earliest seats left of the button.
    winners.sort((a, b) => leftOfButton(state, a) - leftOfButton(state, b));
    const share = Math.floor(pot.amount / winners.length);
    let remainder = pot.amount - share * winners.length;
    for (const id of winners) {
      let amt = share;
      if (remainder > 0) {
        amt += 1;
        remainder -= 1;
      }
      awarded.set(id, (awarded.get(id) ?? 0) + amt);
    }
    potResults.push({ amount: pot.amount, winners, score: best! });
  }

  return payOut(
    state,
    awarded,
    (seat) => (reveal ? categoryName(scores.get(seat)!) : "opponents folded"),
    {
      pots: potResults,
      reveal,
      mucked: reveal ? showdownMucks(state, players, scores) : [],
    },
  );
}

// Split the pots by equity: each player gets what their hand wins of them on
// average, over every way the board can still come (equity.ts). In whole chips:
// each share is rounded down, and the chips left over go one each to the
// largest fractions (level, to the earliest seats left of the button). With no
// pots, no one wins anything.
function splitByEquity(state: EngineState, pots: PotLayer[], reveal: boolean): EngineState {
  const shown = { pots: [], reveal, mucked: [] };
  if (pots.length === 0) return payOut(state, new Map(), () => "", shown);

  const shares = equityShares(
    pots,
    state.players.map((p) => p.holeCards),
    state.community,
  );
  const total = pots.reduce((sum, pot) => sum + pot.amount, 0);
  const percent = (seat: number) => Math.round((100 * shares[seat]) / total);

  // Everyone with chips in the pots, the biggest share first.
  const seats = [...pots[0].eligible].sort(
    (a, b) => shares[b] - shares[a] || leftOfButton(state, a) - leftOfButton(state, b),
  );
  const awarded = new Map(seats.map((seat) => [seat, Math.floor(shares[seat])]));
  const left = seats.reduce((chips, seat) => chips - awarded.get(seat)!, total);
  const fraction = (seat: number) => shares[seat] - Math.floor(shares[seat]);
  const byFraction = [...seats].sort(
    (a, b) => fraction(b) - fraction(a) || leftOfButton(state, a) - leftOfButton(state, b),
  );
  for (const seat of byFraction.slice(0, left)) awarded.set(seat, awarded.get(seat)! + 1);

  const log = state.log.slice();
  log.push(`Split by equity: ${seats.map((i) => `${state.players[i].name} ${percent(i)}%`).join(", ")}`);
  return payOut({ ...state, log }, awarded, (seat) => `${percent(seat)}% equity`, shown);
}

// Pay each player what they were awarded of the pots, and close the hand.
// `describe` says how a winner won.
function payOut(
  state: EngineState,
  awarded: Map<number, number>,
  describe: (seat: number) => string,
  shown: Pick<Results, "pots" | "reveal" | "mucked">,
): EngineState {
  const players = state.players.map((p) => ({
    ...p,
    stack: p.stack + (awarded.get(p.id) ?? 0),
  }));

  // The winners are the players who came out ahead, with what they gained:
  // chips won less chips put in.
  const winners: WinnerRecord[] = [];
  for (const [seat, won] of awarded) {
    const gained = won - players[seat].commit;
    if (gained <= 0) continue;
    winners.push({ seat, amountWon: gained, handDescription: describe(seat) });
  }
  const betsReturned = awarded.size === 0; // there was no pot
  const split = winners.length === 0 && !betsReturned;

  const log = state.log.slice();
  for (const w of winners) {
    log.push(`${players[w.seat].name} wins ${w.amountWon}`);
  }
  if (split) log.push("Split pot");
  if (betsReturned) log.push("No pot to win");

  // Players who busted out are re-seated (as 'out', or with a rebuy) by the
  // next startHand; here we only need to know whether the match is decided.
  const after: EngineState = { ...state, players };
  return {
    ...after,
    pot: 0,
    toAct: -1,
    phase: matchDecided(after) ? "match-over" : "hand-over",
    results: { ...shown, winners, split, betsReturned },
    log,
  };
}

function humanBusted(players: EnginePlayer[]): boolean {
  return players.some((p) => p.isHuman && p.stack === 0);
}

// Who has won the match, between hands: the first player to WINNING_STACK, or
// null while no one has. Two can get there in the same hand once players have
// rebought: the one with more wins, and if they're level they play on.
export function matchWinner(state: EngineState): EnginePlayer | null {
  const [first, second] = [...state.players].sort((a, b) => b.stack - a.stack);
  return first.stack >= WINNING_STACK && first.stack > second.stack ? first : null;
}

// Whether the match is over, between hands: someone has won it or, in a
// freezeout, the human has busted.
export function matchDecided(state: EngineState): boolean {
  return matchWinner(state) !== null || (!state.rebuys && humanBusted(state.players));
}
