import { useState, useCallback, useEffect, useRef } from "react";
import type { BetAction, GameState } from "../types";
import { createTable, startHand, applyAction } from "../engine/game";
import type { EngineState } from "../engine/game";
import { endHandAway, loadEndHand } from "../engine/endHandClient";
import { loadTable, saveTable } from "../engine/saved";
// The bots' engine: the CFR strategy and live solver, in a worker
// (engine/random.ts is the original random bot, no longer used).
import * as bots from "../bot/client";
import { BotError } from "../bot/client";
import { toGameState, fromBetAction } from "../engine/adapt";
import { advance, AdvanceError } from "./advance";
import { getSettings } from "../settings/store";
import { isActiveTab } from "../tabLock";
import { finishesHand } from "../streak/streak";
import { countFinishedHand } from "../streak/store";
import type { Thinking } from "./advance";

export type { Thinking };

// What the banner says when the bots can't move.
function explain(err: unknown): string {
  if (err instanceof AdvanceError) err = err.cause;
  if (err instanceof BotError) {
    switch (err.kind) {
      case "offline":
        return "No internet connection.";
      case "unreachable":
        return "Can't reach the bots' server. If you're online, its free daily limit may be used up; it resets at 00:00 UTC.";
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

export function useGameState(): {
  gameState: GameState;
  dealHand: () => void;
  performAction: (action: BetAction) => void;
  newGame: () => void;
  retry: () => void;
  gameOver: boolean;
  isProcessingBots: boolean;
  thinking: Thinking | null;
  splitting: boolean;
  engineError: string | null;
} {
  const [engine, setEngine] = useState<EngineState>(() => loadTable(getSettings().autoRebuy));
  const [busy, setBusy] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [thinking, setThinking] = useState<Thinking | null>(null);
  const [splitting, setSplitting] = useState(false);
  const engineRef = useRef(engine);
  // Bumped by every new run (and New Game): a bot run that finishes after
  // it has been superseded is discarded.
  const generation = useRef(0);

  const set = useCallback((s: EngineState) => {
    const prev = engineRef.current;
    engineRef.current = s;
    setEngine(s);
    // Only the tab that's playing keeps the match (src/tabLock.ts) and counts
    // a finished hand toward the daily streak.
    if (isActiveTab()) {
      saveTable(s);
      if (finishesHand(prev.phase, s.phase)) countFinishedHand();
    }
  }, []);

  // The table goes away (another tab took over): a bot run still going is
  // discarded.
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  // Show `start`, then let the bots play until the human is up again,
  // showing each move as it comes in.
  const run = useCallback(
    async (start: EngineState) => {
      const my = ++generation.current;
      const current = () => generation.current === my;
      set(start);
      setBusy(true);
      setEngineError(null);
      try {
        await advance(start, bots, {
          onState: (s) => current() && set(s),
          onThink: (t) => current() && setThinking(t),
          cancelled: () => !current(),
          minThinkMs: () => getSettings().minThinkSeconds * 1000,
          rebuys: () => getSettings().autoRebuy,
          onSplitting: (on) => current() && setSplitting(on),
          endHandAway,
        });
      } catch (err) {
        if (!current()) return;
        if (err instanceof AdvanceError) set(err.state);
        setEngineError(explain(err));
      }
      if (!current()) return;
      setThinking(null);
      setSplitting(false);
      setBusy(false);
    },
    [set],
  );

  const dealHand = useCallback(() => {
    const s = engineRef.current;
    if (busy || engineError || (s.phase !== "waiting" && s.phase !== "hand-over")) return;
    const next = startHand({ ...s, rebuys: getSettings().autoRebuy });
    if (next.phase === "betting") {
      bots.warm(next);
      loadEndHand();
    }
    void run(next);
  }, [busy, engineError, run]);

  const performAction = useCallback(
    (action: BetAction) => {
      const s = engineRef.current;
      if (busy || engineError || s.phase !== "betting" || !s.players[s.toAct]?.isHuman) return;
      void run(applyAction(s, fromBetAction(action, s)));
    },
    [busy, engineError, run],
  );

  // Ask the bots again from where they were stuck.
  const retry = useCallback(() => {
    if (busy) return;
    void run(engineRef.current);
  }, [busy, run]);

  const newGame = useCallback(() => {
    generation.current++;
    bots.newMatch();
    set(createTable());
    setBusy(false);
    setThinking(null);
    setSplitting(false);
    setEngineError(null);
  }, [set]);

  return {
    gameState: toGameState(engine),
    dealHand,
    performAction,
    newGame,
    retry,
    gameOver: engine.phase === "match-over",
    isProcessingBots: busy,
    thinking,
    splitting,
    engineError,
  };
}
