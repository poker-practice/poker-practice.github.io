// Live solving (the 6-max engine's `live` module): when the pot has been
// just the bot and the human since the street began, the bot's decision is
// solved on the spot by the WebAssembly solver (solver/), from both players'
// ranges as the hand was played. On the flop the solver asks a neural net
// (solver/nets/flop.bin) what the hands are worth when the turn card comes;
// with more chips left than the net has seen, the table plays the flop.
import type { EngineState } from '../engine/game';
import { DECK, HANDS } from './cards';
import { stateAtStreet, streetStart, twoLeft, type View } from './replay';
import { tableRanges, type TableData } from './table';

// As on the box.
export const RIVER_ITERATIONS = 400;
export const TURN_ITERATIONS = 150;
export const FLOP_ITERATIONS = 240;
/** The most chips left at the start of a flop solved live, in pots
 *  (`MAX_DEPTH` in solver/src/flop_solver.rs). */
const MAX_FLOP_DEPTH = 45;

/** The two seats if the decision is solved live, else null. */
export function liveSeats(v: View, s: EngineState): [number, number] | null {
  if (s.street === 'preflop') return null;
  if (v.human === null || v.human === v.bot) return null;
  const seats = twoLeft(s);
  if (!seats || !seats.includes(v.bot) || !seats.includes(v.human)) return null;
  try {
    const start = stateAtStreet(v, streetStart(s.actions, s.street), s.street);
    const at = twoLeft(start);
    if (s.street === 'flop') {
      const pot = start.players.reduce((sum, p) => sum + p.commit, 0);
      if (Math.min(...seats.map((i) => start.players[i].stack)) > MAX_FLOP_DEPTH * pot) return null;
    }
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
  /** Only measured for a river. */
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
  set_net(file: number, len: number): number;
  start(json: number, len: number, ranges: number): number;
  run(iterations: number): number;
  finish(): number;
  ranges_so_far(json: number, len: number): number;
  out_len(): number;
}

/** The WebAssembly solver (one instance; it keeps the hand's solves). */
export class LiveSolver {
  private x: SolverExports;
  /** `net`: the flop net's file (solver/nets/flop.bin). */
  constructor(instance: WebAssembly.Instance, net: Uint8Array) {
    this.x = instance.exports as unknown as SolverExports;
    const at = this.x.alloc(net.length);
    new Uint8Array(this.x.memory.buffer, at, net.length).set(net);
    const { error } = this.read(this.x.set_net(at, net.length));
    this.x.dealloc(at, net.length);
    if (error) throw new Error(error);
  }

  /** Solve the bot's river decision. */
  river(v: View, ranges: Ranges, iterations = RIVER_ITERATIONS): LiveAnswer {
    return this.send(v, iterations, (json, len) => this.withRanges(ranges, (r) => this.read(this.x.solve(json, len, r))));
  }

  /** Start on the bot's flop or turn decision, in place of any other still being
   *  solved. No options yet, only the error if it can't be solved. */
  start(v: View, ranges: Ranges): LiveAnswer {
    return this.send(v, 0, (json, len) => this.withRanges(ranges, (r) => this.read(this.x.start(json, len, r))));
  }

  /** Run the solve some more. */
  run(iterations: number): void {
    this.x.run(iterations);
  }

  /** The flop or turn solve's answer, as it stands. The solver keeps the solve for
   *  the rest of the hand. */
  finish(): LiveAnswer {
    return this.read(this.x.finish());
  }

  /** Both players' ranges for the turn or river of a hand whose street before
   *  was solved live, as the solves played it; null if it wasn't. */
  rangesSoFar(v: View): Ranges | null {
    return this.send(v, 0, (json, len) => {
      const at = this.x.ranges_so_far(json, len);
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

/** Solve the bot's flop or turn decision a little at a time (a flop's
 *  iterations are quick), with a `pause` in between. */
export async function solveInParts(solver: LiveSolver, v: View, ranges: Ranges, pause: () => Promise<void>): Promise<LiveAnswer> {
  const started = solver.start(v, ranges);
  if (started.error) return started;
  const [iterations, step] = v.board.length === 3 ? [FLOP_ITERATIONS, 12] : [TURN_ITERATIONS, 1];
  for (let i = 0; i < iterations; i += step) {
    if (i > 0) await pause();
    solver.run(step);
  }
  return solver.finish();
}

/** Both players' ranges at the start of the street being played, as the
 *  table would have played the hand so far. */
export async function liveRanges(v: View, s: EngineState, seats: [number, number], data: TableData): Promise<Ranges> {
  const r = await tableRanges(v, streetStart(s.actions, s.street), seats, data);
  const q = seats.indexOf(v.bot);
  return { bot: r[q], human: r[1 - q] };
}
