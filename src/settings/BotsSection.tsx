import { useEffect, useState } from "react";
import { turnTimes } from "../bot/client";
import type { TurnTimes } from "../bot/turn-time";
import { MAX_THINK_SECONDS, toThinkSeconds, useSetting } from "./store";
import { describeTurnTimes } from "./turnTimes";

// How long a live turn decision takes on this device: undefined while that's
// being timed (the first time Settings opens), null if it couldn't be.
function useTurnTimes(): TurnTimes | null | undefined {
  const [times, setTimes] = useState<TurnTimes | null>();
  useEffect(() => {
    let gone = false;
    turnTimes().then(
      (t) => gone || setTimes(t),
      () => gone || setTimes(null),
    );
    return () => {
      gone = true;
    };
  }, []);
  return times;
}

// The bots: the least time each one takes to act, and whether they solve
// their turn decisions live.
export default function BotsSection() {
  const [seconds, setSeconds] = useSetting("minThinkSeconds");
  const [liveTurn, setLiveTurn] = useSetting("liveTurn");
  const times = useTurnTimes();
  // What's being typed; null when the field isn't in use and shows the
  // setting. It starts empty over the dimmed setting, so typing replaces the
  // number. Each valid entry applies as it's typed.
  const [text, setText] = useState<string | null>(null);

  const set = (value: unknown) => {
    const n = toThinkSeconds(value);
    if (n !== null) setSeconds(n);
  };
  const step = (by: number) => {
    setText(null);
    set(seconds + by);
  };

  return (
    <>
      <div className="setting-row">
        <span id="min-think-label">Minimum thinking time</span>
        <div className="stepper">
          <button className="dialog-button" aria-label="One second less" disabled={seconds <= 0} onClick={() => step(-1)}>
            −
          </button>
          <label className="stepper-value">
            <input
              type="text"
              inputMode="decimal"
              enterKeyHint="done"
              autoComplete="off"
              aria-labelledby="min-think-label"
              aria-describedby="min-think-note"
              value={text ?? String(seconds)}
              placeholder={String(seconds)}
              onFocus={() => setText("")}
              onChange={(e) => {
                setText(e.target.value);
                set(e.target.value);
              }}
              onBlur={() => setText(null)}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
            <span>s</span>
          </label>
          <button className="dialog-button" aria-label="One second more" disabled={seconds >= MAX_THINK_SECONDS} onClick={() => step(1)}>
            +
          </button>
        </div>
      </div>
      <p id="min-think-note" className="setting-note">
        Only makes the game easier to follow. Does not improve the strength of the bot.
      </p>

      <div className="setting-row">
        <span id="live-turn-label">Live solving on the turn</span>
        <button
          className="switch"
          role="switch"
          aria-checked={liveTurn}
          aria-labelledby="live-turn-label"
          aria-describedby="live-turn-note live-turn-time"
          onClick={() => setLiveTurn(!liveTurn)}
        />
      </div>
      <p id="live-turn-note" className="setting-note">
        The bot plays better one-on-one at the turn.
      </p>
      <p id="live-turn-time" className="setting-note">
        {describeTurnTimes(times)}
      </p>
    </>
  );
}
