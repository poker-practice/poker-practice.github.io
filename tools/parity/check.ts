// Check the browser engine against the box: every spot of the parity corpus
// (tools/parity/generate.ts) through the TypeScript engine reading an export
// (tools/export), and live river spots through the WebAssembly solver.
//
//   npx tsx tools/parity/check.ts ~/poker-data/v1 [--url https://…/v1/]
//
// Table decisions must match exactly (table, depth, the walk, the hand's
// group, every option's real action and probability, the fallback); live
// river solves within 1e-4 per option, with the same tree size and ranges.
// With --url, pieces come through the Worker instead of local files.
import { readdirSync, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseCard } from '../../src/bot/cards';
import { ExportData, type Source } from '../../src/bot/data';
import type { Manifest } from '../../src/bot/format';
import { liveRanges, liveSeats, LiveSolver } from '../../src/bot/live';
import { replay, type HistKind, type View } from '../../src/bot/replay';
import { fnv1a64 } from '../../src/bot/rng';
import { tableDecide } from '../../src/bot/table';
import { actionLabel } from '../../src/bot/translate';

const args = process.argv.slice(2);
const dir = args[0];
const urlAt = args.indexOf('--url');
const url = urlAt >= 0 ? args[urlAt + 1] : null;

const manifestName = readdirSync(dir).find((f) => f.startsWith('manifest.'))!;
const manifest = JSON.parse(readFileSync(join(dir, manifestName), 'utf8')) as Manifest;

const fileSource: Source = {
  async read(name, offset, length) {
    const f = await open(join(dir, 'packs', name));
    try {
      const b = new Uint8Array(length);
      await f.read(b, 0, length, offset);
      return b;
    } finally {
      await f.close();
    }
  },
};
const urlSource: Source = {
  async read(name, offset, length) {
    const r = await fetch(`${url}packs/${name}?o=${offset}&n=${length}`, { headers: { origin: 'http://localhost:5173' } });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return new Uint8Array(await r.arrayBuffer());
  },
};
const data = new ExportData(manifest, url ? urlSource : fileSource, 256 << 20);

const wasm = readFileSync(new URL('../../src/bot/generated/live_solver.wasm', import.meta.url));
const net = readFileSync(new URL('../../solver/nets/flop.bin', import.meta.url));
const solver = new LiveSolver((await WebAssembly.instantiate(wasm, {})).instance, net);

type Box = Record<string, unknown> & {
  options: { label: string; action: string; prob: number }[];
  path: string[];
  live?: Record<string, number | boolean | string>;
  live_error?: string;
  fallback: string | null;
};
interface Spot {
  request: {
    handId: string;
    bot: number;
    button: number;
    stacks: number[];
    hole: string[];
    board: string[];
    actions: { seat: number; type: HistKind; to: number }[];
    humanSeat?: number;
  };
  debug: Box;
}

