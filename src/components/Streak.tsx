import { useEffect } from "react";
import { StreakFlameIcon } from "./icons";
import { useStreak } from "../streak/useStreak";
import { dismissPopup } from "../streak/store";
import { useSetting } from "../settings/store";
import { useLayout } from "./LayoutContext";
import "./Streak.css";

/** How long the pop-up stays after the day's first hand (it also goes when
 *  the next hand is dealt). */
const POPUP_MS = 3000;

function describe(state: "lit" | "grey" | "paused", count: number): string {
  const days = `${count}-day streak`;
  if (state === "grey") return `${days}, no hand played yet today`;
  if (state === "paused") return `${days}, paused: play a hand today to keep it`;
  return days;
}

// The daily streak at the bottom left of the table: the flame and its number,
// and the pop-up beside it after the day's first hand. Nothing with no streak
// or with Show streak off (the streak still counts). `covered`: something
// else has the spot (the error banner on a phone), so it waits.
export default function Streak({ covered = false }: { covered?: boolean }) {
  const { state, count, step, popup } = useStreak();
  const [show] = useSetting("showStreak");
  const layout = useLayout();
  const big = layout.kind === "portrait";

  // The pop-up goes after a while, and never waits while the streak is hidden.
  useEffect(() => {
    if (popup === null) return;
    if (!show) {
      dismissPopup();
      return;
    }
    const timer = setTimeout(dismissPopup, POPUP_MS);
    return () => clearTimeout(timer);
  }, [popup, show]);

  const visible = show && state !== "none" && !covered;
  return (
    <>
      {visible && (
        <div className={`streak streak--${state}`} role="img" aria-label={describe(state, count)}>
          <StreakFlameIcon step={step} state={state} size={big ? 64 : 46} />
          <span className="streak-count" aria-hidden="true">
            {count.toLocaleString("en-US")}
          </span>
        </div>
      )}
      {/* There from the start, so screen readers announce what appears in it. */}
      <div className="streak-popup-area" role="status">
        {visible && popup !== null && (
          <div className="streak-popup" style={{ animationDuration: `${POPUP_MS}ms` }}>
            <StreakFlameIcon step={step} state="lit" size={big ? 44 : 30} />
            <span>{popup.toLocaleString("en-US")} Day Streak!</span>
          </div>
        )}
      </div>
    </>
  );
}
