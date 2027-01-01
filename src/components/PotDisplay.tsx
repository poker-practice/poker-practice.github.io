import { dollars } from "../money";
import type { SidePot } from "../types";
import ChipStack from "./ChipStack";
import { at } from "./layout";
import { useLayout } from "./LayoutContext";
import "./PotDisplay.css";

interface PotDisplayProps {
  pots: SidePot[];
  // Chips gathered from earlier streets (shown as a stack under the board).
  collected: number;
  // Everything in the middle including this street's bets ("Pot N" label).
  liveTotal: number;
  // No labels: on a phone, the result box is in their place.
  chipsOnly: boolean;
}

function potName(i: number): string {
  if (i === 0) return "Main pot";
  return i === 1 ? "Side pot" : `Side pot ${i}`;
}

export default function PotDisplay({ pots, collected, liveTotal, chipsOnly }: PotDisplayProps) {
  const layout = useLayout();
  if (liveTotal === 0) return null;

  return (
    <>
      {!chipsOnly && (
        <div className="pot-label" style={at(layout.potLabel)}>
          <span className="pot-word">Pot</span> {dollars(liveTotal)}
        </div>
      )}
      {!chipsOnly && pots.length > 1 && (
        <div className="side-pots" style={at(layout.sidePots)}>
          {pots.map((pot, i) => (
            <span key={i} className="side-pot">
              <span className="side-pot-name">{potName(i)}:</span>{" "}
              <span className="side-pot-amount">{dollars(pot.amount)}</span>
            </span>
          ))}
        </div>
      )}
      {collected > 0 && <ChipStack amount={collected} pos={layout.collectedPot} />}
    </>
  );
}
