// Running a hand forward through the bots' moves, showing each as it
// arrives. Kept apart from the React hook so it can be tested with a fake
// bot.
import { advanceStreet, applyAction } from "../engine/game";
import type { Action, EngineState } from "../engine/game";

// The bots' engine as advance() uses it (bot/client.ts in the app).
export interface Bot {
  bestMove(s: EngineState): Promise<Action>;
  // The move is solved live: its thinking bar shows at once.
  isLiveSolve(s: EngineState): boolean;
  // How long the move should take (ms): half the bar is left at this time.
  expectedMs(s: EngineState): number;
  // A street was dealt: start fetching what the bots will need.
  warm(s: EngineState): void;
}

// The bot whose move is pending: its seat, the bar's pace (ms to half) and
// an id per move (restarts the bar).
export interface Thinking {
  seat: number;
  ms: number;
  id: number;
}

// Thrown when a bot can't move; carries the state reached so far (e.g. a
// street dealt before the bot's decision) so the table shows where it stopped.
export class AdvanceError extends Error {
  readonly state: EngineState;
  readonly cause: unknown;
  constructor(message: string, state: EngineState, cause: unknown) {
    super(message);
    this.state = state;
    this.cause = cause;
  }
}

// A table move that's still pending after this long gets the bar.
export const BAR_DELAY_MS = 150;

export interface Hooks {
  // Every move and every dealt street.
  onState(s: EngineState): void;
  // A bar starts (or, with null, goes away where it is).
  onThink(t: Thinking | null): void;
  // Stop early (a newer run took over).
  cancelled(): boolean;
}

let thinkId = 0;

// Run the engine forward until a human decision is required or the hand or
// match ends. Bounded by a generous step cap purely as a runaway-loop
// backstop.
export async function advance(state: EngineState, bot: Bot, hooks: Hooks): Promise<EngineState> {
  let s = state;
  for (let step = 0; step < 10000 && !hooks.cancelled(); step++) {
    if (s.phase === "street-complete") {
      s = advanceStreet(s);
      hooks.onState(s);
      if (s.phase === "betting") bot.warm(s);
      continue;
    }
    if (s.phase === "betting") {
      const actor = s.players[s.toAct];
      if (actor && !actor.isHuman) {
        const expected = bot.expectedMs(s);
        const bar = (ms: number) => hooks.onThink({ seat: s.toAct, ms: Math.max(ms, 100), id: ++thinkId });
        let timer: ReturnType<typeof setTimeout> | null = null;
        let shown = false;
        if (bot.isLiveSolve(s)) {
          shown = true;
          bar(expected);
        } else {
          timer = setTimeout(() => {
            shown = true;
            bar(expected - BAR_DELAY_MS);
          }, BAR_DELAY_MS);
        }
        let action: Action;
        try {
          action = await bot.bestMove(s);
        } catch (err) {
          throw new AdvanceError(err instanceof Error ? err.message : String(err), s, err);
        } finally {
          if (timer) clearTimeout(timer);
          if (shown) hooks.onThink(null);
        }
        if (hooks.cancelled()) break;
        s = applyAction(s, action);
        hooks.onState(s);
        continue;
      }
    }
    break; // human to act, or hand-over / match-over / waiting
  }
  return s;
}
