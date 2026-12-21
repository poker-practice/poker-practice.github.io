import { useEffect, useState, useSyncExternalStore } from "react";
import { dayKey, flameStep, streakView } from "./streak";
import type { StreakState } from "./streak";
import { getPopup, getRecord, subscribe } from "./store";

export interface Streak {
  state: StreakState;
  /** Days played; 0 with no streak. */
  count: number;
  /** Which flame: 0 to 15 (streak.ts, STEPS). */
  step: number;
  /** The streak the pop-up shows, or null when there's none up. */
  popup: number | null;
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

/** The streak as the flame shows it today. */
export function useStreak(): Streak {
  const record = useSyncExternalStore(subscribe, getRecord);
  const popup = useSyncExternalStore(subscribe, getPopup);
  const today = useToday();
  const { state, count } = streakView(record, today);
  return { state, count, step: flameStep(count), popup };
}
