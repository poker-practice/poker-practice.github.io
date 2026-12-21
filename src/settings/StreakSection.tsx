import { useSetting } from "./store";

// The daily streak's flame on the table.
export default function StreakSection() {
  const [show, setShow] = useSetting("showStreak");
  return (
    <>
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
        Finish a hand each day to keep your streak going; up to two missed days in a row are forgiven. Hidden, the streak keeps counting. It's kept in this browser on this device.
      </p>
    </>
  );
}
