// The WebAssembly solver gives the native build's answers (within 1e-6) on
// a few spots of each street, a flop or turn run in parts gives the same as in one
// call and hands its ranges on to the next street, and how long a solve takes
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

const net = readFileSync(new URL('../nets/flop.bin', import.meta.url));
{
  const at = x.alloc(net.length);
  new Uint8Array(x.memory.buffer, at, net.length).set(net);
  const p = x.set_net(at, net.length);
  const { error } = JSON.parse(new TextDecoder().decode(new Uint8Array(x.memory.buffer, p, x.out_len())));
  if (error) throw new Error(error);
  x.dealloc(at, net.length);
}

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

// The same flop or turn in parts, as the app runs it.
function solveInParts(json, ranges, iterations) {
  const started = withBuffers(json, ranges, (j, n, r) => read(x.start(j, n, r)));
  if (started.error) return started;
  while (x.run(7) < iterations - 7);
  const left = iterations - x.run(0);
  if (x.run(left) !== iterations) throw new Error('the iterations are miscounted');
  return read(x.finish());
}

// Everyone folds to the blinds, who check it down: SB (seat 1) acts first,
// BB (seat 2) is the human (or the other way round).
const check = (seat) => ({ seat, type: 'check', to: 0 });
const preflop = [
  { seat: 3, type: 'fold', to: 0 }, { seat: 4, type: 'fold', to: 0 }, { seat: 5, type: 'fold', to: 0 },
  { seat: 0, type: 'fold', to: 0 }, { seat: 1, type: 'call', to: 2 }, { seat: 2, type: 'check', to: 2 },
];
const board = ['2c', '7h', '9s', 'Jd', '3c'];
const ITERATIONS = { flop: 240, turn: 40, river: 400 };
const streets = ['flop', 'turn', 'river'];
const spot = (street, stacks, actions, hole, bot) => ({
  seed: '12345678901234567890', iterations: ITERATIONS[street], bot, button: 0, stacks, hole,
  board: board.slice(0, 3 + streets.indexOf(street)),
  actions: [...preflop, ...Array(streets.indexOf(street)).fill([check(1), check(2)]).flat(), ...actions],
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
  spot('flop', even(100), [], ['Ah', 'Kd'], 1),
  spot('flop', [200, 60, 25, 200, 200, 200], [], ['9h', '9d'], 1),
  spot('flop', even(150), [{ seat: 1, type: 'bet', to: 5 }], ['8c', '8d'], 2),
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
  const street = streets[s.board.length - 3];
  const parts = street !== 'river';
  const ranges = new Float32Array(2 * H).map(() => (rand() < (street === 'turn' ? 0.8 : 0.3) ? 0 : rand()));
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
  if (parts) {
    const p = solveInParts(json, ranges, s.iterations);
    if (JSON.stringify(p) !== JSON.stringify(w)) throw new Error(`spot ${i}: in parts ${JSON.stringify(p)}, in one call ${JSON.stringify(w)}`);
  }
  // The bot checks first and the human checks behind: the next street's ranges.
  if (parts && w.options[0].type === 'check' && s.bot === 1) {
    const next = JSON.stringify({ ...s, board: board.slice(0, s.board.length + 1), actions: [...s.actions, check(1), check(2)] });
    const at = withBuffers(next, ranges, (j, n) => x.ranges_so_far(j, n));
    if (!at) throw new Error(`spot ${i}: no ranges for the next street`);
    const weight = new Float32Array(x.memory.buffer, at, 2 * H)[own];
    if (Math.abs(weight - 0.5 * w.options[0].prob) > 1e-6) throw new Error(`spot ${i}: the bot's hand weighs ${weight} on the next street`);
  }
  console.log(`spot ${i} (${street}): ${ms.toFixed(0)} ms in wasm, ${w.decisionNodes} nodes, ${w.iterations} iterations, ` +
    w.options.map((o) => `${o.type}${o.amount ?? ''} ${(o.prob * 100).toFixed(1)}%`).join(', '));
}
console.log(`largest difference from native: ${worst}`);
if (worst > 1e-6) process.exit(1);
