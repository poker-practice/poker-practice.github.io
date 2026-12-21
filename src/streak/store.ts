// The daily streak kept between visits: localStorage key `streak`, one JSON
// record {count, last} (src/streak/streak.ts has the rules). Each device and
// browser keeps its own. Also the pop-up after the day's first hand, which
// lives only in this page.
import { dayKey, recordHand, toRecord } from "./streak";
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

let record: StreakRecord | null | undefined;
/** The streak to show in the pop-up, or null for none. */
let popup: number | null = null;
const listeners = new Set<() => void>();

function changed(): void {
  for (const l of listeners) l();
}

export function getRecord(): StreakRecord | null {
  if (record === undefined) record = load();
  return record;
}

export function getPopup(): number | null {
  return popup;
}

/** A hand was finished (by the tab that's playing). Counts the day if it's
 *  the day's first hand, and then brings up the pop-up. */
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
  if (firstToday) popup = next.count;
  changed();
}

/** The pop-up goes (its time is up, or the next hand is dealt). */
export function dismissPopup(): void {
  if (popup === null) return;
  popup = null;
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
