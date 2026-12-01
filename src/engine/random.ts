// The bots' engine: pick a uniform-random legal action.
//
// Contract: bestMove(state) -> an Action { type, amount? } for state.toAct.
// The caller only invokes it on a bot's turn (phase 'betting'). Any module
// with the same signature (sync or async) can replace this one; see
// hooks/useGameState.ts.
//
// "Random" here means: choose uniformly among the legal action *types*, and for
// a bet/raise choose a uniform-random legal raise-to amount (anything from the
// minimum raise up to all-in, so the bots overbet and shove a lot).

import { legalActions } from "./game";
import type { EngineState, Action } from "./game";

export function bestMove(state: EngineState): Action {
  const legal = legalActions(state);
  if (!legal) return { type: "check" };

  const type = legal.actions[Math.floor(Math.random() * legal.actions.length)];
  if (type === "bet" || type === "raise") {
    const { minRaiseTo, maxRaiseTo } = legal;
    const to = minRaiseTo + Math.floor(Math.random() * (maxRaiseTo - minRaiseTo + 1));
    return { type, amount: to };
  }
  return { type };
}
