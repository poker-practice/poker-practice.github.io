// The WebAssembly solver gives the native build's answers (within 1e-6) on
// a few turn and river spots, a turn run in parts gives the same as in one
// call and hands its ranges on to the river, and how long a solve takes
// under Node.
// Usage: node tests-wasm/check.mjs <live_solver.wasm> <native example binary>
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [wasmPath, nativeBin] = process.argv.slice(2);
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath));
const x = instance.exports;
const H = 1326;

// Calls `f` with the request's buffers (JSON address and length, ranges).
function withBuffers(json, ranges, f) {
  const req = new TextEncoder().encode(json);
  const jp = x.alloc(req.length);
  new Uint8Array(x.memory.buffer, jp, req.length).set(req);
  const rp = x.alloc(ranges.byteLength);
  new Float32Array(x.memory.buffer, rp, ranges.length).set(ranges);
  const out = f(jp, req.length, rp);
  x.dealloc(jp, req.length);
  x.dealloc(rp, ranges.byteLength);
  return out;
}
const read = (p) => JSON.parse(new TextDecoder().decode(new Uint8Array(x.memory.buffer, p, x.out_len())));
const solveWasm = (json, ranges) => withBuffers(json, ranges, (j, n, r) => read(x.solve(j, n, r)));

// The same turn in parts, as the app runs it.
function solveInParts(json, ranges, iterations) {
  const started = withBuffers(json, ranges, (j, n, r) => read(x.turn_start(j, n, r)));
  if (started.error) return started;
  while (x.turn_run(7) < iterations - 7);
  const left = iterations - x.turn_run(0);
  if (x.turn_run(left) !== iterations) throw new Error('the iterations are miscounted');
  return read(x.turn_finish());
}

// Everyone folds to the blinds, who check it down: SB (seat 1) acts first,
// BB (seat 2) is the human (or the other way round).
const check = (seat) => ({ seat, type: 'check', to: 0 });
const preflop = [
  { seat: 3, type: 'fold', to: 0 }, { seat: 4, type: 'fold', to: 0 }, { seat: 5, type: 'fold', to: 0 },
  { seat: 0, type: 'fold', to: 0 }, { seat: 1, type: 'call', to: 2 }, { seat: 2, type: 'check', to: 2 },
];
const board = ['2c', '7h', '9s', 'Jd', '3c'];
const spot = (street, stacks, actions, hole, bot) => ({
  seed: '12345678901234567890', iterations: street === 'turn' ? 40 : 400, bot, button: 0, stacks, hole,
  board: board.slice(0, street === 'turn' ? 4 : 5),
  actions: [...preflop, check(1), check(2), ...(street === 'turn' ? [] : [check(1), check(2)]), ...actions],
  human: bot === 1 ? 2 : 1,
});
const even = (stack) => Array(6).fill(stack);
const spots = [
  spot('river', even(200), [], ['Ah', 'Kd'], 1),
  spot('river', even(400), [], ['9h', '9d'], 1),
  spot('river', even(200), [check(1)], ['Qs', '10s'], 2),
  spot('river', even(200), [{ seat: 1, type: 'bet', to: 3 }], ['8c', '8d'], 2),
  spot('turn', even(200), [], ['Ah', 'Kd'], 1),
  spot('turn', [200, 60, 25, 200, 200, 200], [], ['9h', '9d'], 1),
  spot('turn', even(200), [{ seat: 1, type: 'bet', to: 3 }], ['8c', '8d'], 2),
];

// Card ids as the solver numbers them (suit·13 + rank − 2, suits c d h s),
// and a hand's index: C(hi, 2) + lo.
const card = (id) => 'cdhs'.indexOf(id.at(-1)) * 13 + ({ J: 11, Q: 12, K: 13, A: 14 }[id.slice(0, -1)] ?? +id.slice(0, -1)) - 2;
const holeIndex = ([a, b]) => {
  const [lo, hi] = [card(a), card(b)].sort((p, q) => p - q);
  return (hi * (hi - 1)) / 2 + lo;
};

let seed = 1;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const dir = mkdtempSync(join(tmpdir(), 'live-'));
let worst = 0;
for (const [i, s] of spots.entries()) {
  const turn = s.board.length === 4;
  const ranges = new Float32Array(2 * H).map(() => (rand() < (turn ? 0.8 : 0.3) ? 0 : rand()));
  const own = holeIndex(s.hole);
  ranges[own] = 0.5; // the bot's hand is in its range
  const json = JSON.stringify(s);
  const t0 = performance.now();
  const w = solveWasm(json, ranges);
  const ms = performance.now() - t0;
  const rf = join(dir, 'ranges.bin');
  writeFileSync(rf, Buffer.from(ranges.buffer));
  const n = JSON.parse(execFileSync(nativeBin, [rf], { input: json }).toString());
  if (w.error || n.error) throw new Error(`spot ${i}: wasm ${w.error}, native ${n.error}`);
  if (w.options.length !== n.options.length || w.decisionNodes !== n.decisionNodes) throw new Error(`spot ${i}: trees differ`);
  for (const [k, o] of w.options.entries()) {
    if (o.type !== n.options[k].type || o.amount !== n.options[k].amount) throw new Error(`spot ${i}: option ${k} differs`);
    worst = Math.max(worst, Math.abs(o.prob - n.options[k].prob));
  }
  if (turn) {
    const p = solveInParts(json, ranges, s.iterations);
    if (JSON.stringify(p) !== JSON.stringify(w)) throw new Error(`spot ${i}: in parts ${JSON.stringify(p)}, in one call ${JSON.stringify(w)}`);
  }
  // The bot checks first and the human checks behind: the river's ranges.
  if (turn && w.options[0].type === 'check' && s.bot === 1) {
    const river = JSON.stringify({ ...s, board, actions: [...s.actions, check(1), check(2)] });
    const at = withBuffers(river, ranges, (j, n) => x.ranges_after_turn(j, n));
    if (!at) throw new Error(`spot ${i}: no ranges for the river`);
    const weight = new Float32Array(x.memory.buffer, at, 2 * H)[own];
    if (Math.abs(weight - 0.5 * w.options[0].prob) > 1e-6) throw new Error(`spot ${i}: the bot's hand weighs ${weight} on the river`);
  }
  console.log(`spot ${i} (${turn ? 'turn' : 'river'}): ${ms.toFixed(0)} ms in wasm, ${w.decisionNodes} nodes, ${w.iterations} iterations, ` +
    w.options.map((o) => `${o.type}${o.amount ?? ''} ${(o.prob * 100).toFixed(1)}%`).join(', '));
}
console.log(`largest difference from native: ${worst}`);
if (worst > 1e-6) process.exit(1);
