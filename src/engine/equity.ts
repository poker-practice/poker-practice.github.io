// Equity: how much of the pots each player's hand wins on average, over every
// way the rest of the board can come. As in any equity calculator, only the
// hands and the board are known: a card someone folded counts as still to come.
//
// It's exact: every board is dealt, none sampled. That's 1 on the river and
// about 1,000 on the flop, but before it 1.7 million with two hands. They take
// about 0.1 s on a laptop, so the app counts those in a worker
// (endHandClient.ts). evaluator.ts would need a minute, so hands are ranked here
// by `strength`, on cards as bits; the tests check that the two agree.

import { createDeck } from "./cards";
import type { Card } from "./cards";
import { CATEGORY } from "./evaluator";
import type { PotLayer } from "./game";

// A set of cards is two numbers, `cd` (clubs and diamonds) and `hs` (hearts and
// spades), with 13 bits to a suit: the 2 lowest, the ace highest.
const SUIT = 0x1fff;
const inCd = (c: Card) => c.suit === "c" || c.suit === "d";
const bit = (c: Card) => 1 << (c.rank - 2 + (c.suit === "d" || c.suit === "s" ? 13 : 0));
const cdOf = (cards: Card[]) => cards.reduce((set, c) => (inCd(c) ? set | bit(c) : set), 0);
const hsOf = (cards: Card[]) => cards.reduce((set, c) => (inCd(c) ? set : set | bit(c)), 0);

// A hand's strength as one number: its category, then the ranks that make it,
// then its kickers. Hands of a category have as many of each, so the higher
// ranks make the higher number.
const value = (category: number, made: number, kickers: number) => (category << 26) | (made << 13) | kickers;

// The highest rank in `ranks` (not empty), and its `n` highest.
const top = (ranks: number) => 1 << (31 - Math.clz32(ranks));
function highest(ranks: number, n: number): number {
  for (let k = COUNT[ranks]; k > n; k--) ranks &= ranks - 1;
  return ranks;
}

// For each set of ranks: how many there are, and the strength of its best
// straight, or of its best flush if they're all of one suit (0 without one).
const COUNT = new Uint8Array(SUIT + 1);
const STRAIGHT = new Int32Array(SUIT + 1);
const FLUSH = new Int32Array(SUIT + 1);
for (let ranks = 1; ranks <= SUIT; ranks++) {
  COUNT[ranks] = COUNT[ranks >> 1] + (ranks & 1);
  // A bit for each straight, the higher for the higher. The ace also counts
  // below the 2.
  const r = (ranks << 1) | (ranks >> 12);
  const runs = r & (r >> 1) & (r >> 2) & (r >> 3) & (r >> 4);
  if (runs) STRAIGHT[ranks] = value(CATEGORY.STRAIGHT, 0, top(runs));
  if (runs) FLUSH[ranks] = value(CATEGORY.STRAIGHT_FLUSH, 0, top(runs));
  else if (COUNT[ranks] >= 5) FLUSH[ranks] = value(CATEGORY.FLUSH, 0, highest(ranks, 5));
}

// The strength of the best five of seven cards: the higher, the better, and
// level hands tie, as evaluator.ts has it.
function strength(cd: number, hs: number): number {
  const c = cd & SUIT;
  const d = cd >> 13;
  const h = hs & SUIT;
  const s = hs >> 13;
  // Only one suit can have five cards, and then there's no room for a full
  // house or quads. Nor is there with a straight's five ranks.
  const flush = FLUSH[c] | FLUSH[d] | FLUSH[h] | FLUSH[s];
  if (flush) return flush;
  const ranks = c | d | h | s;
  if (STRAIGHT[ranks]) return STRAIGHT[ranks];

  const even = ranks ^ c ^ d ^ h ^ s; // the ranks held twice, or four times
  const three = ((c & d) | (h & s)) & ((c & h) | (d & s)); // three times, or four
  if (three) {
    const quads = three & even;
    if (quads) return value(CATEGORY.QUADS, quads, top(ranks ^ quads));
    const trips = top(three);
    const full = (three ^ trips) | even; // a second set of trips, or the pairs
    if (full) return value(CATEGORY.FULL_HOUSE, trips, top(full));
    return value(CATEGORY.TRIPS, trips, highest(ranks ^ trips, 2));
  }
  if (!even) return value(CATEGORY.HIGH_CARD, 0, highest(ranks, 5));
  const pairs = highest(even, 2);
  if (COUNT[pairs] === 1) return value(CATEGORY.PAIR, pairs, highest(ranks ^ pairs, 3));
  return value(CATEGORY.TWO_PAIR, pairs, top(ranks ^ pairs));
}

// What each seat wins of `pots` on average, in chips (not rounded): on each
// board, each pot goes to the best of the hands that can win it, ties split.
// `hands` has each seat's hole cards; a seat that's in no pot gets 0, and its
// cards count as unknown.
export function equityShares(pots: PotLayer[], hands: Card[][], board: Card[]): number[] {
  const seats = [...new Set(pots.flatMap((pot) => pot.eligible))];
  const known = new Set([...board, ...seats.flatMap((seat) => hands[seat])].map((c) => c.id));
  const deck = createDeck().filter((c) => !known.has(c.id));

  const handCd = Int32Array.from(hands, cdOf);
  const handHs = Int32Array.from(hands, hsOf);
  const deckCd = Int32Array.from(deck, (c) => cdOf([c]));
  const deckHs = Int32Array.from(deck, (c) => hsOf([c]));
  const strengths = new Int32Array(hands.length);
  // Counted in 60ths of a chip, so that up to six can tie in whole numbers.
  const won = new Float64Array(hands.length);
  let boards = 0;

  const showdown = (cd: number, hs: number): void => {
    boards++;
    for (const seat of seats) strengths[seat] = strength(cd | handCd[seat], hs | handHs[seat]);
    for (const { amount, eligible } of pots) {
      let best = -1;
      let tied = 0;
      for (const seat of eligible) {
        if (strengths[seat] > best) {
          best = strengths[seat];
          tied = 1;
        } else if (strengths[seat] === best) tied++;
      }
      const share = (60 * amount) / tied;
      for (const seat of eligible) if (strengths[seat] === best) won[seat] += share;
    }
  };
  // Every way to add `left` more cards, from deck[from] on.
  const deal = (from: number, left: number, cd: number, hs: number): void => {
    if (left === 0) return showdown(cd, hs);
    for (let i = from; i <= deck.length - left; i++) deal(i + 1, left - 1, cd | deckCd[i], hs | deckHs[i]);
  };
  deal(0, 5 - board.length, cdOf(board), hsOf(board));
  return Array.from(won, (w) => w / 60 / boards);
}
