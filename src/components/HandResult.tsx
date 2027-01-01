import { dollars } from "../money";
import type { Winner, Player } from "../types";
import { at } from "./layout";
import { useLayout } from "./LayoutContext";
import "./HandResult.css";

interface HandResultProps {
  // Each player who came out ahead, with what they gained in the hand.
  winners: Winner[];
  players: Player[];
  splitPot: boolean;
  betsReturned: boolean;
  gameOverMessage: string | null;
}

export default function HandResult({ winners, players, splitPot, betsReturned, gameOverMessage }: HandResultProps) {
  const layout = useLayout();
  if (winners.length === 0 && !splitPot && !betsReturned && !gameOverMessage) return null;

  return (
    <div className="hand-result" style={at(layout.result)}>
      {winners.map((w, i) => {
        const player = players[w.seat];
        const verb = player.isHuman ? "win" : "wins";
        // "with Two Pair", "(opponents folded)", "(54% equity)".
        const how = w.handDescription;
        const desc =
          how === "opponents folded" || how.endsWith("% equity") ? `(${how})` : `with ${how}`;
        return (
          <div key={i} className="winner-line">
            {player.name} {verb} {dollars(w.amountWon)} {desc}
          </div>
        );
      })}
      {splitPot && <div className="winner-line">Split pot</div>}
      {betsReturned && <div className="winner-line">Bets returned</div>}
      {gameOverMessage && <div className="game-over-line">{gameOverMessage}</div>}
    </div>
  );
}
