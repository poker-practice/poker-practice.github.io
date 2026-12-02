// Build the parity corpus: the box's answers to bot decisions in random
// hands, which the browser engine must reproduce (tools/parity/check.ts).
//
//   ssh -N -L 18791:localhost:8791 asus-nvidia &   # the box's `sixmax serve`
//   npx tsx tools/parity/generate.ts [table spots] [river spots] > /dev/null
//
// - Table spots: hands of 2–6 players at assorted stacks, played with a mix
//   of checks and calls, folds, on- and off-menu sizes and all-ins; about a
//   third of the decisions are asked about, without a human seat (so the box
//   answers from its tables, never solving live).
// - River spots: hands where three or more players see the turn and two are
//   left at the river; the river decisions of one of them are asked about
//   with the other as the human, so the box solves them live from its
//   table ranges.
// Hand ids start with "parity-", so the box's logs can tell these apart.
// Writes tools/parity/corpus.json.gz: [{ request, debug }].
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { advanceStreet, applyAction, createTable, legalActions, startHand, type Action, type EngineState } from '../../src/engine/game';

const ENDPOINT = process.env.PARITY_URL ?? 'http://localhost:18791/api/act';
const TABLE_SPOTS = Number(process.argv[2] ?? 5000);
const RIVER_SPOTS = Number(process.argv[3] ?? 300);

let seed = 20261201;
const rnd = () => {
  // xorshift32
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 2 ** 32;
};
const pickOf = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];

const DEPTHS = [12, 24, 50, 70, 100, 140, 200];

/** A random table: 2–6 players, stacks equal at a trained depth, near one,
 *  or anything. */
function table(): EngineState {
  const t = createTable();
  const players = pickOf([2, 2, 3, 4, 5, 6, 6, 6]);
  const seats = [0, 1, 2, 3, 4, 5].sort(() => rnd() - 0.5).slice(0, players);
  const mode = rnd();
  const base = pickOf(DEPTHS);
  t.players.forEach((p, i) => {
    p.isHuman = false;
    if (!seats.includes(i)) p.stack = 0;
    else if (mode < 0.35) p.stack = base;
    else if (mode < 0.7) p.stack = Math.max(3, Math.round(base * (0.6 + rnd() * 0.9)));
    else p.stack = 3 + Math.floor(rnd() * 400);
  });
  t.button = Math.floor(rnd() * 6);
  return t;
}

/** A random action: passive, fold, a menu-like size, an odd size or all-in. */
function act(s: EngineState, style = rnd()): Action {
  const l = legalActions(s)!;
  const canRaise = l.actions.includes('bet') || l.actions.includes('raise');
  const passive: Action = { type: l.canCheck ? 'check' : 'call' };
  if (style < 0.42) return passive;
  if (style < 0.6) return l.actions.includes('fold') ? { type: 'fold' } : passive;
  if (!canRaise) return passive;
  if (style < 0.9) {
    const pot = s.pot + s.players.reduce((t, p) => t + p.bet, 0);
    const pac = pot + l.toCall;
    const f = style < 0.8 ? pickOf([0.33, 0.5, 0.6, 0.75, 1, 1.5]) : 0.2 + rnd() * 2;
    const to = Math.round(s.currentBet + f * pac);
    return { type: s.currentBet === 0 ? 'bet' : 'raise', amount: Math.min(Math.max(to, l.minRaiseTo), l.maxRaiseTo) };
  }
  return { type: 'allin' };
}

/** The request the app would send for the player to act at `s`. */
function request(s: EngineState, stacks: number[], handId: string, human: number | null) {
  const bot = s.toAct;
  return {
    handId,
    bot,
    button: s.button,
    stacks,
    hole: s.players[bot].holeCards.map((c) => c.id),
    board: s.community.map((c) => c.id),
    actions: s.actions.map((a) => ({ seat: a.seat, type: a.type, to: a.to })),
    ...(human === null ? {} : { humanSeat: human }),
  };
}

const handOver = (s: EngineState) =>
  s.phase === 'street-complete' &&
  (s.players.filter((p) => p.status !== 'folded' && p.status !== 'out').length === 1 || s.street === 'river');

async function ask(req: object): Promise<{ debug: Record<string, unknown> }> {
  for (let tries = 0; ; tries++) {
    try {
      const r = await fetch(ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) });
      if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
      return (await r.json()) as { debug: Record<string, unknown> };
    } catch (e) {
      if (tries >= 3) throw e;
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
}

const corpus: { request: object; debug: Record<string, unknown> }[] = [];
let hand = 0;

async function tableSpots() {
  let n = 0;
  while (n < TABLE_SPOTS) {
    const t = table();
    const stacks = t.players.map((p) => p.stack);
    let s = startHand(t);
    const id = `parity-${++hand}`;
    while (s.phase === 'betting' || (s.phase === 'street-complete' && !handOver(s))) {
      if (s.phase === 'street-complete') {
        s = advanceStreet(s);
        continue;
      }
      if (rnd() < 0.35 && n < TABLE_SPOTS) {
        const req = request(s, stacks, id, null);
        corpus.push({ request: req, debug: (await ask(req)).debug });
        if (++n % 250 === 0) console.error(`table spots: ${n}`);
      }
      s = applyAction(s, act(s));
    }
  }
}

async function riverSpots() {
  let n = 0;
  while (n < RIVER_SPOTS) {
    const t = table();
    if (t.players.filter((p) => p.stack > 0).length < 3) continue;
    const stacks = t.players.map((p) => p.stack);
    let s = startHand(t);
    const id = `parity-${++hand}`;
    // Mostly passive to the turn (so three or more see it), then whatever.
    let human: number | null = null;
    while (s.phase === 'betting' || (s.phase === 'street-complete' && !handOver(s))) {
      if (s.phase === 'street-complete') {
        const was = s.street;
        s = advanceStreet(s);
        if (was === 'flop' && s.players.filter((p) => p.status === 'active' || p.status === 'allin').length < 3) break;
        if (s.street === 'river' && human === null) {
          const left = s.players.flatMap((p, i) => (p.status === 'active' || p.status === 'allin' ? [i] : []));
          if (left.length !== 2 || s.phase !== 'betting') break;
          human = pickOf(left);
        }
        continue;
      }
      if (s.street === 'river' && human !== null && s.toAct !== human && n < RIVER_SPOTS) {
        const req = request(s, stacks, id, human);
        corpus.push({ request: req, debug: (await ask(req)).debug });
        if (++n % 50 === 0) console.error(`river spots: ${n}`);
      }
      const style =
        s.street === 'preflop' || s.street === 'flop' ? rnd() * 0.45 : s.street === 'turn' && human === null ? rnd() : rnd() * 0.42 + (rnd() < 0.5 ? 0.6 : 0);
      s = applyAction(s, act(s, Math.min(style, 0.999)));
    }
  }
}

await tableSpots();
await riverSpots();
const live = corpus.filter((c) => c.debug.live).length;
const fallback = corpus.filter((c) => c.debug.fallback).length;
console.error(`${corpus.length} spots (${live} solved live, ${fallback} by the equity fallback)`);
writeFileSync(new URL('./corpus.json.gz', import.meta.url), gzipSync(JSON.stringify(corpus)));
