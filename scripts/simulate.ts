// Headless sanity check of the rules engine with every seat played by the
// random bot:  npm run simulate [hands]
//
// Plays matches back to back (a new one whenever a match ends) and checks,
// at every step, that no chips are made or lost, no stack goes negative,
// every betting decision has legal actions, and every hand finishes.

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
}

// Everyone is a bot here, so the "human" seat is played by the random bot
// too (the engine still ends the match if seat 0 busts, like the real game).
let s = createTable();
let matches = 1;
let showdowns = 0;
let maxSteps = 0;
for (let hand = 0; hand < HANDS; hand++) {
  if (s.phase === "match-over") {
    s = createTable();
    matches++;
  }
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
  if (s.results?.reveal) showdowns++;
  maxSteps = Math.max(maxSteps, steps);
}

console.log(
  `OK: ${HANDS} hands, ${matches} matches, ${showdowns} showdowns, ` +
    `longest hand ${maxSteps} steps; chips always ${TOTAL}.`,
);
