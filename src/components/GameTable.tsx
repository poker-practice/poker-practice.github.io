import { useLayoutEffect, useRef, useState } from "react";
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
import SettingsCorner from "./SettingsCorner";
import Streak from "./Streak";
import { dismissMessage } from "../streak/store";
import { LANDSCAPE, PORTRAIT } from "./layout";
import type { Layout } from "./layout";
import { LayoutContext } from "./LayoutContext";
import type { Thinking } from "../hooks/advance";
import "./GameTable.css";
import { standalone } from "../standalone";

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
  // The bot whose move is pending (drives the thinking bar on its seat).
  thinking?: Thinking | null;
  // You folded, and the pot is being split by equity.
  splitting?: boolean;
  // Why the bots can't move, with a way to try again.
  engineError?: string | null;
  onRetry?: () => void;
  // The gear (top-right) and offline mode's indicator open Settings.
  onOpenSettings: () => void;
}

// The gap above the stage, in screen pixels: the same as the Show cards
// button's top (DebugPanel.css), so the table's top lines up with it. The
// installed iPhone app blurs and fades a band under the status bar, so there
// the buttons and the table both drop below it.
const STAGE_TOP = standalone ? 54 : 14;

// Pick the stage for the space available — the tall one when the area is
// taller than wide — and scale it to fit, preserving its aspect ratio. The
// area is measured (not taken from window.innerHeight or 100vh, which iOS
// home-screen apps get wrong): it's the viewport inside the safe-area padding
// that keeps the table clear of a phone's notch and home bar.
//
// The stage hangs from the top of the area. When a portrait stage is limited
// by the width, it is stretched down to the bottom of the area so the action
// buttons (anchored to its bottom) stay at the bottom of the screen; the
// spare room opens up between your seat and the buttons.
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
  const layout = size.h > size.w ? PORTRAIT : LANDSCAPE;
  const room = size.h - STAGE_TOP;
  const fit = Math.min(size.w / layout.width, room / layout.height);
  const scale = fit > 0 ? fit : 1;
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
  thinking = null,
  splitting = false,
  engineError = null,
  onRetry,
  onOpenSettings,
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
          <SettingsCorner onOpen={onOpenSettings} />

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
                chipsOnly={splitting}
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
                  thinking={thinking && thinking.seat === p.seat ? thinking : null}
                />
              ))}
              {(handOver || splitting) && (
                <HandResult
                  splitting={splitting}
                  winners={gameState.winners}
                  players={gameState.players}
                  splitPot={gameState.splitPot}
                  betsReturned={gameState.betsReturned}
                  gameOverMessage={gameState.gameOverMessage}
                />
              )}
            </PokerTable>

            {/* On a phone the error banner takes the bottom of the screen. */}
            <Streak covered={!!engineError && layout.kind === "portrait"} />

            {engineError && (
              <div className="engine-error" role="alert">
                <span>The bots can't move: {engineError}</span>
                {onRetry && <button onClick={onRetry}>Retry</button>}
              </div>
            )}

            <div className="action-dock">
              <ActionPanel
                phase={gameState.phase}
                humanCanAct={gameState.humanCanAct}
                canCheck={gameState.canCheck}
                callAmount={gameState.callAmount}
                minRaiseAmount={gameState.minRaiseAmount}
                maxRaiseAmount={gameState.maxRaiseAmount}
                onAction={onAction}
                onDeal={() => {
                  dismissMessage();
                  onDeal();
                }}
                gameOver={gameOver}
                onNewGame={() => {
                  dismissMessage();
                  onNewGame();
                }}
                isProcessingBots={isProcessingBots}
              />
            </div>
          </div>
        </div>
      </div>
    </LayoutContext.Provider>
  );
}
