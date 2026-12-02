// The WebAssembly solver gives the native build's answers (within 1e-6) on
// a few river spots, and how long a solve takes under Node.
// Usage: node tests-wasm/check.mjs <river_solver.wasm> <native example binary>
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [wasmPath, nativeBin] = process.argv.slice(2);
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath));
const x = instance.exports;
const H = 1326;

function solveWasm(json, ranges) {
  const req = new TextEncoder().encode(json);
  const jp = x.alloc(req.length);
  new Uint8Array(x.memory.buffer, jp, req.length).set(req);
  const rp = x.alloc(ranges.byteLength);
  new Float32Array(x.memory.buffer, rp, ranges.length).set(ranges);
  const out = x.solve(jp, req.length, rp);
  const text = new TextDecoder().decode(new Uint8Array(x.memory.buffer, out, x.out_len()));
  x.dealloc(jp, req.length);
  x.dealloc(rp, ranges.byteLength);
  return JSON.parse(text);
}

// Everyone folds to the blinds, who check it down to the river: SB (seat 1)
// acts first there, BB (seat 2) is the human.
const prefix = [
  { seat: 3, type: 'fold', to: 0 }, { seat: 4, type: 'fold', to: 0 }, { seat: 5, type: 'fold', to: 0 },
  { seat: 0, type: 'fold', to: 0 }, { seat: 1, type: 'call', to: 2 }, { seat: 2, type: 'check', to: 2 },
  { seat: 1, type: 'check', to: 0 }, { seat: 2, type: 'check', to: 0 },
  { seat: 1, type: 'check', to: 0 }, { seat: 2, type: 'check', to: 0 },
];
const spot = (stack, river, hole, bot) => ({
  seed: '12345678901234567890', iterations: 400, bot, button: 0, stacks: [stack, stack, stack, stack, stack, stack],
  hole, board: ['2c', '7h', '9s', 'Jd', '3c'], actions: [...prefix, ...river], human: bot === 1 ? 2 : 1,
});
const spots = [
  spot(200, [], ['Ah', 'Kd'], 1),
  spot(400, [], ['9h', '9d'], 1),
  spot(200, [{ seat: 1, type: 'check', to: 0 }], ['Qs', '10s'], 2),
  spot(200, [{ seat: 1, type: 'bet', to: 3 }], ['8c', '8d'], 2),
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
const dir = mkdtempSync(join(tmpdir(), 'river-'));
let worst = 0;
for (const [i, s] of spots.entries()) {
  const ranges = new Float32Array(2 * H).map(() => (rand() < 0.3 ? 0 : rand()));
  ranges[holeIndex(s.hole)] = 0.5; // the bot's hand is in its range
  const json = JSON.stringify(s);
  const t0 = performance.now();
  const w = solveWasm(json, ranges);
  const ms = performance.now() - t0;
  const rf = join(dir, 'ranges.bin');
  writeFileSync(rf, Buffer.from(ranges.buffer));
  const n = JSON.parse(execFileSync(nativeBin, [rf], { input: json }).toString());
  if (w.error || n.error) {
    // The bot's hand may be out of its random range: both must say so.
    if (w.error !== n.error) throw new Error(`spot ${i}: wasm ${w.error} vs native ${n.error}`);
    console.log(`spot ${i}: both refuse (${w.error})`);
    continue;
  }
  if (w.options.length !== n.options.length || w.decisionNodes !== n.decisionNodes) throw new Error(`spot ${i}: trees differ`);
  for (const [k, o] of w.options.entries()) {
    if (o.type !== n.options[k].type || o.amount !== n.options[k].amount) throw new Error(`spot ${i}: option ${k} differs`);
    worst = Math.max(worst, Math.abs(o.prob - n.options[k].prob));
  }
  console.log(`spot ${i}: ${ms.toFixed(0)} ms in wasm, ${w.decisionNodes} nodes, ` +
    w.options.map((o) => `${o.type}${o.amount ?? ''} ${(o.prob * 100).toFixed(1)}%`).join(', '));
}
console.log(`largest difference from native: ${worst}`);
if (worst > 1e-6) process.exit(1);
