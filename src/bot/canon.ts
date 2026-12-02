// Suit symmetry for card groups. Relabelling suits doesn't change a hand's
// group, so only one board per class is stored: the canonical one, the
// class member with the lowest colex rank. A board's row is read from its
// canonical board's row through the suit relabelling that maps it there.
// (The export checks that the engine's tables really are symmetric.)
import { boardRank, handIndex } from './cards';

/** The 24 suit relabellings: PERMS[p][suit] = new suit. */
export const PERMS: readonly (readonly number[])[] = (() => {
  const out: number[][] = [];
  const go = (cur: number[]) => {
    if (cur.length === 4) out.push(cur);
    else for (let s = 0; s < 4; s++) if (!cur.includes(s)) go([...cur, s]);
  };
  go([]);
  return out;
})();

export const permCard = (c: number, perm: readonly number[]) => perm[Math.floor(c / 13)] * 13 + (c % 13);

/** The canonical board's colex rank and every relabelling that reaches it. */
export function canonical(board: readonly number[]): { rank: number; perms: (readonly number[])[] } {
  let best = Infinity;
  let perms: (readonly number[])[] = [];
  for (const p of PERMS) {
    const r = boardRank(board.map((c) => permCard(c, p)));
    if (r < best) {
      best = r;
      perms = [p];
    } else if (r === best) perms.push(p);
  }
  return { rank: best, perms };
}

/** Hand `h`'s index after a relabelling (a table from handIndex to handIndex). */
export function permHands(perm: readonly number[]): Uint16Array {
  const out = new Uint16Array(1326);
  for (let hi = 1; hi < 52; hi++) {
    for (let lo = 0; lo < hi; lo++) out[handIndex(lo, hi)] = handIndex(permCard(lo, perm), permCard(hi, perm));
  }
  return out;
}

const permHandCache = new Map<readonly number[], Uint16Array>();
/** Cached `permHands`. */
export function handMap(perm: readonly number[]): Uint16Array {
  let m = permHandCache.get(perm);
  if (!m) permHandCache.set(perm, (m = permHands(perm)));
  return m;
}
