// Live river solving (the 6-max engine's `live` module, river only): when
// the pot has been just the bot and the human since the river began, the
// bot's river decisions are solved on the spot by the WebAssembly solver
// (solver/), from both players' ranges as the table would have played the
// hand (`tableRanges`). Turn decisions always come from the table here.
import type { EngineState } from '../engine/game';
import { DECK, HANDS } from './cards';
import { stateAtStreet, streetStart, twoLeft, type View } from './replay';
import { tableRanges, type TableData } from './table';

export const RIVER_ITERATIONS = 400;

/** The two seats if the decision is solved live, else null. */
export function liveSeats(v: View, s: EngineState): [number, number] | null {
  if (s.street !== 'river' || v.human === null || v.human === v.bot) return null;
  const seats = twoLeft(s);
  if (!seats || !seats.includes(v.bot) || !seats.includes(v.human)) return null;
  try {
    const start = stateAtStreet(v, streetStart(s.actions, 'river'), 'river');
    const at = twoLeft(start);
    return at && at[0] === seats[0] && at[1] === seats[1] ? seats : null;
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
  exploitabilityPct: number;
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
  out_len(): number;
}

/** The WebAssembly river solver (one instance; it keeps the hand's solves). */
export class RiverSolver {
  private x: SolverExports;
  constructor(instance: WebAssembly.Instance) {
    this.x = instance.exports as unknown as SolverExports;
  }

  /** Solve the bot's decision with the bot's and the human's root ranges. */
  solve(v: View, rangeBot: Float32Array, rangeHuman: Float32Array, iterations = RIVER_ITERATIONS): LiveAnswer {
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
    const x = this.x;
    const jp = x.alloc(req.length);
    const rp = x.alloc(2 * HANDS * 4);
    try {
      new Uint8Array(x.memory.buffer, jp, req.length).set(req);
      const r = new Float32Array(x.memory.buffer, rp, 2 * HANDS);
      r.set(rangeBot, 0);
      r.set(rangeHuman, HANDS);
      const out = x.solve(jp, req.length, rp);
      return JSON.parse(new TextDecoder().decode(new Uint8Array(x.memory.buffer, out, x.out_len()))) as LiveAnswer;
    } finally {
      x.dealloc(jp, req.length);
      x.dealloc(rp, 2 * HANDS * 4);
    }
  }
}

/** The root ranges of a live river solve, the bot's and the human's. */
export async function liveRanges(v: View, s: EngineState, seats: [number, number], data: TableData): Promise<{ bot: Float32Array; human: Float32Array }> {
  const r = await tableRanges(v, streetStart(s.actions, 'river'), seats, data);
  const q = seats.indexOf(v.bot);
  return { bot: r[q], human: r[1 - q] };
}
