//! Discounted CFR on the flop's betting. Where the betting ends and a turn
//! card would come, a small net says what every hand is worth from there on
//! (`super::flop_net`), so a solve takes about a second in a browser.
//!
//! - The net is asked in one round of `ASK_EVERY`, about both players'
//!   average ranges so far. In between, a line is worth the all-in equity of
//!   the current ranges plus what the net last said betting adds. (Asked
//!   about the current round's ranges instead, the play goes wrong.)
//! - All-ins are settled by the exact equity over every turn and river.
//! - Both players learn in every round, on every line: regrets never go
//!   below 0 and fade (α = 1.5); the average strategy weights round t by t².
//! - Only the hands in a player's range are solved.
//! - A frozen decision (one the bot has already made) keeps its strategy.

use std::sync::Arc;

use super::flop_net::{depth, Net, Spot};
use super::lanes::{floats, floats_mut, F4, LANES};
use super::showdown::H;
use super::subgame::{Kind, Subgame};

/// The rounds of a solve.
pub const FLOP_ITERATIONS: u32 = 240;
const ASK_EVERY: u32 = 12;

/// The most chips left to bet at the start of the flop, in pots, that the
/// net can judge: it has seen no deeper stacks. Deeper flops aren't solved.
pub const MAX_DEPTH: f64 = 45.0;

enum Node {
    Decision { player: usize, kids: Vec<usize>, frozen: bool },
    /// The turn card comes.
    Turn,
    /// All-in: the chips each plays for, with half the dead money.
    AllIn(f32),
    /// The winner, and the chips it gains, with half the dead money.
    Fold(usize, f32),
}

pub struct FlopSolver {
    spot: Arc<Spot>,
    net: Arc<Net>,
    nodes: Vec<Node>,
    /// The lines that lead to the turn: their nodes, pots and depths.
    pub lines: Vec<usize>,
    pots: Vec<f32>,
    depths: Vec<[f32; 8]>,
    allins: Vec<usize>,
    /// Per decision, action by action, a row of its player's hands.
    regret: Vec<Vec<F4>>,
    average: Vec<Vec<F4>>,
    now: Vec<Vec<F4>>,
    /// Per node: both players' ranges there, and what each hand is worth.
    reach: Vec<[Vec<F4>; 2]>,
    value: Vec<[Vec<F4>; 2]>,
    /// Per line: both ranges added up over the rounds, and what the net says
    /// betting adds to each hand's equity.
    pub ranges: [Vec<F4>; 2],
    adds: [Vec<F4>; 2],
    iteration: u32,
}

/// Whether the tree's player 1 acts first. The net takes the first to act as
/// player 0.
pub fn swapped(g: &Subgame) -> bool {
    g.nodes[0].kind == Kind::Decision(1)
}

impl FlopSolver {
    /// `g`: the flop's betting (`subgame::build`). `spot`: the flop with the
    /// two ranges, the first to act's first. `frozen`: decision nodes and the
    /// strategy played there (`n × 1,326`, option-major).
    pub fn new(net: Arc<Net>, spot: Arc<Spot>, g: &Subgame, frozen: &[(u32, Vec<f32>)]) -> FlopSolver {
        let swapped = swapped(g);
        let side = |q: u8| (q as usize) ^ usize::from(swapped);
        let st = [spot.stride(0), spot.stride(1)];
        // The chips each can put in at most, over the whole hand.
        let cap = g.nodes.iter().map(|n| n.contrib[0].min(n.contrib[1])).max().unwrap_or(0);
        let (mut nodes, mut lines, mut pots, mut depths, mut allins) = (vec![], vec![], vec![], vec![], vec![]);
        for (i, n) in g.nodes.iter().enumerate() {
            let low = n.contrib[0].min(n.contrib[1]);
            let pot = (2 * low + g.dead) as f32;
            nodes.push(match n.kind {
                Kind::Decision(q) => Node::Decision { player: side(q), kids: g.children(n).iter().map(|&k| k as usize).collect(), frozen: false },
                Kind::Chance => {
                    lines.push(i);
                    pots.push(pot);
                    depths.push(depth((cap - low) as f32 / pot));
                    Node::Turn
                }
                Kind::Showdown => {
                    allins.push(i);
                    Node::AllIn(pot)
                }
                Kind::Fold(q) => Node::Fold(side(q), n.contrib[1 - q as usize] as f32 + g.dead as f32 / 2.0),
            });
        }
        let rows = |i: usize| match &nodes[i] {
            Node::Decision { player, kids, .. } => vec![F4::ZERO; kids.len() * st[*player]],
            _ => vec![],
        };
        let regret: Vec<Vec<F4>> = (0..nodes.len()).map(rows).collect();
        let each = || (0..nodes.len()).map(|_| [vec![F4::ZERO; st[0]], vec![F4::ZERO; st[1]]]).collect::<Vec<_>>();
        let per_line = || [0, 1].map(|p: usize| vec![F4::ZERO; lines.len() * st[p]]);
        let mut s = FlopSolver {
            net,
            average: regret.clone(),
            now: regret.clone(),
            regret,
            reach: each(),
            value: each(),
            ranges: per_line(),
            adds: per_line(),
            spot,
            nodes,
            lines,
            pots,
            depths,
            allins,
            iteration: 0,
        };
        for (i, play) in frozen {
            let i = *i as usize;
            let Node::Decision { player, kids, frozen } = &mut s.nodes[i] else { continue };
            *frozen = true;
            for a in 0..kids.len() {
                let row = floats_mut(&mut s.now[i][a * st[*player]..(a + 1) * st[*player]]);
                for (x, &h) in row.iter_mut().zip(&s.spot.hands[*player]) {
                    *x = play[a * H + h as usize];
                }
            }
        }
        s
    }

