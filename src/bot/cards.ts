// Card numbering and hand indexes shared with the 6-max engine.
// - A card is 0..51: suit·13 + rank − 2, suits c, d, h, s (createDeck order).
// - A hand (two cards) is 0..1325: C(hi, 2) + lo (the engine's hole index).
// - A board (k cards) is its colex rank: Σ C(c_i, i + 1), cards ascending.
// - A preflop class is 0..168: row·13 + col on the 13×13 grid, AA = 0,
//   suited above the diagonal (the engine's `class_of`).
import { createDeck, type Card } from '../engine/cards';

export const SUIT_ORDER = 'cdhs';
export const HANDS = 1326;

/** Card objects by number. */
export const DECK: readonly Card[] = createDeck();

export const cardNum = (c: Card): number => SUIT_ORDER.indexOf(c.suit) * 13 + c.rank - 2;
export const rankOf = (n: number): number => (n % 13) + 2;
export const suitOf = (n: number): number => Math.floor(n / 13);

/** A card id ("Ah", "10s") as a number, or -1. */
export function parseCard(id: string): number {
  const s = SUIT_ORDER.indexOf(id.slice(-1));
  const r = { J: 11, Q: 12, K: 13, A: 14 }[id.slice(0, -1)] ?? Number(id.slice(0, -1));
  return s >= 0 && Number.isInteger(r) && r >= 2 && r <= 14 ? s * 13 + r - 2 : -1;
}

/** C(n, k) for n ≤ 52, k ≤ 5. */
const BINOM: number[][] = (() => {
  const t = Array.from({ length: 53 }, () => new Array<number>(6).fill(0));
  for (let n = 0; n <= 52; n++) {
    t[n][0] = 1;
    for (let k = 1; k <= 5; k++) t[n][k] = n === 0 ? 0 : t[n - 1][k - 1] + t[n - 1][k];
  }
  return t;
})();
export const binom = (n: number, k: number): number => BINOM[n][k];

export function handIndex(a: number, b: number): number {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return (hi * (hi - 1)) / 2 + lo;
}

/** The two cards of hand `h` (ascending). */
export const HAND_CARDS: readonly (readonly [number, number])[] = (() => {
  const out: [number, number][] = new Array(HANDS);
  for (let hi = 1; hi < 52; hi++) for (let lo = 0; lo < hi; lo++) out[handIndex(lo, hi)] = [lo, hi];
  return out;
})();

export function boardRank(cards: readonly number[]): number {
  const s = [...cards].sort((x, y) => x - y);
  let r = 0;
  for (let i = 0; i < s.length; i++) r += BINOM[s[i]][i + 1];
  return r;
}

export function preflopClass(a: number, b: number): number {
  const ra = rankOf(a);
  const rb = rankOf(b);
  const [hi, lo] = ra >= rb ? [ra, rb] : [rb, ra];
  const suited = suitOf(a) === suitOf(b);
  const [row, col] = hi === lo || suited ? [14 - hi, 14 - lo] : [14 - lo, 14 - hi];
  return row * 13 + col;
}

/** "AA", "AKs", "72o". */
export function className(c: number): string {
  const ch = (i: number) => 'AKQJT98765432'[i];
  const [row, col] = [Math.floor(c / 13), c % 13];
  return row === col ? ch(row) + ch(col) : row < col ? `${ch(row)}${ch(col)}s` : `${ch(col)}${ch(row)}o`;
}
