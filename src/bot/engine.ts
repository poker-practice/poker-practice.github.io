// A bot's decision, as the 6-max engine makes it (`Engine::decide`): solved
// live on the river, and on the turn if the player has turned that on, when
// the pot has been just the bot and the human since the street began;
// otherwise (or if the solve fails) from the table.
import type { Action } from '../engine/game';
import { handIndex } from './cards';
import { liveRanges, liveSeats, solveTurn, type LiveAnswer, type LiveSolver, type Ranges } from './live';
import { replay, type View } from './replay';
import { sample, tableDecide, type Debug, type TableData } from './table';

export interface BotMove {
  action: Action;
  /** Solved live (else from the table). */
  live: boolean;
  debug: Debug | { live: LiveAnswer };
  /** Why a live decision was played from the table instead. */
  liveError?: string;
}

/** Errors reading the data: the bot can't move (shown to the player). */
export class DataError extends Error {
  readonly kind: 'offline' | 'unreachable' | 'missing' | 'corrupt';
  constructor(kind: DataError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface Solvers {
  /** The solver, made on first use (and again after a crash). */
  get(): Promise<LiveSolver>;
  /** Forget a crashed solver. */
  reset(): void;
}

export interface DecideOptions {
  /** Turn decisions are solved live too. */
  liveTurn?: boolean;
  /** Runs between the iterations of a turn solve, to let other work in. */
  pause?: () => Promise<void>;
  random?: () => number;
}

export async function decide(v: View, data: TableData, solvers: Solvers, options: DecideOptions = {}): Promise<BotMove> {
  const { liveTurn = false, pause = async () => {}, random = Math.random } = options;
  const s = replay(v);
  const seats = liveSeats(v, s, liveTurn);
  let liveError: string | undefined;
  if (seats) {
    try {
      const solver = await solvers.get();
      const played = s.street === 'river' ? solver.rangesAfterTurn(v) : null;
      const ranges = withOwnHand(v, played ?? (await liveRanges(v, s, seats, data)));
      const a = s.street === 'turn' ? await solveTurn(solver, v, ranges, pause) : solver.river(v, ranges);
      if (!a.error) {
        const dist = a.options.map((o) => [{ type: o.type, ...(o.amount === undefined ? {} : { amount: o.amount }) } as Action, o.prob] as [Action, number]);
        return { action: sample(dist, random()), live: true, debug: { live: a } };
      }
      liveError = a.error;
    } catch (e) {
      if (e instanceof DataError) throw e;
      // A trap in the solver: start a fresh one next time; play the table now.
      if (e instanceof WebAssembly.RuntimeError) solvers.reset();
      liveError = e instanceof Error ? e.message : String(e);
    }
  }
  const d = await tableDecide(v, s, data, random);
  return { action: d.action, live: false, debug: d.debug, liveError };
}

/** The bot's own hand always counts in its range, if only a little: with no
 *  weight the solver would have no strategy for it. The table can rule a hand
 *  out when the turn was solved live and the solve is gone (or didn't make
 *  every decision), because the table plays the turn differently. */
function withOwnHand(v: View, ranges: Ranges): Ranges {
  const own = handIndex(v.hole[0], v.hole[1]);
  ranges.bot[own] ||= ranges.bot.reduce((a, b) => Math.max(a, b), 0) * 1e-6;
  return ranges;
}
