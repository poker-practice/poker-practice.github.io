// Headless sanity check of the rules engine with every seat played by the
// random bot:  npm run simulate [hands]
//
// Plays that many hands of each format, a freezeout and with rebuys: matches
// back to back (a new one whenever a match ends). When the human's seat folds,
// some of the hands end there, split by equity, as all do in the app; the
// others are played out, to try the rules further. Checks, at every step, that
// no chips are made or lost (but for the rebuys), no stack goes negative, every
// betting decision has legal actions, and every hand finishes. Also that once
// bets are gathered, no chips no one matched are left in the pot, that each
// hand's winners are exactly the players who came out ahead, listed with what
// they gained, that no one who folded won anything and no one won more than
// they matched, that a fold that ends the hand gives the others back what they
// bet on that street, that everyone is dealt in or out as the format has it, and
// that a match ends just when it should.

import {
  createTable,
  startHand,
  applyAction,
  advanceStreet,
  endHand,
  legalActions,
  SEATS,
  STARTING_STACK,
  WINNING_STACK,
} from "../src/engine/game.ts";
import type { EngineState } from "../src/engine/game.ts";
import { bestMove } from "../src/engine/random.ts";

const HANDS = Number(process.argv[2] ?? 5000);
// How often the human's fold ends the hand: seldom with a pot to split before
// the flop, where counting every board takes 0.1 s.
const END = 0.5;
const END_PREFLOP = 0.01;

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

// The winners are the players whose stacks went up, with what they gained; with
// no one ahead it's a split pot, or there was no pot. From each other player, no
// one wins more than they put in themselves, and a folded player wins nothing.
// `ended` is the table as the human's fold ended the hand, if it did: the players
// still in have at least their stacks and bets from then.
function checkResult(s: EngineState, before: number[], ended: EngineState | null): void {
  const gained = s.players.map((p, i) => p.stack - before[i]);
  const listed = new Map(s.results!.winners.map((w) => [w.seat, w.amountWon]));
  for (let i = 0; i < SEATS; i++) {
    const want = gained[i] > 0 ? gained[i] : undefined;
    if (listed.get(i) !== want) {
      fail(`seat ${i} gained ${gained[i]} but is listed with ${listed.get(i)}`, s);
    }
    const p = s.players[i];
    const then = (ended ?? s).players[i];
    const most = s.players.reduce((sum, q) => (q === p ? sum : sum + Math.min(then.commit, q.commit)), 0);
    if (gained[i] > (p.status === "folded" ? -p.commit : most)) {
      fail(`seat ${i} (${p.status}) gained ${gained[i]} with ${then.commit} put in`, s);
    }
    if (ended && p.status !== "folded" && p.stack < then.stack + then.bet) {
      fail(`seat ${i} has ${p.stack} after the fold, with ${then.stack} and a bet of ${then.bet} before`, s);
    }
  }
  const pot = s.players.reduce((sum, p) => sum + p.commit, 0);
  const { split, betsReturned } = s.results!;
  if (betsReturned !== (pot === 0)) fail(`betsReturned is ${betsReturned} with ${pot} in the pot`, s);
  if (split !== (listed.size === 0 && pot > 0)) fail(`split is ${split} with ${listed.size} winners`, s);
}

// The match ends once one player is ahead of everyone with WINNING_STACK or
// more, which in a freezeout is every chip, or when seat 0 busts in one.
function checkMatch(s: EngineState, rebuys: boolean): void {
  const stacks = s.players.map((p) => p.stack);
  const top = Math.max(...stacks);
  const won = top >= WINNING_STACK && stacks.filter((x) => x === top).length === 1;
  if (!rebuys && won !== stacks.filter((x) => x > 0).length < 2) fail("won without every chip", s);
  const over = won || (!rebuys && stacks[0] === 0);
  if ((s.phase === "match-over") !== over) fail(`phase ${s.phase} with stacks ${stacks.join(", ")}`, s);
}

// Everyone is a bot here, so the "human" seat is played by the random bot
// too (the engine still ends a freezeout if seat 0 busts, like the real game).
function simulate(rebuys: boolean): void {
  const newMatch = () => ({ ...createTable(), rebuys });
  let s = newMatch();
  let total = SEATS * STARTING_STACK;
  let maxTotal = total;
  let matches = 1;
  let rebought = 0;
  let showdowns = 0;
  let splits = 0;
  let returned = 0;
  let byEquity = 0;
  let noPot = 0;
  let maxSteps = 0;
  for (let hand = 0; hand < HANDS; hand++) {
    if (s.phase === "match-over") {
      s = newMatch();
      total = SEATS * STARTING_STACK;
      matches++;
    }
    const before = s.players.map((p) => {
      if (p.stack > 0 || !rebuys) return p.stack;
      rebought++;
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
    let ended: EngineState | null = null;
    while (s.phase === "betting" || s.phase === "street-complete") {
      if (++steps > 1000) fail("hand did not finish within 1000 steps", s);
      if (s.phase === "street-complete") {
        s = advanceStreet(s);
      } else {
        if (!legalActions(s)) fail(`no legal actions for seat ${s.toAct}`, s);
        const wasIn = s.players[0].status !== "folded";
        s = applyAction(s, bestMove(s));
        if (wasIn && s.players[0].status === "folded") {
          const pot = s.players.some((p) => p.commit > (p.status === "folded" ? 0 : p.bet));
          if (Math.random() < (s.street === "preflop" && pot ? END_PREFLOP : END)) {
            ended = s;
            s = endHand(s);
            if (s.log.some((l) => l.startsWith("Split by equity"))) byEquity++;
          }
        }
      }
      check(s, total);
    }
    if (s.phase !== "hand-over" && s.phase !== "match-over") {
      fail(`hand ended in phase ${s.phase}`, s);
    }
    checkResult(s, before, ended);
    checkMatch(s, rebuys);
    if (s.results?.reveal) showdowns++;
    if (s.results?.split) splits++;
    if (s.results?.betsReturned) noPot++;
    if (s.log.some((l) => l.includes("(not called)"))) returned++;
    maxSteps = Math.max(maxSteps, steps);
  }

  console.log(
    `OK, ${rebuys ? "rebuys" : "freezeout"}: ${HANDS} hands, ${matches} matches, ${showdowns} showdowns, ` +
      `${byEquity} split by equity, ${noPot} with no pot to split, ${splits} with no one ahead, ` +
      `${returned} with an uncalled bet handed back, ` +
      `longest hand ${maxSteps} steps; ` +
      (rebuys ? `${rebought} rebuys, up to ${maxTotal} chips in play.` : `chips always ${total}.`),
  );
}

simulate(false);
simulate(true);