const corpus = JSON.parse(gunzipSync(readFileSync(new URL('./corpus.json.gz', import.meta.url))).toString()) as Spot[];
const problems = new Map<string, { n: number; example: string }>();
const fail = (kind: string, example: string) => {
  const p = problems.get(kind);
  if (p) p.n++;
  else problems.set(kind, { n: 1, example });
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

let table = 0;
let live = 0;
let skipped = 0;
let worstLive = 0;
const t0 = Date.now();
for (const [i, { request: r, debug: box }] of corpus.entries()) {
  const v: View = {
    bot: r.bot,
    button: r.button,
    stacks: r.stacks,
    hole: [parseCard(r.hole[0]), parseCard(r.hole[1])],
    board: r.board.map(parseCard),
    actions: r.actions,
    seed: fnv1a64(r.handId),
    human: r.humanSeat ?? null,
  };
  const s = replay(v);
  const where = `spot ${i} (${r.handId}, ${box.table}, ${box.street})`;
  try {
    const seats = liveSeats(v, s);
    if (box.live || box.live_error) {
      if (!seats) {
        fail('live: not eligible here', where);
        continue;
      }
      const rg = await liveRanges(v, s, seats, data);
      const a = solver.river(v, rg);
      if (box.live_error) {
        if (!a.error) fail('live: the box failed to solve, the browser solved', `${where}: ${box.live_error}`);
        // Both fall back to the table: compared below.
      } else if (a.error) {
        fail('live: the browser failed to solve', `${where}: ${a.error}`);
        continue;
      } else {
        live++;
        const L = box.live!;
        if (a.decisionNodes !== L.decision_nodes || a.dead !== L.dead) fail('live: tree size or dead money', where);
        if (Math.abs(a.botRange - (L.bot_range as number)) > 1e-3 || Math.abs(a.oppRange - (L.opp_range as number)) > 1e-3) {
          fail('live: ranges', `${where}: bot ${a.botRange} vs ${L.bot_range}, opp ${a.oppRange} vs ${L.opp_range}`);
        }
        const mine = a.options.map((o) => actionLabel({ type: o.type, amount: o.amount }));
        const theirs = box.options.map((o) => o.action);
        if (!same(mine, theirs)) fail('live: options', `${where}: ${mine} vs ${theirs}`);
        else {
          for (const [k, o] of a.options.entries()) worstLive = Math.max(worstLive, Math.abs(o.prob - box.options[k].prob));
          if (a.options.some((o, k) => Math.abs(o.prob - box.options[k].prob) > 1e-4)) fail('live: probabilities', where);
        }
        continue;
      }
    }
    const d = await tableDecide(v, s, data, () => 0);
    if (!manifest.tables[d.debug.depth!] && !d.debug.fallback) {
      skipped++;
      continue;
    }
    table++;
    const dbg = d.debug;
    if (dbg.table !== box.table || dbg.players !== box.players || dbg.effectiveBb !== box.effective_bb || dbg.strategyBb !== box.strategy_bb) {
      fail('table or depth', `${where}: ${dbg.table} ${dbg.strategyBb}bb vs ${box.table} ${box.strategy_bb}bb`);
      continue;
    }
    if ((dbg.fallback ?? null) !== box.fallback) {
      fail('fallback', `${where}: ${dbg.fallback} vs ${box.fallback}`);
      continue;
    }
    if (!same(dbg.path, box.path)) fail('walk', `${where}: ${JSON.stringify(dbg.path)} vs ${JSON.stringify(box.path)}`);
    if (box.fallback) {
      if (dbg.chosen !== box.chosen) fail('fallback action', `${where}: ${dbg.chosen} vs ${box.chosen}`);
      continue;
    }
    if (dbg.bucket !== box.bucket) {
      fail('hand group', `${where}: ${dbg.bucket} vs ${box.bucket}`);
      continue;
    }
    const mine = dbg.options.map((o) => [o.label, o.action, o.prob]);
    const theirs = box.options.map((o) => [o.label, o.action, o.prob]);
    if (!same(mine.map((o) => o[1]), theirs.map((o) => o[1]))) fail('real actions', `${where}: ${JSON.stringify(mine)} vs ${JSON.stringify(theirs)}`);
    else if (!same(mine.map((o) => o[2]), theirs.map((o) => o[2]))) fail('probabilities', `${where}: ${JSON.stringify(mine)} vs ${JSON.stringify(theirs)}`);
    else if (!same(mine.map((o) => o[0]), theirs.map((o) => o[0]))) fail('option labels', `${where}: ${JSON.stringify(mine)} vs ${JSON.stringify(theirs)}`);
  } catch (e) {
    fail(`error: ${(e as Error).message.slice(0, 80)}`, where);
  }
  if ((i + 1) % 500 === 0) console.error(`${i + 1} spots, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

console.log(`${table} table decisions and ${live} live river solves checked; ${skipped} skipped (table not in this export)`);
console.log(`largest live probability difference: ${worstLive.toExponential(2)}`);
if (problems.size === 0) console.log('ALL MATCH');
for (const [k, p] of problems) console.log(`MISMATCH ${k}: ${p.n} (e.g. ${p.example})`);
process.exit(problems.size ? 1 : 0);
