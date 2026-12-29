import { STARTING_STACK, WINNING_STACK } from "../engine/game";
import { dollars } from "../money";
import { useSetting } from "./store";

// The match's format: whether busted players rebuy or, in a freezeout, are
// out.
export default function MatchSection() {
  const [autoRebuy, setAutoRebuy] = useSetting("autoRebuy");
  return (
    <>
      <div className="setting-row">
        <span id="auto-rebuy-label">Auto-rebuy</span>
        <button
          className="switch"
          role="switch"
          aria-checked={autoRebuy}
          aria-labelledby="auto-rebuy-label"
          aria-describedby="auto-rebuy-note"
          onClick={() => setAutoRebuy(!autoRebuy)}
        />
      </div>
      <p id="auto-rebuy-note" className="setting-note">
        Anyone who busts, you included, rebuys for a full {dollars(STARTING_STACK)} before the next hand, and the first player to reach {dollars(WINNING_STACK)} wins. Off, it's a freezeout: anyone who busts is out, and if that's you, the match is over.
      </p>
    </>
  );
}
