// Messages between the app and the bot worker (bot.worker.ts).
import type { Action } from '../engine/game';
import type { HistAction } from './replay';
import type { TurnTimes } from './turn-time';

/** A bot's view of the hand, as sent to the worker. */
export interface WireView {
  handId: string;
  bot: number;
  button: number;
  stacks: number[];
  hole: [string, string];
  board: string[];
  actions: HistAction[];
  human: number | null;
}

export type ErrorKind = 'offline' | 'unreachable' | 'missing' | 'corrupt' | 'bug';

/** The player's settings the bots play by (src/settings/store.ts), sent
 *  with every decision. */
export interface BotSettings {
  /** Turn decisions are solved live too, not only the river's. */
  liveTurn: boolean;
}

export type Request =
  | { id: number; kind: 'init'; dataUrl: string; manifest: string }
  | { id: number; kind: 'decide'; view: WireView; settings: BotSettings }
  /** A street was dealt: fetch what the bots will need. */
  | { id: number; kind: 'warm'; board: string[]; solver: boolean }
  /** How long turn decisions take to solve on this device. */
  | { id: number; kind: 'timeTurn' }
  | { id: number; kind: 'offlineStatus' }
  | { id: number; kind: 'startDownload' }
  /** Offline mode off: stop the download and delete the saved data. */
  | { id: number; kind: 'stopOffline' }
  /** This tab stops playing (another took over): let go of the saved files. */
  | { id: number; kind: 'shutdown' };

export type Reply =
  | { id: number; ok: true; action?: Action; live?: boolean; liveError?: string; ms?: number; offline?: OfflineStatus; turnTimes?: TurnTimes }
  | { id: number; ok: false; error: { kind: ErrorKind; message: string } };

/** Sent by the worker unasked: the offline download's progress. */
export interface OfflineEvent {
  event: 'offline';
  status: OfflineStatus;
}

export type OfflineState = 'unsupported' | 'none' | 'downloading' | 'paused' | 'complete' | 'full';

export interface OfflineStatus {
  state: OfflineState;
  /** Bytes saved and checked, and in all (the data's size, also before the
   *  download starts; 0 while that isn't known). */
  done: number;
  total: number;
  /** Why the download stopped, when it did. */
  message?: string;
  /** Another tab still has the saved files open: this tab opens them when
   *  it lets go (and plays from the network meanwhile). */
  waiting?: boolean;
}
