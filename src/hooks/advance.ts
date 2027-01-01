// Running a hand forward through the bots' moves, showing each as it
// arrives. Kept apart from the React hook so it can be tested with a fake
// bot.
import { advanceStreet, applyAction, endHand, returnBets } from "../engine/game";
import type { Action, EngineState } from "../engine/game";

// The bots' engine as advance() uses it (bot/client.ts in the app).
export interface Bot {
  bestMove(s: EngineState): Promise<Action>;
  // The move is solved live: its thinking bar shows at once.
  isLiveSolve(s: EngineState): boolean;
  // A street was dealt: start fetching what the bots will need.
  warm(s: EngineState): void;
}

// The bot whose move is pending: its seat and an id per move (restarts the
// bar).
export interface Thinking {
  seat: number;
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

// With a minimum thinking time set, how long the last move of a street stays
// up before the next card, or before the showdown.
export const STREET_PAUSE_MS = 1000;

export interface Hooks {
  // Every move and every dealt street.
  onState(s: EngineState): void;
  // A bar starts (or, with null, goes away where it is).
  onThink(t: Thinking | null): void;
  // Stop early (a newer run took over).
  cancelled(): boolean;
  // The least time a bot takes to act (ms; 0: as soon as it has decided).
  // Asked again while waiting, so a change applies to the bot that's up.
  minThinkMs(): number;
  // Whether busted players rebuy before the next hand (EngineState.rebuys).
  // Asked as each street ends, so a change applies to the hand being played.
  rebuys(): boolean;
  // The human folded, and the pot is being split by equity: it takes a moment
  // (true), and then it's done (false).
  onSplitting(splitting: boolean): void;
  // endHand when it takes that moment (engine/endHandClient.ts in the app).
  endHandAway(s: EngineState): Promise<EngineState>;
}

let thinkId = 0;

// Wait until `ms()` has passed since `since`. It looks again every 100 ms, so
// a change of the setting or a newer run ends the wait.
async function hold(since: number, ms: () => number, cancelled: () => boolean): Promise<void> {
  for (;;) {
    const left = since + ms() - performance.now();
    if (left <= 0 || cancelled()) return;
    await new Promise((r) => setTimeout(r, Math.min(left, 100)));
  }
}

// The human folded, with the hand still to be decided.
const humanFolded = (s: EngineState) =>
  (s.phase === "betting" || s.phase === "street-complete") && s.players.some((p) => p.isHuman && p.status === "folded");

const playersIn = (s: EngineState) => s.players.filter((p) => p.status === "active" || p.status === "allin").length;

// Run the engine forward until a human decision is required or the hand or
// match ends. Once the human folds, the hand ends there: the bots don't play
// it out (endHand). Bounded by a generous step cap purely as a runaway-loop
// backstop.
export async function advance(state: EngineState, bot: Bot, hooks: Hooks): Promise<EngineState> {
  let s = state;
  if (humanFolded(s)) {
    s = { ...s, rebuys: hooks.rebuys() };
    const table = returnBets(s);
    if (s.street === "preflop" && playersIn(s) > 1 && table.pot > 0) {
      // A pot to split before the flop: over a million boards to count. The
      // table shows the bets back and the pot that's left until that's done.
      hooks.onState(table);
      hooks.onSplitting(true);
      s = await hooks.endHandAway(s);
      if (hooks.cancelled()) return s;
      hooks.onSplitting(false);
    } else {
      s = endHand(s);
    }
    hooks.onState(s);
    return s;
  }
  const pauseMs = () => (hooks.minThinkMs() > 0 ? STREET_PAUSE_MS : 0);
  for (let step = 0; step < 10000 && !hooks.cancelled(); step++) {
    if (s.phase === "street-complete") {
      // With no pause, go straight on: even an await that doesn't wait could
      // draw a frame in between. (With everyone else folded, the last move
      // stays up beside the result.)
      if (pauseMs() > 0 && playersIn(s) > 1) {
        await hold(performance.now(), pauseMs, hooks.cancelled);
        if (hooks.cancelled()) break;
      }
      s = advanceStreet({ ...s, rebuys: hooks.rebuys() });
      hooks.onState(s);
      if (s.phase === "betting") bot.warm(s);
      continue;
    }
    if (s.phase === "betting") {
      const actor = s.players[s.toAct];
      if (actor && !actor.isHuman) {
        const since = performance.now();
        let timer: ReturnType<typeof setTimeout> | null = null;
        let shown = false;
        const bar = () => {
          shown = true;
          hooks.onThink({ seat: s.toAct, id: ++thinkId });
        };
        if (bot.isLiveSolve(s)) bar();
        else timer = setTimeout(bar, BAR_DELAY_MS);
        let action: Action;
        try {
          action = await bot.bestMove(s);
          if (hooks.minThinkMs() > 0) await hold(since, hooks.minThinkMs, hooks.cancelled);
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
