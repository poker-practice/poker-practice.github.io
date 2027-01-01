//! Full-width Discounted CFR (Brown & Sandholm 2019: α = 1.5, β = 0, γ = 2)
//! on a river subgame, vectorized over all 1,326 hands of both players.
//!
//! Copied from the 6-max engine's live solver (cfr/sixmax_cfr/src/live/
//! solver.rs) and trimmed to river solves: one recursive traversal per
//! player per iteration, single-threaded, no turn passes or GPU. Each
//! traversal carries both players' reach vectors and returns the
//! traverser's counterfactual values per hand. Updates alternate between the
//! players within an iteration.
//!
//! Every line is walked every iteration, also those the opponent doesn't take
//! at the moment. They teach the traverser nothing (`terminal` returns zeros
//! there), but each iteration's strategy has to go into its averages: they are
//! what it plays if the opponent takes the line after all.
//!
//! Payoffs include the dead money of players who folded earlier in the hand
//! (`Subgame::dead`): the winner of a fold takes it, and a showdown splits
//! it, so a showdown for `s` chips each pays `s + dead/2` against every hand
//! it beats or loses to plus `dead/2` against every hand it meets.
//!
//! Re-solving is unsafe: the root ranges are taken as given. Nodes can be
//! frozen to a given strategy (the bot's own earlier actions on this street
//! keep the strategy it actually played).

use crate::cards::Card;
use crate::showdown::{fold, mask, pair_weight, Board, H};
use crate::subgame::{Kind, Subgame};

const ALPHA: f64 = 1.5;
const GAMMA: f64 = 2.0;
const NONE: usize = usize::MAX;

#[derive(Default)]
struct Arena {
    regret: Vec<f32>,
    sum: Vec<f32>,
}

impl Arena {
    fn new(n: usize) -> Arena {
        Arena { regret: vec![0.0; n], sum: vec![0.0; n] }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Train,
    /// Best response against the average strategy.
    Best,
}

#[derive(Clone, Copy)]
struct Disc {
    pos: f32,
    neg: f32,
    avg: f32,
}

/// What the recursive traversal needs besides the arena it updates.
struct Ctx<'a> {
    g: &'a Subgame,
    board: &'a Board,
    off: &'a [usize],
    frozen: &'a [Option<Vec<f32>>],
    mode: Mode,
    disc: Disc,
}

pub struct Solver<'a> {
    pub g: &'a Subgame,
    board: Board,
    /// Offset of each decision node in the arena.
    off: Vec<usize>,
    main: Arena,
    frozen: Vec<Option<Vec<f32>>>,
    /// Reach of each hand at the root, per player.
    pub ranges: [Vec<f32>; 2],
    pub iterations: u32,
}

