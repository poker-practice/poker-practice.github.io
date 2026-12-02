// Messages between the app and the bot worker (bot.worker.ts).
import type { Action } from '../engine/game';
import type { HistAction } from './replay';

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

export type Request =
  | { id: number; kind: 'init'; dataUrl: string; manifest: string }
  | { id: number; kind: 'decide'; view: WireView }
  /** A street was dealt: fetch what the bots will need. */
  | { id: number; kind: 'warm'; board: string[]; solver: boolean }
  | { id: number; kind: 'offlineStatus' }
  | { id: number; kind: 'startDownload' };

export type Reply =
  | { id: number; ok: true; action?: Action; live?: boolean; liveError?: string; ms?: number; offline?: OfflineStatus }
  | { id: number; ok: false; error: { kind: ErrorKind; message: string } };

/** Sent by the worker unasked: the offline download's progress. */
export interface OfflineEvent {
  event: 'offline';
  status: OfflineStatus;
}

export type OfflineState = 'unsupported' | 'none' | 'downloading' | 'paused' | 'complete' | 'full';

export interface OfflineStatus {
  state: OfflineState;
  /** Bytes saved and checked, and in all. */
  done: number;
  total: number;
  /** Why the download stopped, when it did. */
  message?: string;
}
