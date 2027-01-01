// Live solving (the 6-max engine's `live` module): when the pot has been
// just the bot and the human since the street began, the bot's decision is
// solved on the spot by the WebAssembly solver (solver/), from both players'
// ranges as the hand was played. River decisions always are; turn decisions,
// which take a few seconds, when the player has turned that on.
import type { EngineState } from '../engine/game';
import { DECK, HANDS } from './cards';
import { stateAtStreet, streetStart, twoLeft, type View } from './replay';
import { tableRanges, type TableData } from './table';

// As on the box.
export const RIVER_ITERATIONS = 400;
export const TURN_ITERATIONS = 150;

/** The two seats if the decision is solved live, else null. `turn`: turn
 *  decisions are too. */
export function liveSeats(v: View, s: EngineState, turn = false): [number, number] | null {
  if (s.street !== 'river' && !(turn && s.street === 'turn')) return null;
  if (v.human === null || v.human === v.bot) return null;
  const seats = twoLeft(s);
  if (!seats || !seats.includes(v.bot) || !seats.includes(v.human)) return null;
  try {
    const start = stateAtStreet(v, streetStart(s.actions, s.street), s.street);
    const at = twoLeft(start);
    return at && at[0] === seats[0] && at[1] === seats[1] ? seats : null;
  } catch {
    return null;
  }
}

/** Both players' weight on every hand at the start of a street. */
export interface Ranges {
  bot: Float32Array;
  human: Float32Array;
}

/** The solver's answer for the bot's hand. */
export interface LiveAnswer {
  error?: string;
  options: { type: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin'; amount?: number; prob: number }[];
  solves: number;
  iterations: number;
  decisionNodes: number;
  /** Not measured for a turn. */
  exploitabilityPct?: number;
  botRange: number;
  oppRange: number;
  emptyGuess: boolean;
  dead: number;
}

interface SolverExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  solve(json: number, len: number, ranges: number): number;
  turn_start(json: number, len: number, ranges: number): number;
  turn_run(iterations: number): number;
  turn_finish(): number;
  ranges_after_turn(json: number, len: number): number;
  out_len(): number;
}

/** The WebAssembly solver (one instance; it keeps the hand's solves). */
export class LiveSolver {
  private x: SolverExports;
  constructor(instance: WebAssembly.Instance) {
    this.x = instance.exports as unknown as SolverExports;
  }

  /** Solve the bot's river decision. */
  river(v: View, ranges: Ranges, iterations = RIVER_ITERATIONS): LiveAnswer {
    return this.send(v, iterations, (json, len) => this.withRanges(ranges, (r) => this.read(this.x.solve(json, len, r))));
  }

  /** Start on the bot's turn decision, in place of any other still being
   *  solved. No options yet, only the error if it can't be solved. */
  startTurn(v: View, ranges: Ranges): LiveAnswer {
    return this.send(v, 0, (json, len) => this.withRanges(ranges, (r) => this.read(this.x.turn_start(json, len, r))));
  }

  /** Run the turn solve some more. */
  runTurn(iterations: number): void {
    this.x.turn_run(iterations);
  }

  /** The turn solve's answer, as it stands. The solver keeps the solve for
   *  the rest of the hand. */
  finishTurn(): LiveAnswer {
    return this.read(this.x.turn_finish());
  }

  /** Both players' ranges for the river of a hand whose turn was solved
   *  live, as the solves played it; null if it wasn't. */
  rangesAfterTurn(v: View): Ranges | null {
    return this.send(v, 0, (json, len) => {
      const at = this.x.ranges_after_turn(json, len);
      if (!at) return null;
      const r = new Float32Array(this.x.memory.buffer, at, 2 * HANDS);
      return { bot: r.slice(0, HANDS), human: r.slice(HANDS) };
    });
  }

  private send<T>(v: View, iterations: number, f: (json: number, len: number) => T): T {
    const req = new TextEncoder().encode(
      JSON.stringify({
        seed: v.seed.toString(),
        iterations,
        bot: v.bot,
        button: v.button,
        stacks: v.stacks,
        hole: v.hole.map((c) => DECK[c].id),
        board: v.board.map((c) => DECK[c].id),
        actions: v.actions,
        human: v.human,
      }),
    );
    const at = this.x.alloc(req.length);
    try {
      new Uint8Array(this.x.memory.buffer, at, req.length).set(req);
      return f(at, req.length);
    } finally {
      this.x.dealloc(at, req.length);
    }
  }

  private withRanges<T>(ranges: Ranges, f: (at: number) => T): T {
    const at = this.x.alloc(2 * HANDS * 4);
    try {
      const r = new Float32Array(this.x.memory.buffer, at, 2 * HANDS);
      r.set(ranges.bot, 0);
      r.set(ranges.human, HANDS);
      return f(at);
    } finally {
      this.x.dealloc(at, 2 * HANDS * 4);
    }
  }

  private read(at: number): LiveAnswer {
    return JSON.parse(new TextDecoder().decode(new Uint8Array(this.x.memory.buffer, at, this.x.out_len()))) as LiveAnswer;
  }
}

/** Solve the bot's turn decision an iteration at a time, with a `pause` in
 *  between. */
export async function solveTurn(solver: LiveSolver, v: View, ranges: Ranges, pause: () => Promise<void>): Promise<LiveAnswer> {
  const started = solver.startTurn(v, ranges);
  if (started.error) return started;
  for (let i = 0; i < TURN_ITERATIONS; i++) {
    if (i > 0) await pause();
    solver.runTurn(1);
  }
  return solver.finishTurn();
}

/** Both players' ranges at the start of the street being played, as the
 *  table would have played the hand so far. */
export async function liveRanges(v: View, s: EngineState, seats: [number, number], data: TableData): Promise<Ranges> {
  const r = await tableRanges(v, streetStart(s.actions, s.street), seats, data);
  const q = seats.indexOf(v.bot);
  return { bot: r[q], human: r[1 - q] };
}
