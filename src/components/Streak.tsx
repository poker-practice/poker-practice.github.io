import { useEffect } from "react";
import { StreakFlameIcon } from "./icons";
import { useCelebration } from "../streak/useStreak";
import { dismissMessage, endCelebration } from "../streak/store";
import { flameStep } from "../streak/streak";
import { useSetting } from "../settings/store";
import { useLayout } from "./LayoutContext";
import "./Streak.css";

/** How long the "N Day Streak!" message stays (it also goes when the next
 *  hand is dealt), and the flame, a little longer. */
const MESSAGE_MS = 3000;
const FLAME_MS = 5000;

// After the day's first hand, for a few seconds: the streak's flame and number
// at the bottom left of the table, and the message beside it. Then nothing
// (Settings shows the streak). Nothing with "Show streak during game" off (it still counts).
// `covered`: something else has the spot (the error banner on a phone).
export default function Streak({ covered = false }: { covered?: boolean }) {
  const celebration = useCelebration();
  const [show] = useSetting("showStreak");
  const layout = useLayout();
  const big = layout.kind === "portrait";
  const count = celebration?.count ?? null;

  // Each goes after its time; nothing waits while the streak is hidden.
  useEffect(() => {
    if (count === null) return;
    if (!show) {
      endCelebration();
      return;
    }
    const message = setTimeout(dismissMessage, MESSAGE_MS);
    const flame = setTimeout(endCelebration, FLAME_MS);
    return () => {
      clearTimeout(message);
      clearTimeout(flame);
    };
  }, [count, show]);

  const visible = show && !covered && celebration !== null;
  const step = flameStep(count ?? 1);
  return (
    <>
      {visible && (
        <div className="streak" aria-hidden="true" style={{ animationDuration: `${FLAME_MS}ms` }}>
          <StreakFlameIcon step={step} state="lit" size={big ? 64 : 46} />
          <span className="streak-count">{celebration.count.toLocaleString("en-US")}</span>
        </div>
      )}
      {/* There from the start, so screen readers announce what appears in it. */}
      <div className="streak-popup-area" role="status">
        {visible && celebration.message && (
          <div className="streak-popup" style={{ animationDuration: `${MESSAGE_MS}ms` }}>
            <StreakFlameIcon step={step} state="lit" size={big ? 44 : 30} />
            <span>{celebration.count.toLocaleString("en-US")} Day Streak!</span>
          </div>
        )}
      </div>
    </>
  );
}
