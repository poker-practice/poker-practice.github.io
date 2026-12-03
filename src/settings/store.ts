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
}

export const DEFAULTS: Settings = { showCards: false };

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
      for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
        if (typeof record[key] === typeof DEFAULTS[key]) (out as unknown as Record<string, unknown>)[key] = record[key];
      }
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
  return {};
}
