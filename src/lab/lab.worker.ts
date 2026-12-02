// The lab's worker: times the WebAssembly river solver, and writes, checks
// and deletes 2 × 256 MB of files in the origin-private file system (OPFS)
// through sync access handles, as the offline download will.
import wasmUrl from '../bot/generated/river_solver.wasm?url';
import type { LabCommand, LabReply, LabRequest } from './protocol';

const post = (m: LabReply) => (self as DedicatedWorkerGlobalScope).postMessage(m);
const log = (s: string) => post({ log: s });

type Solver = {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  solve(json: number, len: number, ranges: number): number;
  out_len(): number;
};

const H = 1326;

// Everyone folds to the blinds, who check it down to the river; the small
// blind (seat 1) is the bot. Spot B: the bot bets 3 and the big blind
// (the bot, seat 2, facing it) decides.
const prefix = [
  { seat: 3, type: 'fold', to: 0 }, { seat: 4, type: 'fold', to: 0 }, { seat: 5, type: 'fold', to: 0 },
  { seat: 0, type: 'fold', to: 0 }, { seat: 1, type: 'call', to: 2 }, { seat: 2, type: 'check', to: 2 },
  { seat: 1, type: 'check', to: 0 }, { seat: 2, type: 'check', to: 0 },
  { seat: 1, type: 'check', to: 0 }, { seat: 2, type: 'check', to: 0 },
];
function spot(n: number, iterations: number) {
  const b = n % 2 === 1;
  return JSON.stringify({
    seed: String(1000 + n), iterations, bot: b ? 2 : 1, button: 0, stacks: [200, 200, 200, 200, 200, 200],
    hole: b ? ['8c', '8d'] : ['Ah', 'Kd'], board: ['2c', '7h', '9s', 'Jd', '3c'],
    actions: b ? [...prefix, { seat: 1, type: 'bet', to: 3 }] : prefix, human: b ? 1 : 2,
  });
}