    /// Rounds so far.
    pub fn iterations(&self) -> u32 {
        self.iteration
    }

    pub fn run(&mut self, rounds: u32) {
        for _ in 0..rounds {
            self.round();
        }
    }

    fn round(&mut self) {
        self.iteration += 1;
        let t = self.iteration as f32;
        let weight = F4::splat(t * t);
        self.forward(weight);
        self.turns();
        self.allins();
        self.folds();
        let past = (t - 1.0) * (t - 1.0).sqrt();
        self.back(F4::splat(past / (past + 1.0)));
    }

    /// This round's strategies, and the ranges they lead to.
    fn forward(&mut self, weight: F4) {
        for p in 0..2 {
            self.reach[0][p].copy_from_slice(&self.spot.weight[p]);
        }
        for i in 0..self.nodes.len() {
            let Node::Decision { player: p, kids, frozen } = &self.nodes[i] else { continue };
            let (p, n, w) = (*p, kids.len(), self.spot.stride(*p));
            if !frozen {
                let even = F4::splat(1.0 / n as f32);
                for h in 0..w {
                    let sum = (0..n).fold(F4::ZERO, |s, a| s + self.regret[i][a * w + h]);
                    let rest = even.unless(sum);
                    for a in 0..n {
                        self.now[i][a * w + h] = self.regret[i][a * w + h].over(sum) + rest;
                    }
                }
            }
            let here = std::mem::take(&mut self.reach[i]);
            for (a, &k) in kids.iter().enumerate() {
                self.reach[k][1 - p].copy_from_slice(&here[1 - p]);
                let (play, avg) = (&self.now[i][a * w..(a + 1) * w], &mut self.average[i][a * w..(a + 1) * w]);
                for (((to, x), s), avg) in self.reach[k][p].iter_mut().zip(&here[p]).zip(play).zip(avg) {
                    *to = *x * *s;
                    *avg = *avg + weight * *to;
                }
            }
            self.reach[i] = here;
        }
        for (l, &i) in self.lines.iter().enumerate() {
            for p in 0..2 {
                let w = self.spot.stride(p);
                for (sum, x) in self.ranges[p][l * w..].iter_mut().zip(&self.reach[i][p]) {
                    *sum = *sum + weight * *x;
                }
            }
        }
    }

    /// The equity of every hand of `p` in the nodes `at`, against the other's
    /// range there.
    fn equities(&self, p: usize, at: &[usize]) -> Vec<F4> {
        let mut x = Vec::with_capacity(at.len() * self.spot.stride(1 - p));
        for &i in at {
            x.extend_from_slice(&self.reach[i][1 - p]);
        }
        let mut y = vec![F4::ZERO; at.len() * self.spot.stride(p)];
        self.spot.equity[p].apply(&x, self.spot.stride(1 - p), &mut y);
        y
    }

