// The daily streak kept between visits: localStorage key `streak`, one JSON
// record {count, last, longest} (src/streak/streak.ts has the rules). Each
// device and browser keeps its own. Also what the table shows after the day's
// first hand (from the third day), the flame and its "N Day Streak!" message,
// which lives only in this page.
import { dayKey, recordHand, SHOW_FROM, toRecord } from "./streak";
import type { StreakRecord } from "./streak";

const KEY = "streak";

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function load(): StreakRecord | null {
  try {
    return toRecord(JSON.parse(storage()?.getItem(KEY) ?? "null"));
  } catch {
    // storage unavailable or a damaged record: no streak
    return null;
  }
}

/** After the day's first hand: the streak it made, and whether the message
 *  is still up (it goes before the flame). */
export interface Celebration {
  count: number;
  message: boolean;
}

let record: StreakRecord | null | undefined;
let celebration: Celebration | null = null;
const listeners = new Set<() => void>();

function changed(): void {
  for (const l of listeners) l();
}

export function getRecord(): StreakRecord | null {
  if (record === undefined) record = load();
  return record;
}

/** The flame and message on the table, or null when they're gone. */
export function getCelebration(): Celebration | null {
  return celebration;
}

/** A hand was finished (by the tab that's playing). Counts the day if it's
 *  the day's first hand, and then, from SHOW_FROM days, brings up the flame
 *  and message. */
export function countFinishedHand(now: Date = new Date()): void {
  // Another tab may have played since this one read the record.
  record = load();
  const { record: next, firstToday } = recordHand(record, dayKey(now));
  if (next === record) return;
  record = next;
  try {
    storage()?.setItem(KEY, JSON.stringify(next));
  } catch {
    // storage full or blocked: the streak holds for this page
  }
  if (firstToday && next.count >= SHOW_FROM) celebration = { count: next.count, message: true };
  changed();
}

/** The message goes (its time is up, or the next hand is dealt); the flame
 *  stays a little longer. */
export function dismissMessage(): void {
  if (!celebration?.message) return;
  celebration = { ...celebration, message: false };
  changed();
}

/** The flame goes too. */
export function endCelebration(): void {
  if (celebration === null) return;
  celebration = null;
  changed();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Another tab played: read the record again.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY && e.key !== null) return;
    record = undefined;
    changed();
  });
}
