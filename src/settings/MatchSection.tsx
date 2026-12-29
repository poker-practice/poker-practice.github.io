import { STARTING_STACK, WINNING_STACK } from "../engine/game";
import { dollars } from "../money";
import { useSetting } from "./store";

// The match's format: whether busted players are refilled or, in a
// freeze-out, sit out.
export default function MatchSection() {
  const [refill, setRefill] = useSetting("refillBusted");
  return (
    <>
      <div className="setting-row">
        <span id="refill-busted-label">Refill busted players</span>
        <button
          className="switch"
          role="switch"
          aria-checked={refill}
          aria-labelledby="refill-busted-label"
          aria-describedby="refill-busted-note"
          onClick={() => setRefill(!refill)}
        />
      </div>
      <p id="refill-busted-note" className="setting-note">
        Anyone who's out of chips, you included, gets a full {dollars(STARTING_STACK)} for the next hand, and the first player to reach {dollars(WINNING_STACK)} wins. Off, it's a freeze-out: busted players sit out, and the match is over if you bust.
      </p>
    </>
  );
}
