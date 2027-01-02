// Live solving (the 6-max engine's `live` module): the bot's decision is
// solved on the spot by the WebAssembly solver (solver/), from the ranges that
// every player has as the hand was played. River decisions are when up to four
// players saw the river; flop and turn decisions, which take longer, when only
// the bot and the human saw the street. On the flop the solver asks a neural net
// (solver/nets/flop.bin) what the hands are worth when the turn card comes; with
// more chips left than the net has seen, the table plays the flop.
import type { EngineState } from '../engine/game';
import { DECK, HANDS } from './cards';
import { inHand, stateAtStreet, streetStart, type View } from './replay';
import { tableRanges, type TableData } from './table';

// As on the box.
export const RIVER_ITERATIONS = 400;
export const TURN_ITERATIONS = 150;
export const FLOP_ITERATIONS = 240;
/** The most chips left at the start of a flop solved live, in pots
 *  (`MAX_DEPTH` in solver/src/flop_solver.rs). */
const MAX_FLOP_DEPTH = 45;
/** For a river with three or more players: each takes far longer, and more
 *  would gain next to nothing (after these, 0.1 to 0.2% of the pot is left). */
export const MULTIWAY_ITERATIONS = 200;
/** The solver takes up to six, but each one more takes it many times as long:
 *  four a few seconds, five most of a minute. */
export const MAX_RIVER_PLAYERS = 4;

/** The seats in the hand since the street began if the decision is solved
 *  live, else null. */
export function liveSeats(v: View, s: EngineState): number[] | null {
  const most = s.street === 'river' ? MAX_RIVER_PLAYERS : s.street === 'preflop' ? 0 : 2;
  if (most === 0 || v.human === null || v.human === v.bot) return null;
  try {
    const start = stateAtStreet(v, streetStart(s.actions, s.street), s.street);
    const seats = inHand(start);
    if (s.street === 'flop') {
      const pot = start.players.reduce((sum, p) => sum + p.commit, 0);
      if (Math.min(...seats.map((i) => start.players[i].stack)) > MAX_FLOP_DEPTH * pot) return null;
    }
    return seats.length <= most && seats.includes(v.bot) && seats.includes(v.human) ? seats : null;
  } catch {
    return null;
  }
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
  set_net(file: number, len: number): number;
  start(json: number, len: number, ranges: number, players: number): number;
  run(iterations: number): number;
  finish(): number;
  ranges_so_far(json: number, len: number): number;
  out_len(): number;
}

/** The WebAssembly solver (one instance; it keeps the hand's solves). */
export class LiveSolver {
  private x: SolverExports;
  /** The decisions started so far. */
  private started = 0;
  /** `net`: the flop net's file (solver/nets/flop.bin). */
  constructor(instance: WebAssembly.Instance, net: Uint8Array) {
    this.x = instance.exports as unknown as SolverExports;
    const at = this.x.alloc(net.length);
    new Uint8Array(this.x.memory.buffer, at, net.length).set(net);
    const { error } = this.read(this.x.set_net(at, net.length));
    this.x.dealloc(at, net.length);
    if (error) throw new Error(error);
  }

  /** Solve the bot's decision, with a `pause` now and then. `ranges`: the
   *  weight on every hand at the start of the street, for each of the
   *  `liveSeats`. (If another decision comes in, that one takes its place.) */
  async solve(v: View, ranges: readonly Float32Array[], pause: () => Promise<void>): Promise<LiveAnswer> {
    // Between pauses, as many iterations as take a moment.
    const [iterations, part] = v.board.length === 3 ? [FLOP_ITERATIONS, 12] : v.board.length === 4 ? [TURN_ITERATIONS, 1] : [ranges.length > 2 ? MULTIWAY_ITERATIONS : RIVER_ITERATIONS, 10];
    const begun = this.start(v, ranges, iterations);
    if (begun.error) return begun;
    const mine = this.started;
    while (this.run(part) > 0) {
      await pause();
      if (this.started !== mine) throw new Error('another decision came in');
    }
    return this.finish();
  }

  /** Start on the bot's decision. No options yet, only the error if it can't
   *  be solved. */
  start(v: View, ranges: readonly Float32Array[], iterations: number): LiveAnswer {
    this.started++;
    return this.send(v, iterations, (json, len) => this.withRanges(ranges, (r) => this.read(this.x.start(json, len, r, ranges.length))));
  }

  /** Run the solve some more; returns the iterations it still has to run.
   *  (None, when the hand's last solve has this decision too.) */
  run(iterations: number): number {
    return this.x.run(iterations);
  }

  /** The solve's answer, as it stands. The solver keeps the solve for the
   *  rest of the hand. */
  finish(): LiveAnswer {
    return this.read(this.x.finish());
  }

  /** The ranges for the turn or river of a hand whose street before was solved
   *  live, as the solves played it; null if it wasn't. */
  rangesSoFar(v: View): Float32Array[] | null {
    return this.send(v, 0, (json, len) => {
      const at = this.x.ranges_so_far(json, len);
      if (!at) return null;
      const r = new Float32Array(this.x.memory.buffer, at, 2 * HANDS);
      return [r.slice(0, HANDS), r.slice(HANDS)];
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

  private withRanges<T>(ranges: readonly Float32Array[], f: (at: number) => T): T {
    const size = ranges.length * HANDS * 4;
    const at = this.x.alloc(size);
    try {
      const r = new Float32Array(this.x.memory.buffer, at, ranges.length * HANDS);
      ranges.forEach((w, q) => r.set(w, q * HANDS));
      return f(at);
    } finally {
      this.x.dealloc(at, size);
    }
  }

  private read(at: number): LiveAnswer {
    return JSON.parse(new TextDecoder().decode(new Uint8Array(this.x.memory.buffer, at, this.x.out_len()))) as LiveAnswer;
  }
}

/** The ranges of `seats` at the start of the street being played, as the table
 *  would have played the hand so far. */
export function liveRanges(v: View, s: EngineState, seats: readonly number[], data: TableData): Promise<Float32Array[]> {
  return tableRanges(v, streetStart(s.actions, s.street), seats, data);
}
