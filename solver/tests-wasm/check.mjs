// The WebAssembly solver gives the native build's answers (within 1e-6) on a
// few flops and turns and on rivers of two to six players, a solve run in parts gives the
// same as in one go, a flop or turn hands its ranges on to the next street, and how long a
// solve takes under Node.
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

// Solve it `part` iterations at a time.
function solve(json, ranges, part) {
  const started = withBuffers(json, ranges, (j, n, r) => read(x.start(j, n, r, ranges.length / H)));
  if (started.error) return started;
  let left = JSON.parse(json).iterations;
  while (left > 0) {
    const now = x.run(part);
    if (now !== Math.max(left - part, 0)) throw new Error('the iterations are miscounted');
    left = now;
  }
  return read(x.finish());
}

// The others fold to the blinds, or some of them call, and then it's checked
// down: SB (seat 1) acts first, then BB (seat 2), who is the human (or SB is,
// when the bot is BB).
const check = (seat) => ({ seat, type: 'check', to: 0 });
const streets = ['flop', 'turn', 'river'];
const board = ['2c', '7h', '9s', 'Jd', '3c'];
function spot(street, stacks, actions, hole, bot, callers = []) {
  const first = [3, 4, 5, 0].map((seat) => (callers.includes(seat) ? { seat, type: 'call', to: 2 } : { seat, type: 'fold', to: 0 }));
  const round = [1, 2, 3, 4, 5, 0].filter((seat) => seat === 1 || seat === 2 || callers.includes(seat)).map(check);
  return {
    iterations: street === 'flop' ? 240 : street === 'turn' ? 40 : callers.length > 2 ? 100 : 400, bot, button: 0, stacks, hole,
    board: board.slice(0, 3 + streets.indexOf(street)),
    actions: [...first, { seat: 1, type: 'call', to: 2 }, { seat: 2, type: 'check', to: 2 }, ...Array(streets.indexOf(street)).fill(round).flat(), ...actions],
    human: bot === 1 ? 2 : 1,
  };
}
const even = (stack) => Array(6).fill(stack);
const spots = [
  spot('river', even(200), [], ['Ah', 'Kd'], 1),
  spot('river', even(400), [], ['9h', '9d'], 1),
  spot('river', even(200), [check(1)], ['Qs', '10s'], 2),
  spot('river', even(200), [{ seat: 1, type: 'bet', to: 3 }], ['8c', '8d'], 2),
  spot('river', even(200), [], ['Ah', 'Kd'], 1, [3]),
  spot('river', [30, 200, 60, 20, 200, 200], [{ seat: 1, type: 'bet', to: 5 }], ['8c', '8d'], 2, [3, 0]),
  spot('river', [8, 12, 9, 6, 15, 7], [check(1)], ['9h', '9d'], 2, [3, 4, 5, 0]),
  spot('turn', even(200), [], ['Ah', 'Kd'], 1),
  spot('turn', [200, 60, 25, 200, 200, 200], [], ['9h', '9d'], 1),
  spot('turn', even(200), [{ seat: 1, type: 'bet', to: 3 }], ['8c', '8d'], 2),
  spot('flop', even(100), [], ['Ah', 'Kd'], 1),
  spot('flop', [200, 60, 25, 200, 200, 200], [], ['9h', '9d'], 1),
  spot('flop', even(150), [{ seat: 1, type: 'bet', to: 5 }], ['8c', '8d'], 2),
];
// SB, BB and the callers.
const players = (s) => 6 - s.actions.filter((a) => a.type === 'fold').length;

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
for (const [i, of] of spots.entries()) {
  const s = { seed: `12345678901234567${i}`, ...of }; // a hand of its own
  const street = streets[s.board.length - 3];
  const zeros = street === 'turn' ? 0.8 : players(s) > 2 ? 0.9 : 0.3;
  const ranges = new Float32Array(players(s) * H).map(() => (rand() < zeros ? 0 : rand()));
  const own = holeIndex(s.hole);
  for (let q = 0; q < players(s); q++) ranges[q * H + own] = 0.5; // the bot's hand is in its range
  const json = JSON.stringify(s);
  const t0 = performance.now();
  const w = solve(json, ranges, s.iterations);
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
  // (Another hand first, or the solver would still have this one's solve.)
  solve(JSON.stringify({ ...s, seed: '1', iterations: 1 }), ranges, 1);
  const p = solve(json, ranges, 7);
  if (JSON.stringify(p) !== JSON.stringify(w)) throw new Error(`spot ${i}: in parts ${JSON.stringify(p)}, in one go ${JSON.stringify(w)}`);
  // The bot checks first and the human checks behind: the next street's ranges.
  if (street !== 'river' && w.options[0].type === 'check' && s.bot === 1) {
    const next = JSON.stringify({ ...s, board: board.slice(0, s.board.length + 1), actions: [...s.actions, check(1), check(2)] });
    const at = withBuffers(next, ranges, (j, n) => x.ranges_so_far(j, n));
    if (!at) throw new Error(`spot ${i}: no ranges for the next street`);
    const weight = new Float32Array(x.memory.buffer, at, 2 * H)[own];
    if (Math.abs(weight - 0.5 * w.options[0].prob) > 1e-6) throw new Error(`spot ${i}: the bot's hand weighs ${weight} on the next street`);
  }
  console.log(`spot ${i} (${street}, ${players(s)} players): ${ms.toFixed(0)} ms in wasm, ${w.decisionNodes} nodes, ${w.iterations} iterations, ` +
    w.options.map((o) => `${o.type}${o.amount ?? ''} ${(o.prob * 100).toFixed(1)}%`).join(', '));
}
console.log(`largest difference from native: ${worst}`);
if (worst > 1e-6) process.exit(1);
