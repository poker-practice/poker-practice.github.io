import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type { GameState, BetAction } from "../types";
import PlayerSeat from "./PlayerSeat";
import PokerTable from "./PokerTable";
import CommunityCards from "./CommunityCards";
import PotDisplay from "./PotDisplay";
import ChipStack from "./ChipStack";
import DealerButton from "./DealerButton";
import ActionPanel from "./ActionPanel";
import HandResult from "./HandResult";
import DebugPanel from "./DebugPanel";
import { LANDSCAPE, MAX_STRETCH, PORTRAIT, stretch, stretchSpan } from "./layout";
import type { Layout } from "./layout";
import { LayoutContext } from "./LayoutContext";
import "./GameTable.css";

interface GameTableProps {
  gameState: GameState;
  onDeal: () => void;
  onAction: (action: BetAction) => void;
  gameOver: boolean;
  onNewGame: () => void;
  isProcessingBots?: boolean;
  // Show the bots' cards face up, and the toggle for it.
  faceUp?: boolean;
  onToggleFaceUp?: () => void;
}

// The gap above the stage, in screen pixels: the same as the Show cards
// button's top (DebugPanel.css), so the table's top lines up with it.
const STAGE_TOP = 14;

// Pick the stage for the space available — the tall one when the area is
// taller than wide — and scale it to fit, preserving its aspect ratio. The
// area is measured (not taken from window.innerHeight or 100vh, which iOS
// home-screen apps get wrong): it's the viewport inside the safe-area padding
// that keeps the table clear of a phone's notch and home bar.
//
// The stage hangs from the top of the area. Whatever room is left over once
// it's scaled to fit goes to the table: a window that's wider than the stage
// widens the table, a taller one lengthens it (up to MAX_STRETCH). If there's
// still room below a portrait stage, it's stretched to the bottom of the area
// anyway, so the action buttons (anchored to its bottom) stay at the bottom of
// the screen.
function useStage(area: RefObject<HTMLDivElement | null>): {
  layout: Layout;
  scale: number;
  height: number;
} {
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [area]);
  const base = size.h > size.w ? PORTRAIT : LANDSCAPE;
  const room = size.h - STAGE_TOP;
  const fit = Math.min(size.w / base.width, room / base.height);
  const scale = fit > 0 ? fit : 1;
  // Spare room in design pixels; one of the two is ~0.
  const spareW = Math.max(0, size.w / scale - base.width);
  const spareH = Math.max(0, room / scale - base.height);
  // Rounded so tiny resizes don't re-render the table.
  const span = stretchSpan(base);
  const fx = Math.min(MAX_STRETCH, 1 + Math.round(spareW) / span.w);
  const fy = Math.min(MAX_STRETCH, 1 + Math.round(spareH) / span.h);
  const layout = useMemo(() => stretch(base, fx, fy), [base, fx, fy]);
  const height =
    layout.kind === "portrait" ? Math.max(layout.height, room / scale) : layout.height;
  return { layout, scale, height };
}

export default function GameTable({
  gameState,
  onDeal,
  onAction,
  gameOver,
  onNewGame,
  isProcessingBots = false,
  faceUp = false,
  onToggleFaceUp,
}: GameTableProps) {
  const area = useRef<HTMLDivElement>(null);
  const { layout, scale, height } = useStage(area);
  const winnerSeats = new Set(gameState.winners.map((w) => w.seat));

  const currentBetsTotal = gameState.players.reduce(
    (sum, p) => sum + p.currentBet,
    0,
  );
  const liveTotalPot = gameState.totalPot + currentBetsTotal;
  const handOver = gameState.phase === "hand_complete";

  return (
    <LayoutContext.Provider value={layout}>
      <div className="viewport">
        <div className="viewport-area" ref={area}>
          {onToggleFaceUp && <DebugPanel enabled={faceUp} onToggle={onToggleFaceUp} />}

          <div
            className={`stage stage--${layout.kind}`}
            style={{
              width: layout.width,
              height,
              top: STAGE_TOP,
              transform: `translateX(-50%) scale(${scale})`,
            }}
          >
            <PokerTable>
              <PotDisplay
                pots={gameState.pots}
                collected={gameState.totalPot}
                liveTotal={liveTotalPot}
              />
              <CommunityCards cards={gameState.communityCards} />

              {gameState.players.map((p) =>
                p.currentBet > 0 && !handOver ? (
                  <ChipStack key={p.seat} amount={p.currentBet} pos={layout.bet[p.seat]} />
                ) : null,
              )}

              {gameState.handNumber > 0 && <DealerButton seat={gameState.dealerSeat} />}

              {gameState.players.map((p) => (
                <PlayerSeat
                  key={p.seat}
                  player={p}
                  isWinner={winnerSeats.has(p.seat)}
                  phase={gameState.phase}
                  position={p.seat}
                  isActing={gameState.actionOnSeat === p.seat}
                  showdown={gameState.showdown}
                  faceUp={faceUp}
                />
              ))}
              {handOver && (
                <HandResult
                  winners={gameState.winners}
                  players={gameState.players}
                  gameOverMessage={gameState.gameOverMessage}
                />
              )}
            </PokerTable>

            <div className="action-dock">
              <ActionPanel
                phase={gameState.phase}
                humanCanAct={gameState.humanCanAct}
                canCheck={gameState.canCheck}
                callAmount={gameState.callAmount}
                minRaiseAmount={gameState.minRaiseAmount}
                maxRaiseAmount={gameState.maxRaiseAmount}
                onAction={onAction}
                onDeal={onDeal}
                gameOver={gameOver}
                onNewGame={onNewGame}
                isProcessingBots={isProcessingBots}
              />
            </div>
          </div>
        </div>
      </div>
    </LayoutContext.Provider>
  );
}
