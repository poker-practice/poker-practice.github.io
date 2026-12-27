import { useEffect, useState, useSyncExternalStore } from "react";
import { dayKey, flameStep, streakView } from "./streak";
import type { StreakState } from "./streak";
import { getCelebration, getRecord, subscribe } from "./store";
import type { Celebration } from "./store";

export interface Streak {
  state: StreakState;
  /** Days played; 0 with no streak. */
  count: number;
  /** Days missed since the last day played: 1 or 2 while paused, else 0. */
  missed: number;
  /** Which flame: 0 to 15 (streak.ts, STEPS). */
  step: number;
  /** Days played in the longest streak so far; 0 before the first. */
  longest: number;
}

/** Today's local day, changing at midnight. Phones pause timers in the
 *  background, so it's also read again when the page comes back on screen. */
function useToday(): string {
  const [today, setToday] = useState(() => dayKey(new Date()));
  useEffect(() => {
    const check = () => setToday(dayKey(new Date()));
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = setTimeout(check, midnight.getTime() - now.getTime() + 500);
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
    };
  }, [today]);
  return today;
}

/** The streak as it stands today (Settings shows it). */
export function useStreak(): Streak {
  const record = useSyncExternalStore(subscribe, getRecord);
  const today = useToday();
  const view = streakView(record, today);
  return { ...view, step: flameStep(view.count), longest: record?.longest ?? 0 };
}

/** The flame and message on the table after the day's first hand. */
export function useCelebration(): Celebration | null {
  return useSyncExternalStore(subscribe, getCelebration);
}
