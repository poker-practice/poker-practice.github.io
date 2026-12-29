// Headless sanity check of the rules engine with every seat played by the
// random bot:  npm run simulate [hands]
//
// Plays that many hands of each format, a freeze-out and with busted players
// refilled: matches back to back (a new one whenever a match ends). Checks, at
// every step, that no chips are made or lost (but for the refills), no stack
// goes negative, every betting decision has legal actions, and every hand
// finishes. Also that once bets are gathered, no chips no one matched are left
// in the pot, that each hand's winners are exactly the players who came out
// ahead, listed with what they gained, that everyone is dealt in or out as the
// format has it, and that a match ends just when it should.

import {
  createTable,
  startHand,
  applyAction,
  advanceStreet,
  legalActions,
  SEATS,
  STARTING_STACK,
  WINNING_STACK,
} from "../src/engine/game.ts";
import type { EngineState } from "../src/engine/game.ts";
import { bestMove } from "../src/engine/random.ts";

const HANDS = Number(process.argv[2] ?? 5000);

function fail(msg: string, s: EngineState): never {
  console.error(`FAIL (hand ${s.handNumber}): ${msg}`);
  console.error(s.log.join("\n"));
  process.exit(1);
}

function check(s: EngineState, total: number): void {
  // While a hand is live, chips are either in a stack or committed to the pot.
  const live = s.phase === "betting" || s.phase === "street-complete";
  const chips = s.players.reduce((sum, p) => sum + p.stack + (live ? p.commit : 0), 0);
  if (chips !== total) fail(`chip total ${chips}, expected ${total}`, s);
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

// The match ends once one player is ahead of everyone with WINNING_STACK or
// more, which in a freeze-out is every chip, or when seat 0 busts in one.
function checkMatch(s: EngineState, refill: boolean): void {
  const stacks = s.players.map((p) => p.stack);
  const top = Math.max(...stacks);
  const won = top >= WINNING_STACK && stacks.filter((x) => x === top).length === 1;
  if (!refill && won !== stacks.filter((x) => x > 0).length < 2) fail("won without every chip", s);
  const over = won || (!refill && stacks[0] === 0);
  if ((s.phase === "match-over") !== over) fail(`phase ${s.phase} with stacks ${stacks.join(", ")}`, s);
}

// Everyone is a bot here, so the "human" seat is played by the random bot
// too (the engine still ends a freeze-out if seat 0 busts, like the real game).
function simulate(refill: boolean): void {
  const newMatch = () => ({ ...createTable(), refill });
  let s = newMatch();
  let total = SEATS * STARTING_STACK;
  let maxTotal = total;
  let matches = 1;
  let refills = 0;
  let showdowns = 0;
  let splits = 0;
  let returned = 0;
  let maxSteps = 0;
  for (let hand = 0; hand < HANDS; hand++) {
    if (s.phase === "match-over") {
      s = newMatch();
      total = SEATS * STARTING_STACK;
      matches++;
    }
    const before = s.players.map((p) => {
      if (p.stack > 0 || !refill) return p.stack;
      refills++;
      total += STARTING_STACK;
      return STARTING_STACK;
    });
    maxTotal = Math.max(maxTotal, total);
    s = startHand(s);
    check(s, total);
    s.players.forEach((p, i) => {
      if (p.stack + p.commit !== before[i]) fail(`${p.name} starts with ${p.stack + p.commit}, expected ${before[i]}`, s);
      if ((p.status === "out") !== (before[i] === 0)) fail(`${p.name} is ${p.status} with ${before[i]}`, s);
    });
    let steps = 0;
    while (s.phase === "betting" || s.phase === "street-complete") {
      if (++steps > 1000) fail("hand did not finish within 1000 steps", s);
      if (s.phase === "street-complete") {
        s = advanceStreet(s);
      } else {
        if (!legalActions(s)) fail(`no legal actions for seat ${s.toAct}`, s);
        s = applyAction(s, bestMove(s));
      }
      check(s, total);
    }
    if (s.phase !== "hand-over" && s.phase !== "match-over") {
      fail(`hand ended in phase ${s.phase}`, s);
    }
    checkResult(s, before);
    checkMatch(s, refill);
    if (s.results?.reveal) showdowns++;
    if (s.results?.split) splits++;
    if (s.log.some((l) => l.includes("(not called)"))) returned++;
    maxSteps = Math.max(maxSteps, steps);
  }

  console.log(
    `OK, ${refill ? "refills" : "freeze-out"}: ${HANDS} hands, ${matches} matches, ${showdowns} showdowns ` +
      `(${splits} split with no one ahead), ${returned} with chips handed back, ` +
      `longest hand ${maxSteps} steps; ` +
      (refill ? `${refills} refills, up to ${maxTotal} chips in play.` : `chips always ${total}.`),
  );
}

simulate(false);
simulate(true);
