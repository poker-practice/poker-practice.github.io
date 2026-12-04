// Headless sanity check of the rules engine with every seat played by the
// random bot:  npm run simulate [hands]
//
// Plays matches back to back (a new one whenever a match ends) and checks,
// at every step, that no chips are made or lost, no stack goes negative,
// every betting decision has legal actions, and every hand finishes. Also
// that once bets are gathered, no chips no one matched are left in the pot,
// and that each hand's winners are exactly the players who came out ahead,
// listed with what they gained.

import {
  createTable,
  startHand,
  applyAction,
  advanceStreet,
  legalActions,
  SEATS,
  STARTING_STACK,
} from "../src/engine/game.ts";
import type { EngineState } from "../src/engine/game.ts";
import { bestMove } from "../src/engine/random.ts";

const HANDS = Number(process.argv[2] ?? 5000);
const TOTAL = SEATS * STARTING_STACK;

function fail(msg: string, s: EngineState): never {
  console.error(`FAIL (hand ${s.handNumber}): ${msg}`);
  console.error(s.log.join("\n"));
  process.exit(1);
}

function check(s: EngineState): void {
  // While a hand is live, chips are either in a stack or committed to the pot.
  const live = s.phase === "betting" || s.phase === "street-complete";
  const chips = s.players.reduce((sum, p) => sum + p.stack + (live ? p.commit : 0), 0);
  if (chips !== TOTAL) fail(`chip total ${chips}, expected ${TOTAL}`, s);
  for (const p of s.players) {
    if (p.stack < 0) fail(`${p.name} has a negative stack (${p.stack})`, s);
  }
  // Bets gathered: the biggest commitment is matched by someone (chips no
  // one matched went back to the player who bet them).
  if (live && s.players.every((p) => p.bet === 0)) {
    const c = s.players.map((p) => p.commit).sort((a, b) => b - a);
    if (c[0] !== c[1]) fail(`unmatched chips in the pot (commitments ${c.join(", ")})`, s);
  }
}

// The winners are the players whose stacks went up, with what they gained;
// a showdown with no one ahead is a split pot.
function checkResult(s: EngineState, before: number[]): void {
  const gained = s.players.map((p, i) => p.stack - before[i]);
  const listed = new Map(s.results!.winners.map((w) => [w.seat, w.amountWon]));
  for (let i = 0; i < SEATS; i++) {
    const want = gained[i] > 0 ? gained[i] : undefined;
    if (listed.get(i) !== want) {
      fail(`seat ${i} gained ${gained[i]} but is listed with ${listed.get(i)}`, s);
    }
  }
  const split = s.results!.reveal && listed.size === 0;
  if (s.results!.split !== split) fail(`split is ${s.results!.split}, expected ${split}`, s);
}

// Everyone is a bot here, so the "human" seat is played by the random bot
// too (the engine still ends the match if seat 0 busts, like the real game).
let s = createTable();
let matches = 1;
let showdowns = 0;
let splits = 0;
let returned = 0;
let maxSteps = 0;
for (let hand = 0; hand < HANDS; hand++) {
  if (s.phase === "match-over") {
    s = createTable();
    matches++;
  }
  const before = s.players.map((p) => p.stack);
  s = startHand(s);
  check(s);
  let steps = 0;
  while (s.phase === "betting" || s.phase === "street-complete") {
    if (++steps > 1000) fail("hand did not finish within 1000 steps", s);
    if (s.phase === "street-complete") {
      s = advanceStreet(s);
    } else {
      if (!legalActions(s)) fail(`no legal actions for seat ${s.toAct}`, s);
      s = applyAction(s, bestMove(s));
    }
    check(s);
  }
  if (s.phase !== "hand-over" && s.phase !== "match-over") {
    fail(`hand ended in phase ${s.phase}`, s);
  }
  checkResult(s, before);
  if (s.results?.reveal) showdowns++;
  if (s.results?.split) splits++;
  if (s.log.some((l) => l.includes("(not called)"))) returned++;
  maxSteps = Math.max(maxSteps, steps);
}

console.log(
  `OK: ${HANDS} hands, ${matches} matches, ${showdowns} showdowns ` +
    `(${splits} split with no one ahead), ${returned} with chips handed back, ` +
    `longest hand ${maxSteps} steps; chips always ${TOTAL}.`,
);
