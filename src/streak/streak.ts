// The daily streak's rules, modeled on Chess.com's Streaks. A day counts once
// a hand is finished (even a fold before the flop), by the device's local
// date. The number counts the days played. Up to two missed days in a row are
// forgiven: the streak ends when the third missed day ends.
//
// These are pure functions of the record and a date; src/streak/store.ts keeps
// the record (localStorage key `streak`) and src/streak/useStreak.ts shows it.

/** The saved streak: how many days played, and the last of them; and the
 *  longest streak so far. */
export interface StreakRecord {
  /** Days played in this streak, at least 1. */
  count: number;
  /** The local date of the last day played, "YYYY-MM-DD". */
  last: string;
  /** Days played in the longest streak, which may be this one: at least
   *  `count`. It stays when a streak ends. */
  longest: number;
}

/** The streak on a day (Settings shows it; the flame by the table is lit,
 *  just after the day's first hand):
 *  - lit: a hand was finished today;
 *  - grey: not yet today, but yesterday;
 *  - paused: one or two days missed, so the streak is waiting on today;
 *  - none: no streak (never one, or three days missed). */
export type StreakState = "lit" | "grey" | "paused" | "none";

/** The days the flame changes, as on Chess.com: step i from STEPS[i] days. */
export const STEPS = [1, 7, 14, 30, 50, 100, 200, 300, 365, 400, 500, 600, 700, 800, 900, 1000] as const;

/** The table shows the streak (the flame and "N Day Streak!", after the
 *  day's first hand) from this many days on; a streak of 1 or 2 days is
 *  nothing to show yet. Settings shows it from the first day. */
export const SHOW_FROM = 3;

/** Missed days forgiven in a row. */
export const FORGIVEN_DAYS = 2;

/** A date's local day, "YYYY-MM-DD". */
export function dayKey(date: Date): string {
  const y = String(date.getFullYear()).padStart(4, "0");
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

function dayNumber(key: string): number {
  const [, y, m, d] = DAY_KEY.exec(key)!;
  return Date.UTC(Number(y), Number(m) - 1, Number(d)) / 86_400_000;
}

/** Whole days from `from` to `to` (day keys); negative if `to` is earlier.
 *  Counted on the calendar, so a daylight-saving change doesn't matter. */
export function daysBetween(from: string, to: string): number {
  return Math.round(dayNumber(to) - dayNumber(from));
}

/** A record read back from storage, or null if it isn't one. One saved before
 *  the longest streak was kept doesn't have it: its own count is the longest
 *  known. */
export function toRecord(value: unknown): StreakRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const { count, last, longest } = value as Partial<StreakRecord>;
  if (!Number.isInteger(count) || count! < 1) return null;
  if (typeof last !== "string" || !DAY_KEY.test(last)) return null;
  const [, y, m, d] = DAY_KEY.exec(last)!;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (date.getUTCMonth() !== Number(m) - 1 || date.getUTCDate() !== Number(d)) return null;
  return { count: count!, last, longest: Number.isInteger(longest) ? Math.max(longest!, count!) : count! };
}

/** The streak on `today` (a day key): its state, number, and the days
 *  missed since the last day played (1 or 2 when paused, else 0). */
export function streakView(record: StreakRecord | null, today: string): { state: StreakState; count: number; missed: number } {
  if (!record) return { state: "none", count: 0, missed: 0 };
  const gap = daysBetween(record.last, today);
  // A clock set back puts the last day played after today: count it as today.
  if (gap <= 0) return { state: "lit", count: record.count, missed: 0 };
  if (gap === 1) return { state: "grey", count: record.count, missed: 0 };
  if (gap <= 1 + FORGIVEN_DAYS) return { state: "paused", count: record.count, missed: gap - 1 };
  return { state: "none", count: 0, missed: 0 };
}

/** The record after a hand is finished on `today`, and whether it was the
 *  day's first (the one that counts, and brings the pop-up). */
export function recordHand(record: StreakRecord | null, today: string): { record: StreakRecord; firstToday: boolean } {
  if (!record) return { record: { count: 1, last: today, longest: 1 }, firstToday: true };
  const gap = daysBetween(record.last, today);
  if (gap === 0) return { record, firstToday: false };
  // The clock was set back: keep the streak, and the day played moves back to
  // today so it heals once the clock is right.
  if (gap < 0) return { record: { ...record, last: today }, firstToday: false };
  const count = gap <= 1 + FORGIVEN_DAYS ? record.count + 1 : 1;
  return { record: { count, last: today, longest: Math.max(record.longest, count) }, firstToday: true };
}

/** Which of the 16 flames a streak of `count` days shows: 0 to 15. */
export function flameStep(count: number): number {
  let step = 0;
  for (let i = 0; i < STEPS.length; i++) if (count >= STEPS[i]) step = i;
  return step;
}

/** Whether the table going from phase `prev` to `next` finished a hand: a
 *  hand in play ends. Loading, New Game and a reload mid-hand (which deals
 *  again) never do; nor does a match that ends before a hand is dealt. */
export function finishesHand(prev: string, next: string): boolean {
  return (prev === "betting" || prev === "street-complete") && (next === "hand-over" || next === "match-over");
}
