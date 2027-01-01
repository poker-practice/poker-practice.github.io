// The player's settings, kept between visits (localStorage key `settings`,
// one JSON record, checked against DEFAULTS). Offline mode isn't one: whether
// it is on is whether the data is saved (src/bot/offline.ts).
//
// A new setting: a field in Settings and DEFAULTS, a row in a section of the
// Settings page (sections.ts), and, if the bots play by it, botSettings()
// and BotSettings (src/bot/protocol.ts), read in the bot worker.
import { useCallback, useSyncExternalStore } from "react";
import type { BotSettings } from "../bot/protocol";

export interface Settings {
  /** The bots' cards face up (the Show cards button, on the table). */
  showCards: boolean;
  /** Each bot takes at least this many seconds to act; 0: it acts as soon as
   *  it has decided. It paces the table (hooks/advance.ts), not how the bots
   *  play, so it isn't in botSettings(). */
  minThinkSeconds: number;
  /** The bots solve turn decisions live, as they do the river's (bot/live.ts).
   *  Stronger, and each takes a few seconds. */
  liveTurn: boolean;
  /** The match's format (engine/game.ts, EngineState.rebuys): a busted player
   *  rebuys for a full stack before the next hand; off, it's a freezeout. */
  autoRebuy: boolean;
  /** The daily streak's flame on the table (src/streak). Hidden, the streak
   *  still counts. */
  showStreak: boolean;
}

export const DEFAULTS: Settings = { showCards: false, minThinkSeconds: 0, liveTurn: false, autoRebuy: false, showStreak: true };

export const MAX_THINK_SECONDS = 999;

/** A minimum thinking time from a number or typed text ("3", "0.5", "0,5"):
 *  0 to MAX_THINK_SECONDS, to a hundredth; null if it isn't a number. */
export function toThinkSeconds(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value.replace(",", ".")) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return Math.round(Math.min(Math.max(n, 0), MAX_THINK_SECONDS) * 100) / 100;
}

const KEY = "settings";
/** Where Show cards was kept before (read once, if there are no settings). */
const OLD_SHOW_CARDS = "6max-debug";

/** The settings in `text` (the saved record), over the defaults; with no
 *  record, Show cards from where it was kept before. */
export function parse(text: string | null, oldShowCards: string | null = null): Settings {
  const out: Settings = { ...DEFAULTS };
  if (text === null) {
    if (oldShowCards !== null) out.showCards = oldShowCards === "1";
    return out;
  }
  try {
    const saved: unknown = JSON.parse(text);
    if (saved && typeof saved === "object") {
      const record = saved as Record<string, unknown>;
      // Saved under another name when it was new (2026-12-29).
      record.autoRebuy ??= record.refillBusted;
      for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
        if (typeof record[key] === typeof DEFAULTS[key]) (out as unknown as Record<string, unknown>)[key] = record[key];
      }
      out.minThinkSeconds = toThinkSeconds(out.minThinkSeconds) ?? DEFAULTS.minThinkSeconds;
    }
  } catch {
    // a damaged record: the defaults
  }
  return out;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function load(): Settings {
  try {
    const s = storage();
    const text = s?.getItem(KEY) ?? null;
    return parse(text, text === null ? (s?.getItem(OLD_SHOW_CARDS) ?? null) : null);
  } catch {
    return { ...DEFAULTS };
  }
}

let current: Settings | null = null;
const listeners = new Set<() => void>();

export function getSettings(): Settings {
  current ??= load();
  return current;
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  current = { ...getSettings(), [key]: value };
  try {
    storage()?.setItem(KEY, JSON.stringify(current));
  } catch {
    // storage full or blocked: the setting holds for this page
  }
  for (const l of listeners) l();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Another tab changed them (it played meanwhile): read them again.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY && e.key !== null) return;
    current = null;
    for (const l of listeners) l();
  });
}

/** A setting and the way to change it. */
export function useSetting<K extends keyof Settings>(key: K): [Settings[K], (value: Settings[K]) => void] {
  const value = useSyncExternalStore(subscribe, () => getSettings()[key]);
  const set = useCallback((v: Settings[K]) => setSetting(key, v), [key]);
  return [value, set];
}

/** The settings the bots play by, sent with every decision. */
export function botSettings(): BotSettings {
  const { liveTurn } = getSettings();
  return { liveTurn };
}
