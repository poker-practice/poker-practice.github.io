import { useSetting } from "./store";
import { useStreak } from "../streak/useStreak";
import { StreakFlameIcon } from "../components/icons";

/** Where the streak stands today, in a line. */
function status(state: string, missed: number): string {
  switch (state) {
    case "lit":
      return "Today counts.";
    case "grey":
      return "Play a hand today to keep it going.";
    case "paused":
      return missed === 1
        ? "Paused: you missed a day. Play a hand today or tomorrow to keep it."
        : "Paused: you missed two days. Play a hand today to keep it.";
    default:
      return "Finish a hand to start one.";
  }
}

/** A streak's length: "None", "1 day", "1,000 days". */
function days(count: number): string {
  return count === 0 ? "None" : `${count.toLocaleString("en-US")} ${count === 1 ? "day" : "days"}`;
}

// The daily streak: how long it is, the longest so far, and whether the table
// shows it after the day's first hand.
export default function StreakSection() {
  const [show, setShow] = useSetting("showStreak");
  const { state, count, missed, step, longest } = useStreak();
  return (
    <>
      <div className="setting-row">
        <span>Your streak</span>
        <span className="streak-summary">
          {state !== "none" && <StreakFlameIcon step={step} state={state} size={28} />}
          {days(count)}
        </span>
      </div>
      <p className="setting-note">{status(state, missed)}</p>

      <div className="setting-row">
        <span>Longest streak</span>
        <span className="streak-summary">{days(longest)}</span>
      </div>

      <div className="setting-row">
        <span id="show-streak-label">Show streak</span>
        <button
          className="switch"
          role="switch"
          aria-checked={show}
          aria-labelledby="show-streak-label"
          aria-describedby="show-streak-note"
          onClick={() => setShow(!show)}
        />
      </div>
      <p id="show-streak-note" className="setting-note">
        From day 3 of a streak, the table shows it for a few seconds after your first hand each day. Off, it doesn't, and the streak still counts.
      </p>
      <p className="setting-note">
        Finish a hand each day to keep your streak going; up to two missed days in a row are forgiven. It's kept in this browser on this device.
      </p>
    </>
  );
}
