// A bot's decision, as the 6-max engine makes it (`Engine::decide`): solved
// live on the river when the pot has been just the bot and the human since
// the river began, otherwise (or if the solve fails) from the table.
import type { Action } from '../engine/game';
import { liveRanges, liveSeats, RiverSolver, type LiveAnswer } from './live';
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
  get(): Promise<RiverSolver>;
  /** Forget a crashed solver. */
  reset(): void;
}

export async function decide(v: View, data: TableData, solvers: Solvers, random: () => number = Math.random): Promise<BotMove> {
  const s = replay(v);
  const seats = liveSeats(v, s);
  let liveError: string | undefined;
  if (seats) {
    try {
      const r = await liveRanges(v, s, seats, data);
      const a = (await solvers.get()).solve(v, r.bot, r.human);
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