async function loadSolver(): Promise<Solver> {
  try {
    const { instance } = await WebAssembly.instantiateStreaming(fetch(wasmUrl), {});
    return instance.exports as unknown as Solver;
  } catch {
    const bytes = await (await fetch(wasmUrl)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return instance.exports as unknown as Solver;
  }
}

function solveOnce(x: Solver, json: string): { ms: number; answer: { error?: string; options: { type: string; amount?: number; prob: number }[]; decisionNodes: number } } {
  const req = new TextEncoder().encode(json);
  const ranges = new Float32Array(2 * H).fill(1);
  const t0 = performance.now();
  const jp = x.alloc(req.length);
  new Uint8Array(x.memory.buffer, jp, req.length).set(req);
  const rp = x.alloc(ranges.byteLength);
  new Float32Array(x.memory.buffer, rp, ranges.length).set(ranges);
  const out = x.solve(jp, req.length, rp);
  const text = new TextDecoder().decode(new Uint8Array(x.memory.buffer, out, x.out_len()));
  x.dealloc(jp, req.length);
  x.dealloc(rp, ranges.byteLength);
  return { ms: performance.now() - t0, answer: JSON.parse(text) };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function solve() {
  const t0 = performance.now();
  const x = await loadSolver();
  log(`solver loaded and compiled in ${(performance.now() - t0).toFixed(0)} ms`);
  for (const iters of [400, 200]) {
    const times: number[] = [];
    const runs = iters === 400 ? 5 : 3;
    for (let n = 0; n < runs; n++) {
      const { ms, answer } = solveOnce(x, spot(n + iters, iters));
      if (answer.error) throw new Error(answer.error);
      times.push(ms);
      const opts = answer.options.map((o) => `${o.type}${o.amount ?? ''} ${(o.prob * 100).toFixed(0)}%`).join(', ');
      log(`  ${iters} iterations, solve ${n + 1}: ${ms.toFixed(0)} ms (${answer.decisionNodes} nodes; ${opts})`);
      await new Promise((r) => setTimeout(r, 0));
    }
    log(`${iters} iterations: median ${median(times).toFixed(0)} ms`);
  }
}

const MB = 1 << 20;
const FILES = 2;
const FILE_MB = 256;
const CHUNK = 8 * MB;

/** The test pattern: word i of chunk c of file f. */
function fill(buf: Uint32Array, f: number, c: number) {
  const base = (f * FILE_MB * MB + c * CHUNK) / 4;
  for (let i = 0; i < buf.length; i++) buf[i] = ((base + i) ^ 0x9e3779b9) >>> 0;
}

async function labDir(create: boolean) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('lab', { create });
}

async function write() {
  const dir = await labDir(true);
  const buf = new Uint32Array(CHUNK / 4);
  const t0 = performance.now();
  for (let f = 0; f < FILES; f++) {
    const fh = await dir.getFileHandle(`lab-${f}.bin`, { create: true });
    const h = await fh.createSyncAccessHandle();
    try {
      h.truncate(0);
      for (let c = 0; c < (FILE_MB * MB) / CHUNK; c++) {
        fill(buf, f, c);
        const n = h.write(buf, { at: c * CHUNK });
        if (n !== CHUNK) throw new Error(`short write: ${n} bytes`);
        if ((c + 1) % 8 === 0) log(`  file ${f + 1}: ${((c + 1) * CHUNK) / MB} MB`);
      }
      h.flush();
    } finally {
      h.close();
    }
  }
  const s = (performance.now() - t0) / 1000;
  const marker = await dir.getFileHandle('written.txt', { create: true });
  const mh = await marker.createSyncAccessHandle();
  mh.truncate(0);
  mh.write(new TextEncoder().encode(new Date().toISOString()), { at: 0 });
  mh.flush();
  mh.close();
  log(`wrote ${FILES * FILE_MB} MB in ${s.toFixed(1)} s (${((FILES * FILE_MB) / s).toFixed(0)} MB/s)`);
}

async function verify() {
  let dir: FileSystemDirectoryHandle;
  try {
    dir = await labDir(false);
  } catch {
    log('no saved files (never written, deleted, or removed by iOS)');
    return;
  }
  try {
    const mh = await (await dir.getFileHandle('written.txt')).createSyncAccessHandle();
    const b = new Uint8Array(mh.getSize());
    mh.read(b, { at: 0 });
    mh.close();
    const when = new Date(new TextDecoder().decode(b));
    log(`files written ${when.toLocaleString()} (${((Date.now() - when.getTime()) / 3600000).toFixed(1)} hours ago)`);
  } catch {
    log('no completion mark: the write never finished');
  }
  const want = new Uint32Array(CHUNK / 4);
  const got = new Uint32Array(CHUNK / 4);
  const t0 = performance.now();
  let bad = 0;
  for (let f = 0; f < FILES; f++) {
    let h: FileSystemSyncAccessHandle;
    try {
      h = await (await dir.getFileHandle(`lab-${f}.bin`)).createSyncAccessHandle();
    } catch {
      log(`file ${f + 1}: missing`);
      bad++;
      continue;
    }
    try {
      const size = h.getSize();
      if (size !== FILE_MB * MB) {
        log(`file ${f + 1}: ${size} bytes, expected ${FILE_MB * MB}`);
        bad++;
      }
      for (let c = 0; c < size / CHUNK; c++) {
        h.read(got, { at: c * CHUNK });
        fill(want, f, c);
        for (let i = 0; i < got.length; i++) {
          if (got[i] !== want[i]) {
            log(`file ${f + 1}: wrong data at ${c * CHUNK + i * 4}`);
            bad++;
            break;
          }
        }
      }
    } finally {
      h.close();
    }
  }
  const s = (performance.now() - t0) / 1000;
  log(bad ? `CHECK FAILED (${bad} problems)` : `all ${FILES * FILE_MB} MB intact; read and checked in ${s.toFixed(1)} s`);
}

async function remove() {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry('lab', { recursive: true }).catch(() => {});
  log('files deleted');
}

const run: Record<LabCommand, () => Promise<void>> = { solve, write, verify, delete: remove };

self.onmessage = async (e: MessageEvent<LabRequest>) => {
  const { cmd } = e.data;
  try {
    await run[cmd]();
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    const msg = err instanceof Error ? err.message : String(err);
    log(name === 'QuotaExceededError' ? `OUT OF SPACE: ${msg}` : `ERROR (${name || 'unknown'}): ${msg}`);
  }
  post({ done: cmd });
};
