// The app's side of the bots (a module-level singleton, so React's
// StrictMode can't make two workers): sends a bot's view of the hand to the
// bot worker and gets its move back.
//
//   await bestMove(state)   // -> an Action for state.toAct (or a BotError)
//   isLiveSolve(state)      // the move is solved live (the bar shows at once)
//   warm(state)             // a street was dealt: fetch what the bots need
//   newMatch()              // New Game: later hands get new ids
//   await turnTimes()       // how long a live turn decision takes here
//   shutdown()              // this tab stops playing: stop the worker
import type { Action, EngineState } from '../engine/game';
import { MANIFEST } from './data-version';
import { liveSeats } from './live';
import { DATA_URL } from './network';
import type { ErrorKind, OfflineEvent, OfflineStatus, Reply, Request, WireView } from './protocol';
import { replay } from './replay';
import { parseCard } from './cards';
import { fnv1a64 } from './rng';
import type { TurnTimes } from './turn-time';
import { botSettings } from '../settings/store';

export class BotError extends Error {
  readonly kind: ErrorKind;
  constructor(kind: ErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

const dataUrl: string = import.meta.env.VITE_DATA_URL ?? DATA_URL;
// A trial export (tools/export/export.ts with table keys) when testing.
const manifest: string = import.meta.env.VITE_MANIFEST ?? MANIFEST;

// Hand ids: one random id per page load, a game count (New Game starts the
// hand count over) and the hand number. A hand's id seeds its bet-size
// translation, as on the box.
const matchId = Math.random().toString(36).slice(2, 10);
let game = 1;
const handId = (s: EngineState) => `${matchId}-${game}-${s.handNumber}`;

export function newMatch(): void {
  game++;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: unknown) => void }>();

type Body = Request extends infer R ? (R extends Request ? Omit<R, 'id'> : never) : never;

function call(req: Body): Promise<Reply> {
  if (!worker) {
    const w = new Worker(new URL('./bot.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<Reply | OfflineEvent>) => {
      const m = ev.data;
      if ('event' in m) {
        for (const l of offlineListeners) l(m.status);
        return;
      }
      const p = pending.get(m.id);
      pending.delete(m.id);
      p?.resolve(m);
    };
    // The worker crashed (or failed to load): fail what's waiting and
    // start a new one next time.
    w.onerror = (ev) => {
      ev.preventDefault();
      worker = null;
      w.terminate();
      for (const p of pending.values()) p.reject(new BotError('bug', `The bots stopped (${ev.message || 'worker error'}).`));
      pending.clear();
    };
    worker = w;
    w.postMessage({ id: nextId++, kind: 'init', dataUrl, manifest } satisfies Request);
  }
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker!.postMessage({ ...req, id } as Request);
  });
}

function humanSeat(s: EngineState): number | null {
  const i = s.players.findIndex((p) => p.isHuman);
  return i >= 0 ? i : null;
}

function wireView(s: EngineState): WireView {
  const bot = s.toAct;
  const [a, b] = s.players[bot].holeCards;
  return {
    handId: handId(s),
    bot,
    button: s.button,
    // Stacks at the start of the hand, before the blinds (0 = sitting out).
    stacks: s.players.map((p) => p.stack + p.commit),
    hole: [a.id, b.id],
    board: s.community.map((c) => c.id),
    actions: s.actions.map((x) => ({ seat: x.seat, type: x.type, to: x.to })),
    human: humanSeat(s),
  };
}

/** The bot to act's decision is solved live (just it and the human, on the
 *  river, or on the turn if the player has turned that on). */
export function isLiveSolve(s: EngineState): boolean {
  const { liveTurn } = botSettings();
  if (s.phase !== 'betting' || (s.street !== 'river' && s.street !== 'turn')) return false;
  const w = wireView(s);
  const v = { ...w, hole: [parseCard(w.hole[0]), parseCard(w.hole[1])] as [number, number], board: w.board.map(parseCard), seed: fnv1a64(w.handId) };
  try {
    return liveSeats(v, replay(v), liveTurn) !== null;
  } catch {
    return false;
  }
}

// --- moves ---------------------------------------------------------------------

export async function bestMove(s: EngineState): Promise<Action> {
  const r = await call({ kind: 'decide', view: wireView(s), settings: botSettings() });
  if (!r.ok) throw new BotError(r.error.kind, r.error.message);
  if (r.liveError) console.warn(`not solved live, played from the table: ${r.liveError}`);
  return r.action!;
}

/** A street was dealt (or a hand began): fetch what the bots will need. */
export function warm(s: EngineState): void {
  const human = humanSeat(s);
  const live = s.street === 'river' || (s.street === 'turn' && botSettings().liveTurn);
  const solver = live && human !== null && s.players[human].status === 'active';
  call({ kind: 'warm', board: s.community.map((c) => c.id), solver }).catch(() => {});
}

let times: Promise<TurnTimes> | null = null;

/** How long a turn decision takes to solve live on this device (timed the
 *  first time it's asked for, which takes a second or so). */
export function turnTimes(): Promise<TurnTimes> {
  if (!times) {
    times = call({ kind: 'timeTurn' }).then((r) => {
      if (!r.ok) throw new BotError(r.error.kind, r.error.message);
      return r.turnTimes!;
    });
    // A failure is tried again next time.
    times.catch(() => (times = null));
  }
  return times;
}

// --- offline -----------------------------------------------------------------

const offlineListeners = new Set<(s: OfflineStatus) => void>();

/** Hear the offline download's progress; returns the way to stop. */
export function onOffline(listener: (s: OfflineStatus) => void): () => void {
  offlineListeners.add(listener);
  return () => offlineListeners.delete(listener);
}

/** Where the offline download stands (and resume a started one). */
export async function offlineStatus(): Promise<OfflineStatus> {
  const r = await call({ kind: 'offlineStatus' });
  if (!r.ok) throw new BotError(r.error.kind, r.error.message);
  return r.offline!;
}

/** Start (or resume) the offline download. */
export async function startDownload(): Promise<OfflineStatus> {
  const r = await call({ kind: 'startDownload' });
  if (!r.ok) throw new BotError(r.error.kind, r.error.message);
  return r.offline!;
}

/** Turn offline mode off: stop the download and delete the saved data. */
export async function stopOffline(): Promise<OfflineStatus> {
  const r = await call({ kind: 'stopOffline' });
  if (!r.ok) throw new BotError(r.error.kind, r.error.message);
  return r.offline!;
}

// --- this tab stops playing ------------------------------------------------------

/** Another tab took over: the worker closes the saved files (so that tab's
 *  worker can open them) and stops. Anything still waiting fails. A later
 *  call starts a new worker. */
export async function shutdown(): Promise<void> {
  const w = worker;
  if (!w) return;
  // Waits for the files to close, but not for long: a worker busy with a
  // long move is stopped as it is (the browser closes its files).
  await Promise.race([call({ kind: 'shutdown' }).catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
  w.terminate();
  if (worker === w) worker = null;
  for (const p of pending.values()) p.reject(new BotError('bug', 'The bots stopped: another tab is playing.'));
  pending.clear();
}
