// Between real and abstract actions, as the 6-max engine does
// (cfr/sixmax_cfr/src/engine.rs: `translate`, `to_real`, `action_label`).
import type { Action, HandAction } from '../engine/game';
import type { Legal } from './replay';
import type { SmallRng } from './rng';
import { roundTiesEven, type Act } from './tree';

const isSize = (a: Act) => a.kind === 'bet' || a.kind === 'raise';

/** The abstract action (index into `acts`) a real one is read as. A real
 *  size between two of the tree's maps to one of them at random by the
 *  pseudo-harmonic mapping (Ganzfried & Sandholm 2013), seeded per action. */
export function translate(acts: readonly Act[], ha: HandAction, rng: SmallRng): number {
  const find = (pred: (a: Act) => boolean) => acts.findIndex(pred);
  const passive = () => Math.max(0, find((a) => a.kind === 'check' || a.kind === 'call'));
  if (ha.type === 'fold') {
    const f = find((a) => a.kind === 'fold');
    return f >= 0 ? f : passive();
  }
  if (ha.type === 'check' || ha.type === 'call') return passive();
  const allin = find((a) => a.kind === 'allin');
  const betBefore = ha.to - ha.added;
  const pac = ha.potBefore + (ha.currentBetBefore - betBefore);
  const f = (ha.to - ha.currentBetBefore) / Math.max(pac, 1);
  // A short stack's all-in reads as the size it is, not as the tree's
  // (deeper) all-in.
  if (ha.allin && allin >= 0 && f >= acts[allin].frac * 0.75) return allin;
  const sizes: [number, number][] = acts.flatMap((a, i) => (isSize(a) ? [[i, a.frac] as [number, number]] : []));
  // All-in is the upper neighbour for oversized bets.
  if (allin >= 0) sizes.push([allin, acts[allin].frac]);
  if (sizes.length === 0) return allin >= 0 ? allin : passive();
  sizes.sort((x, y) => x[1] - y[1]); // stable, like Rust's sort_by
  if (f <= sizes[0][1]) return sizes[0][0];
  if (f >= sizes[sizes.length - 1][1]) return sizes[sizes.length - 1][0];
  const j = sizes.findIndex((s) => s[1] >= f);
  const [[ia, a], [ib, b]] = [sizes[j - 1], sizes[j]];
  // The pseudo-harmonic probability of mapping down to A.
  const pA = ((b - f) * (1 + a)) / ((b - a) * (1 + f));
  return rng.nextF64() < pA ? ia : ib;
}

/** Rust's `f64::round`: half away from zero. */
const roundAway = (x: number) => Math.sign(x) * Math.round(Math.abs(x));

/** The real action an abstract one becomes at the current real state:
 *  bets and raises keep their pot fraction of the *real* pot. */
export function toReal(a: Act, legal: Legal, currentBet: number, pac: number): Action {
  const passive = (): Action => ({ type: legal.canCheck ? 'check' : 'call' });
  switch (a.kind) {
    case 'fold':
      return legal.canFold ? { type: 'fold' } : passive();
    case 'check':
    case 'call':
      return passive();
    case 'bet':
    case 'raise': {
      if (!legal.canRaise) return passive();
      let to = roundAway(currentBet + a.frac * pac);
      to = Math.min(Math.max(to, legal.minRaiseTo), legal.maxRaiseTo);
      if (to >= legal.maxRaiseTo) return { type: 'allin' };
      return { type: legal.opening ? 'bet' : 'raise', amount: to };
    }
    case 'allin':
      return legal.canRaise ? { type: 'allin' } : passive();
  }
}

export const sameAction = (x: Action, y: Action) => x.type === y.type && x.amount === y.amount;

export function actionLabel(a: Action): string {
  switch (a.type) {
    case 'bet':
      return `bet ${a.amount ?? 0}`;
    case 'raise':
      return `raise to ${a.amount ?? 0}`;
    case 'allin':
      return 'all-in';
    default:
      return a.type;
  }
}

/** Rust's `{:.0}` of an f32 (ties to even). */
const pct = (frac: number) => roundTiesEven(Math.fround(frac * 100));

export function actLabel(a: Act): string {
  switch (a.kind) {
    case 'bet':
      return `bet ${a.to} (${pct(a.frac)}% pot)`;
    case 'raise':
      return `raise to ${a.to} (${pct(a.frac)}% pot)`;
    case 'allin':
      return `all-in ${a.to}`;
    default:
      return a.kind;
  }
}

export function positionName(players: number, seat: number): string {
  if (players === 2) return seat === 0 ? 'BTN/SB' : seat === 1 ? 'BB' : '?';
  return ['BTN', 'SB', 'BB', 'UTG', 'MP', 'CO'][seat] ?? '?';
}
