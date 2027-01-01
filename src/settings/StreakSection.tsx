import { useSetting } from "./store";
import { useStreak } from "../streak/useStreak";
import { StreakFlameIcon } from "../components/icons";

/** A streak's length: "None", "1 day", "1,000 days". */
function days(count: number): string {
  return count === 0 ? "None" : `${count.toLocaleString("en-US")} ${count === 1 ? "day" : "days"}`;
}

// The daily streak: how long it is, the longest so far, and whether the table
// shows it after the day's first hand.
export default function StreakSection() {
  const [show, setShow] = useSetting("showStreak");
  const { state, count, step, longest } = useStreak();
  return (
    <>
      <div className="setting-row">
        <span>Your streak</span>
        <span className="streak-summary">
          {state !== "none" && <StreakFlameIcon step={step} state={state} size={28} />}
          {days(count)}
        </span>
      </div>

      <div className="setting-row">
        <span>Longest streak</span>
        <span className="streak-summary">{days(longest)}</span>
      </div>

      <div className="setting-row">
        <span id="show-streak-label">Show streak during game</span>
        <button
          className="switch"
          role="switch"
          aria-checked={show}
          aria-labelledby="show-streak-label"
          onClick={() => setShow(!show)}
        />
      </div>
    </>
  );
}