impl<'a> Solver<'a> {
    /// `board`: the 5 river cards. `ranges` are per player (`g.seats`
    /// order); hands touching the board are zeroed. `frozen` fixes the
    /// strategy (n × H, action-major) at some nodes.
    pub fn new(g: &'a Subgame, board: &[Card], mut ranges: [Vec<f32>; 2], frozen: Vec<(u32, Vec<f32>)>) -> Solver<'a> {
        assert_eq!(board.len(), 5, "a river board");
        for r in ranges.iter_mut() {
            mask(r, board);
        }
        let nn = g.nodes.len();
        let mut off = vec![NONE; nn];
        let mut len = 0;
        for (i, nd) in g.nodes.iter().enumerate() {
            if matches!(nd.kind, Kind::Decision(_)) {
                off[i] = len;
                len += nd.n as usize * H;
            }
        }
        let mut fz = vec![None; nn];
        for (node, s) in frozen {
            assert_eq!(s.len(), g.nodes[node as usize].n as usize * H, "frozen strategy size");
            fz[node as usize] = Some(s);
        }
        Solver {
            g,
            board: Board::new([board[0], board[1], board[2], board[3], board[4]]),
            off,
            main: Arena::new(len),
            frozen: fz,
            ranges,
            iterations: 0,
        }
    }

    /// Each hand's best-response counterfactual value for `p` against the
    /// other player's average strategy (and root range).
    pub fn best_response_values(&mut self, p: usize) -> Vec<f32> {
        let disc = Disc { pos: 1.0, neg: 1.0, avg: 1.0 };
        self.walk_root(p, Mode::Best, disc)
    }

    /// Floats of solver state (regrets and strategy sums).
    pub fn size(&self) -> usize {
        2 * self.main.regret.len()
    }

    fn walk_root(&mut self, p: usize, mode: Mode, disc: Disc) -> Vec<f32> {
        let cx = Ctx { g: self.g, board: &self.board, off: &self.off, frozen: &self.frozen, mode, disc };
        walk(&cx, &mut self.main, 0, p, &self.ranges[p], &self.ranges[1 - p])
    }

    /// Run `iters` more DCFR iterations.
    pub fn run(&mut self, iters: u32) {
        for _ in 0..iters {
            self.iterations += 1;
            let t = (self.iterations - 1) as f64; // iterations already accumulated
            let tp = t.powf(ALPHA);
            let disc = Disc {
                pos: (tp / (tp + 1.0)) as f32,
                neg: 0.5, // β = 0
                avg: ((t / (t + 1.0)).powf(GAMMA)) as f32,
            };
            for p in 0..2 {
                self.walk_root(p, Mode::Train, disc);
            }
        }
    }

    /// Average strategy at a decision node (n × H, action-major; uniform
    /// where a hand has none). Frozen nodes return their fixed strategy.
    pub fn strategy(&self, node: u32) -> Vec<f32> {
        if let Some(f) = &self.frozen[node as usize] {
            return f.clone();
        }
        let nd = &self.g.nodes[node as usize];
        let n = nd.n as usize;
        let off = self.off[node as usize];
        let mut out = vec![0f32; n * H];
        normalize(&self.main.sum[off..off + n * H], n, &mut out);
        out
    }

    /// Exploitability of the average strategies, in chips per hand pair,
    /// within this subgame (frozen nodes stay fixed for both players).
    pub fn exploitability(&mut self) -> f64 {
        let disc = Disc { pos: 1.0, neg: 1.0, avg: 1.0 };
        let mut total = 0.0;
        for p in 0..2 {
            let v = self.walk_root(p, Mode::Best, disc);
            total += self.ranges[p].iter().zip(&v).map(|(&r, &x)| r as f64 * x as f64).sum::<f64>();
        }
        let pairs = pair_weight(&self.ranges[0], &self.ranges[1]);
        if pairs > 0.0 {
            // The game is constant-sum: every hand pair's payoffs add up to
            // the dead money (whoever wins the pot takes it), so the two best
            // responses together exceed it, not zero, by twice the gap.
            (total - self.g.dead as f64 * pairs) / pairs / 2.0
        } else {
            0.0
        }
    }
}

/// Regret matching (n × H, action-major). Loops run over hands innermost
/// (contiguous, vectorized).
fn regret_match(regret: &[f32], n: usize, out: &mut [f32]) {
    let mut total = [0f32; H];
    for a in 0..n {
        let r = &regret[a * H..(a + 1) * H];
        let o = &mut out[a * H..(a + 1) * H];
        for h in 0..H {
            let x = r[h].max(0.0);
            o[h] = x;
            total[h] += x;
        }
    }
    let uniform = 1.0 / n as f32;
    for a in 0..n {
        let o = &mut out[a * H..(a + 1) * H];
        for h in 0..H {
            o[h] = if total[h] > 0.0 { o[h] / total[h] } else { uniform };
        }
    }
}

/// Normalize strategy sums (n × H) into a strategy, uniform where a hand
/// has none.
fn normalize(sum: &[f32], n: usize, out: &mut [f32]) {
    let mut total = [0f32; H];
    for a in 0..n {
        let s = &sum[a * H..(a + 1) * H];
        for h in 0..H {
            total[h] += s[h];
        }
    }
    let uniform = 1.0 / n as f32;
    for a in 0..n {
        let s = &sum[a * H..(a + 1) * H];
        let o = &mut out[a * H..(a + 1) * H];
        for h in 0..H {
            o[h] = if total[h] > 0.0 { s[h] / total[h] } else { uniform };
        }
    }
}

/// The traverser's node value from its children's: the strategy's mix, or
/// the best child per hand (best response).
fn combine(cv: &[Vec<f32>], sigma: &[f32], best: bool) -> Vec<f32> {
    let mut v = vec![0f32; H];
    if best {
        v.copy_from_slice(&cv[0]);
        for c in &cv[1..] {
            for (x, y) in v.iter_mut().zip(c) {
                *x = x.max(*y);
            }
        }
    } else {
        for (a, c) in cv.iter().enumerate() {
            let s = &sigma[a * H..(a + 1) * H];
            for h in 0..H {
                v[h] += s[h] * c[h];
            }
        }
    }
    v
}

/// DCFR regret and average-strategy update at one of the traverser's nodes.
#[allow(clippy::too_many_arguments)]
fn update(ar: &mut Arena, off: usize, n: usize, cv: &[Vec<f32>], v: &[f32], sigma: &[f32], rp: &[f32], disc: Disc) {
    let Disc { pos, neg, avg } = disc;
    for (a, c) in cv.iter().enumerate().take(n) {
        let reg = &mut ar.regret[off + a * H..off + (a + 1) * H];
        for h in 0..H {
            let r = reg[h];
            reg[h] = if r > 0.0 { r * pos } else { r * neg } + c[h] - v[h];
        }
        let sum = &mut ar.sum[off + a * H..off + (a + 1) * H];
        let s = &sigma[a * H..(a + 1) * H];
        for h in 0..H {
            sum[h] = sum[h] * avg + rp[h] * s[h];
        }
    }
}

fn terminal(cx: &Ctx, node: u32, p: usize, ro: &[f32]) -> Vec<f32> {
    let nd = &cx.g.nodes[node as usize];
    let dead = cx.g.dead;
    let mut out = vec![0f32; H];
    if ro.iter().all(|&x| x == 0.0) {
        return out; // the opponent never gets here: nothing to win or lose
    }
    match nd.kind {
        Kind::Fold(w) => {
            let v = if w as usize == p { nd.contrib[1 - p] + dead } else { -nd.contrib[p] };
            fold(ro, v as f32, &mut out);
        }
        Kind::Showdown => {
            let s = nd.contrib[0].min(nd.contrib[1]) as f32;
            if dead == 0 {
                cx.board.showdown(ro, s, &mut out);
            } else {
                // Win s + dead, lose s, tie dead/2: a showdown for s + dead/2
                // plus dead/2 against every hand met (exact in f32).
                let half = 0.5f32 * dead as f32;
                cx.board.showdown(ro, s + half, &mut out);
                let mut met = vec![0f32; H];
                fold(ro, half, &mut met);
                for (x, y) in out.iter_mut().zip(&met) {
                    *x += y;
                }
            }
        }
        _ => unreachable!(),
    }
    out
}

/// Counterfactual values for `p` below `node` (no chance nodes below);
/// updates regrets and averages in Train.
fn walk(cx: &Ctx, ar: &mut Arena, node: u32, p: usize, rp: &[f32], ro: &[f32]) -> Vec<f32> {
    let g = cx.g;
    let nd = &g.nodes[node as usize];
    match nd.kind {
        Kind::Fold(_) | Kind::Showdown => terminal(cx, node, p, ro),
        Kind::Chance => unreachable!("no chance nodes in a river solve"),
        Kind::Decision(q) => {
            let n = nd.n as usize;
            let kids = g.children(nd);
            let off = cx.off[node as usize];
            let frozen = cx.frozen[node as usize].as_ref();
            let mut sigma = vec![0f32; n * H];
            match (frozen, cx.mode) {
                (Some(f), _) => sigma.copy_from_slice(f),
                (None, Mode::Train) => regret_match(&ar.regret[off..off + n * H], n, &mut sigma),
                (None, Mode::Best) => normalize(&ar.sum[off..off + n * H], n, &mut sigma),
            }
            if q as usize == p {
                let mut cv: Vec<Vec<f32>> = Vec::with_capacity(n);
                for (a, &kid) in kids.iter().enumerate() {
                    let child_rp: Vec<f32> = match cx.mode {
                        Mode::Train => rp.iter().zip(&sigma[a * H..(a + 1) * H]).map(|(r, s)| r * s).collect(),
                        Mode::Best => rp.to_vec(),
                    };
                    cv.push(walk(cx, ar, kid, p, &child_rp, ro));
                }
                let v = combine(&cv, &sigma, cx.mode == Mode::Best && frozen.is_none());
                if cx.mode == Mode::Train && frozen.is_none() {
                    update(ar, off, n, &cv, &v, &sigma, rp, cx.disc);
                }
                v
            } else {
                // Also down the options the opponent doesn't take now (see the
                // module docs).
                let mut v = vec![0f32; H];
                for (a, &kid) in kids.iter().enumerate() {
                    let s = &sigma[a * H..(a + 1) * H];
                    let child_ro: Vec<f32> = ro.iter().zip(s).map(|(r, s)| r * s).collect();
                    let c = walk(cx, ar, kid, p, rp, &child_ro);
                    for (x, y) in v.iter_mut().zip(&c) {
                        *x += y;
                    }
                }
                v
            }
        }
    }
}