    /// Lines that lead to the turn.
    fn turns(&mut self) {
        if self.lines.is_empty() {
            return;
        }
        if (self.iteration - 1) % ASK_EVERY == 0 {
            let says = self.spot.ask(&self.net, &self.ranges, &self.depths);
            for (p, says) in says.into_iter().enumerate() {
                let (w, wo) = (self.spot.stride(p), self.spot.stride(1 - p));
                let mut r = self.ranges[1 - p].clone();
                for row in r.chunks_exact_mut(wo) {
                    let by = F4::splat(1.0 / floats(row).iter().sum::<f32>().max(1e-12));
                    row.iter_mut().for_each(|x| *x = *x * by);
                }
                let mut eq = vec![F4::ZERO; self.lines.len() * w];
                self.spot.equity[p].apply(&r, wo, &mut eq);
                for ((a, s), e) in self.adds[p].iter_mut().zip(says).zip(eq) {
                    *a = s - e;
                }
            }
        }
        for p in 0..2 {
            let w = self.spot.stride(p);
            let eq = self.equities(p, &self.lines);
            for (l, &i) in self.lines.iter().enumerate() {
                let there = F4::splat(floats(&self.reach[i][1 - p]).iter().sum());
                let pot = F4::splat(self.pots[l]);
                for ((v, e), a) in self.value[i][p].iter_mut().zip(&eq[l * w..]).zip(&self.adds[p][l * w..]) {
                    *v = pot * (*e + *a * there);
                }
            }
        }
    }

    fn allins(&mut self) {
        if self.allins.is_empty() {
            return;
        }
        for p in 0..2 {
            let w = self.spot.stride(p);
            let eq = self.equities(p, &self.allins);
            for (l, &i) in self.allins.iter().enumerate() {
                let Node::AllIn(pot) = self.nodes[i] else { unreachable!() };
                for (v, e) in self.value[i][p].iter_mut().zip(&eq[l * w..]) {
                    *v = F4::splat(pot) * *e;
                }
            }
        }
    }

    fn folds(&mut self) {
        for i in 0..self.nodes.len() {
            let Node::Fold(winner, gain) = self.nodes[i] else { continue };
            for p in 0..2 {
                let gain = if p == winner { gain } else { -gain };
                let v = floats_mut(&mut self.value[i][p]);
                self.spot.meets(p, &self.reach[i][1 - p], |h, x| v[h] = gain * x);
            }
        }
    }

    /// The decisions' values, last to first, and what each hand learns.
    fn back(&mut self, keep: F4) {
        for i in (0..self.nodes.len()).rev() {
            let Node::Decision { player: p, kids, frozen } = &self.nodes[i] else { continue };
            let (p, w) = (*p, self.spot.stride(*p));
            let mut v = std::mem::take(&mut self.value[i]);
            v.iter_mut().flatten().for_each(|x| *x = F4::ZERO);
            for (a, &k) in kids.iter().enumerate() {
                for ((x, y), s) in v[p].iter_mut().zip(&self.value[k][p]).zip(&self.now[i][a * w..]) {
                    *x = *x + *s * *y;
                }
                for (x, y) in v[1 - p].iter_mut().zip(&self.value[k][1 - p]) {
                    *x = *x + *y;
                }
            }
            if !frozen {
                for (a, &k) in kids.iter().enumerate() {
                    for ((r, y), x) in self.regret[i][a * w..].iter_mut().zip(&self.value[k][p]).zip(&v[p]) {
                        *r = (*r * keep + *y - *x).max(F4::ZERO);
                    }
                }
            }
            self.value[i] = v;
        }
    }

    /// The average strategy at a decision of the tree: `n × 1,326`,
    /// option-major. Hands outside the range play every option equally often.
    pub fn strategy(&self, node: u32) -> Vec<f32> {
        let i = node as usize;
        let Node::Decision { player: p, kids, frozen } = &self.nodes[i] else { return vec![] };
        let (n, w) = (kids.len(), self.spot.stride(*p));
        let mut out = vec![1.0 / n as f32; n * H];
        let rows = floats(if *frozen { &self.now[i] } else { &self.average[i] });
        for (k, &h) in self.spot.hands[*p].iter().enumerate() {
            let x = |a: usize| rows[a * w * LANES + k];
            let sum: f32 = (0..n).map(x).sum();
            if sum > 0.0 {
                for a in 0..n {
                    out[a * H + h as usize] = x(a) / sum;
                }
            }
        }
        out
    }
}
