//! Discounted CFR on a turn subgame, on one thread in a few seconds.
//!
//! It solves the same game as the 6-max engine's turn solves (cfr/sixmax_cfr/
//! src/live/solver.rs), which take about a minute in WebAssembly. What makes it
//! quick:
//!
//! - Only the hands in a player's range are solved, about 300 of the 1,326.
//! - On each river card, each player's hands are kept weakest first, so a
//!   showdown takes a few lookups per hand in running sums (`River::meet`).
//! - Lines of the turn that lead to the same river betting go through it
//!   together, four to a vector (`Batch`).
//! - The river's average strategies aren't kept: when the river comes, it is
//!   solved again. (Tests keep them, to measure the exploitability.)
//!
//! Every line is walked every iteration, also those the opponent doesn't take
//! at the moment, and the opponent slips up now and then, for the reasons given
//! in `crate::river_solver`. Where it doesn't go, nothing can be won, so those
//! lines cost next to no time.
//!
//! Payoffs include the dead money of players who folded earlier in the hand
//! (`Subgame::dead`): the winner of a fold takes it, and a showdown splits
//! it, so a showdown for `s` chips each pays `s + dead/2` against every hand
//! it beats or loses to plus `dead/2` against every hand it meets.
//!
//! Frozen nodes are as in the river solver. A river node's regrets are kept
//! hand by hand, the turn's own action by action.

use crate::cards::Card;
use crate::hand_eval::eval7;
use crate::index::{holes, H};
use crate::lanes::{F4, LANES};
use crate::solver::{slip, Discount, Solver, TINY};
use crate::subgame::{Kind, Subgame};

/// River cards that go with a given pair of hands on a 4-card board.
const RIVERS_PER_PAIR: f32 = 44.0;
const NONE: usize = usize::MAX;
/// Room for the running sums of a showdown: 3 per hand and a few more, and at
/// most 1,081 hands fit a river board. A power of two, so that an index can
/// be masked instead of checked.
const SUMS: usize = 4096;
/// The most options at a river decision (`LiveMenu::river_in_turn`): check
/// or bet ½ pot, a pot or all-in.
const MAX_OPTIONS: usize = 4;

/// A player's hands on one river card, weakest first, and the order of the
/// running sums over them (`River::meet`).
struct Order {
    /// Each hand's place in the player's list (`TurnSolver::hands`).
    hands: Vec<u16>,
    /// The hands (places in `hands`) holding the first card, then the
    /// second, …, each card's weakest first. Two runs, summed side by side;
    /// the second starts at `split`.
    by_card: Vec<u16>,
    split: usize,
    /// Where each card's hands start and end in the sums.
    span: [[u16; 2]; 52],
}

/// Where a hand stands among the other player's, as positions in the running
/// sums: after the hands it beats, and after those and the ones it ties; in
/// all of them, and in the ones holding each of its two cards.
#[derive(Clone, Copy)]
struct Place {
    beats: u16,
    ties: u16,
    cards: [u8; 2],
    card_beats: [u16; 2],
    card_ties: [u16; 2],
    /// The same two cards in the other player's hands (one past their last
    /// if they don't have them).
    same: u16,
}

/// One river card: both players' hands on it, and how they meet.
struct River {
    order: [Order; 2],
    /// Each player's hands' places among the other's, weakest first.
    place: [Vec<Place>; 2],
    /// The cards in anyone's hands.
    cards: Vec<u8>,
}

/// A node of the river betting that a batch's lines share.
struct RiverNode {
    kind: Kind,
    kids: Vec<u16>,
    /// The options at each player's decisions before this one (where its
    /// regrets start, per hand).
    before: [usize; 2],
    /// Chips each player has put in, in each line. At a showdown both play
    /// for the smaller amount: what one put in beyond it goes back.
    chips: [F4; 2],
}

/// Up to four lines of the turn whose river betting has the same shape.
struct Batch {
    /// Each line's chance node (NONE: an unused lane).
    lines: [usize; LANES],
    nodes: Vec<RiverNode>,
    /// The options at all of each player's decisions.
    options: [usize; 2],
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    /// The other player takes every option this often on top of its strategy.
    Train { slip: f32 },
    /// Best response against the average strategies.
    Best,
}

pub struct TurnSolver {
    pub g: Subgame,
    /// Each player's hands that are solved (indices into the 1,326), and
    /// their weights at the root.
    hands: [Vec<u16>; 2],
    weight: [Vec<f32>; 2],
    /// Each hand's place in the other player's list (its length if it isn't
    /// there).
    same: [Vec<u16>; 2],
    rivers: Vec<River>,
    batches: Vec<Batch>,
    /// The nodes before the river, parents first.
    turn: Vec<usize>,
    /// Each chance node's batch and lane.
    line: Vec<(usize, usize)>,
    /// The turn's decisions: where each one's numbers start, its regrets and
    /// its strategy sums (options × hands, option by option).
    at: Vec<usize>,
    regret: Vec<f32>,
    sum: Vec<f32>,
    /// The river's: where each river card's batches start (card by card),
    /// regrets and, if kept, strategy sums.
    river_at: Vec<usize>,
    river_regret: Vec<F4>,
    river_sum: Vec<F4>,
    /// A fixed strategy at some of the turn's decisions.
    frozen: Vec<Option<Vec<f32>>>,
    scratch: Vec<F4>,
    iterations: u32,
}

/// The end of the run of node ids below `n` (the tree is built depth-first).
fn end(g: &Subgame, n: usize) -> usize {
    g.children(&g.nodes[n]).iter().map(|&k| end(g, k as usize)).max().unwrap_or(n + 1)
}

/// A decision's options, or None.
fn decision(g: &Subgame, n: usize) -> Option<(usize, usize)> {
    match g.nodes[n].kind {
        Kind::Decision(q) => Some((q as usize, g.nodes[n].n as usize)),
        _ => None,
    }
}

impl River {
    fn new(board: &[Card; 4], card: Card, hands: &[Vec<u16>; 2]) -> River {
        struct Held {
            strength: u32,
            hand: u16,
            cards: [Card; 2],
            at: u16,
        }
        let mut seven = [0, 0, board[0], board[1], board[2], board[3], card];
        let held: [Vec<Held>; 2] = std::array::from_fn(|p| {
            let mut v: Vec<Held> = Vec::with_capacity(hands[p].len());
            for (at, &hand) in hands[p].iter().enumerate() {
                let cards = holes()[hand as usize];
                if !cards.contains(&card) {
                    seven[..2].copy_from_slice(&cards);
                    v.push(Held { strength: eval7(&seven), hand, cards, at: at as u16 });
                }
            }
            v.sort_unstable_by_key(|x| (x.strength, x.hand));
            v
        });
        let order: [Order; 2] = std::array::from_fn(|p| {
            let n = held[p].len();
            let mut by_card = Vec::with_capacity(2 * n);
            let mut span = [[0u16; 2]; 52];
            let mut split = None;
            // The sums: of all n hands (n + 1 of them, from 0), then of each run.
            let mut at = n + 1;
            for c in 0..52u8 {
                if split.is_none() && by_card.len() >= n {
                    split = Some(by_card.len());
                    at += 1;
                }
                let start = by_card.len();
                by_card.extend((0..n).filter(|&i| held[p][i].cards.contains(&c)).map(|i| i as u16));
                span[c as usize] = [(at + start) as u16, (at + by_card.len()) as u16];
            }
            let split = split.unwrap_or(by_card.len());
            Order { hands: held[p].iter().map(|x| x.at).collect(), by_card, split, span }
        });
        let place: [Vec<Place>; 2] = std::array::from_fn(|p| {
            let theirs = &held[1 - p];
            held[p]
                .iter()
                .map(|x| {
                    let beats = theirs.partition_point(|y| y.strength < x.strength);
                    let ties = theirs.partition_point(|y| y.strength <= x.strength);
                    let holding = |c: Card, upto: usize| order[1 - p].span[c as usize][0] + theirs[..upto].iter().filter(|y| y.cards.contains(&c)).count() as u16;
                    Place {
                        beats: beats as u16,
                        ties: ties as u16,
                        cards: x.cards,
                        card_beats: x.cards.map(|c| holding(c, beats)),
                        card_ties: x.cards.map(|c| holding(c, ties)),
                        same: theirs[beats..ties].iter().position(|y| y.hand == x.hand).map_or(theirs.len(), |i| beats + i) as u16,
                    }
                })
                .collect()
        });
        let mut cards: Vec<u8> = held.iter().flatten().flat_map(|x| x.cards).collect();
        cards.sort_unstable();
        cards.dedup();
        River { order, place, cards }
    }

    /// For each of `p`'s hands, weakest first, `f` gets the opponent's weight
    /// it beats less the weight that beats it, and the weight it meets at all
    /// (hands that share a card never meet). `theirs`: the opponent's weight
    /// on each of its hands, then a 0.
    ///
    /// Running sums of `theirs` give the weight below and above a hand; the
    /// hands holding one of its cards come back off in the same way, from the
    /// sums over each card's hands. (The only hand holding both is the same
    /// hand, which it ties.)
    #[inline(always)]
    fn meet(&self, p: usize, theirs: &[F4], scratch: &mut [F4], mut f: impl FnMut(usize, F4, F4)) {
        let Order { by_card, split, span, .. } = &self.order[1 - p];
        let n = theirs.len() - 1;
        let sums: &mut [F4; SUMS] = (&mut scratch[..SUMS]).try_into().expect("room for the sums");
        {
            let (all, rest) = sums.split_at_mut(n + 1);
            let (first, second) = rest.split_at_mut(split + 1);
            let (one, two) = by_card.split_at(*split);
            let second = &mut second[..two.len() + 1];
            (all[0], first[0], second[0]) = (F4::ZERO, F4::ZERO, F4::ZERO);
            // Side by side: each sum waits for its last addition.
            let (mut a, mut b, mut c) = (F4::ZERO, F4::ZERO, F4::ZERO);
            let k = n.min(one.len()).min(two.len());
            let out = all[1..=k].iter_mut().zip(&mut first[1..=k]).zip(&mut second[1..=k]);
            for (((x, y), z), ((&w, &i), &j)) in out.zip(theirs.iter().zip(one).zip(two)) {
                a = a + w;
                b = b + theirs[i as usize];
                c = c + theirs[j as usize];
                (*x, *y, *z) = (a, b, c);
            }
            for (x, &w) in all[k + 1..].iter_mut().zip(&theirs[k..n]) {
                a = a + w;
                *x = a;
            }
            for (y, &i) in first[k + 1..].iter_mut().zip(&one[k..]) {
                b = b + theirs[i as usize];
                *y = b;
            }
            for (z, &j) in second[k + 1..].iter_mut().zip(&two[k..]) {
                c = c + theirs[j as usize];
                *z = c;
            }
        }
        let at = |i: u16| sums[i as usize % SUMS];
        // Each card's start + end, and end − start: its hands' weight.
        let (mut ends, mut held) = ([F4::ZERO; 64], [F4::ZERO; 64]);
        for &c in &self.cards {
            let [s, e] = span[c as usize].map(at);
            ends[c as usize % 64] = s + e;
            held[c as usize % 64] = e - s;
        }
        let total = sums[n];
        for (k, x) in self.place[p].iter().enumerate() {
            let [a, b] = x.cards.map(|c| c as usize % 64);
            let edge = at(x.beats) + at(x.ties) - total
                - (at(x.card_beats[0]) + at(x.card_ties[0]) - ends[a])
                - (at(x.card_beats[1]) + at(x.card_ties[1]) - ends[b]);
            let met = total - held[a] - held[b] + theirs[x.same as usize];
            f(k, edge, met);
        }
    }

    /// The weight each of `p`'s hands meets, without the running sums.
    #[inline(always)]
    fn met(&self, p: usize, theirs: &[F4], mut f: impl FnMut(usize, F4)) {
        let mut held = [F4::ZERO; 64];
        let mut total = F4::ZERO;
        for (x, &w) in self.place[1 - p].iter().zip(theirs) {
            let [a, b] = x.cards.map(|c| c as usize % 64);
            held[a] = held[a] + w;
            held[b] = held[b] + w;
            total = total + w;
        }
        for (k, x) in self.place[p].iter().enumerate() {
            let [a, b] = x.cards.map(|c| c as usize % 64);
            f(k, total - held[a] - held[b] + theirs[x.same as usize]);
        }
    }
}

impl TurnSolver {
    /// `g`: a turn tree; `board`: its 4 cards. `ranges`: both players'
    /// weights on the 1,326 hands (hands touching the board don't count).
    /// `frozen` fixes the strategy (options × 1,326) at some of the turn's
    /// decisions. `averages`: keep the river's average strategies, for
    /// `exploitability`.
    pub fn new(g: Subgame, board: &[Card; 4], ranges: &[Vec<f32>; 2], frozen: Vec<(u32, Vec<f32>)>, averages: bool) -> TurnSolver {
        let hands: [Vec<u16>; 2] = std::array::from_fn(|p| {
            (0..H).filter(|&h| ranges[p][h] > 0.0 && !holes()[h].iter().any(|c| board.contains(c))).map(|h| h as u16).collect()
        });
        let weight = std::array::from_fn(|p| hands[p].iter().map(|&h| ranges[p][h as usize]).collect());
        let same = std::array::from_fn(|p| hands[p].iter().map(|h| hands[1 - p].binary_search(h).unwrap_or(hands[1 - p].len()) as u16).collect());
        let rivers: Vec<River> = (0..52u8).filter(|c| !board.contains(c)).map(|c| River::new(board, c, &hands)).collect();

        let nn = g.nodes.len();
        let (batches, line) = batch(&g);
        let turn: Vec<usize> = (0..nn).filter(|&i| !g.nodes[i].river).collect();
        let mut at = vec![NONE; nn];
        let mut len = 0;
        for &i in &turn {
            if let Some((q, n)) = decision(&g, i) {
                at[i] = len;
                len += n * hands[q].len();
            }
        }
        let mut river_at = Vec::with_capacity(rivers.len() * batches.len());
        let mut river_len = 0;
        for r in &rivers {
            for b in &batches {
                river_at.push(river_len);
                river_len += (0..2).map(|p| b.options[p] * r.order[p].hands.len()).sum::<usize>();
            }
        }
        let mut fixed = vec![None; nn];
        for (node, s) in frozen {
            let (q, n) = decision(&g, node as usize).expect("a decision");
            assert_eq!(s.len(), n * H, "frozen strategy size");
            fixed[node as usize] = Some((0..n).flat_map(|a| hands[q].iter().map(move |&h| (a, h))).map(|(a, h)| s[a * H + h as usize]).collect());
        }
        // Room for a walk down the river's betting: the two players' reaches
        // and the values, per decision a vector per option (two with
        // averages), and the running sums at the end.
        let levels = batches.iter().map(|b| levels(&b.nodes, 0)).max().unwrap_or(0);
        let rows = 3 + levels * MAX_OPTIONS * if averages { 2 } else { 1 };
        let scratch = vec![F4::ZERO; rows * (hands[0].len().max(hands[1].len()) + 1) + SUMS];
        TurnSolver {
            g,
            hands,
            weight,
            same,
            rivers,
            batches,
            turn,
            line,
            at,
            regret: vec![0.0; len],
            sum: vec![0.0; len],
            river_at,
            river_regret: vec![F4::ZERO; river_len],
            river_sum: if averages { vec![F4::ZERO; river_len] } else { Vec::new() },
            frozen: fixed,
            scratch,
            iterations: 0,
        }
    }

    /// Each hand's counterfactual value when `p` best-responds to the other
    /// player's average strategy (0 for hands that weren't solved). Needs the
    /// river's averages.
    pub fn best_response_values(&mut self, p: usize) -> Vec<f32> {
        assert!(self.river_sum.len() == self.river_regret.len(), "the river's averages weren't kept");
        let v = self.pass(p, Mode::Best, Discount::NONE);
        let mut out = vec![0f32; H];
        for (&h, &x) in self.hands[p].iter().zip(&v) {
            out[h as usize] = x;
        }
        out
    }

    /// One traversal for player `p`: its counterfactual value for each of its
    /// hands. In Train it updates `p`'s regrets and averages on the way.
    ///   1. down the turn: strategies and both players' reach at every node;
    ///   2. every river card's betting, a batch of lines at a time;
    ///   3. back up the turn: values and updates.
    fn pass(&mut self, p: usize, mode: Mode, disc: Discount) -> Vec<f32> {
        let TurnSolver { g, hands, weight, same, rivers, batches, turn, line, at, regret, sum, river_at, river_regret, river_sum, frozen, scratch, .. } = self;
        let g = &*g;
        let q = 1 - p;
        let nn = g.nodes.len();
        let none = || vec![Vec::new(); nn];

        let mut reach: [Vec<Vec<f32>>; 2] = [none(), none()];
        let mut played = none();
        for x in 0..2 {
            reach[x][0] = weight[x].clone();
        }
        for &i in &*turn {
            let Some((who, n)) = decision(g, i) else { continue };
            let m = hands[who].len();
            let s = match &frozen[i] {
                Some(f) => f.clone(),
                None => shares(&(if mode == Mode::Best { &*sum } else { &*regret })[at[i]..][..n * m], n, m),
            };
            let slip = match mode {
                Mode::Train { slip } if who != p && frozen[i].is_none() => slip,
                _ => 0.0,
            };
            for (a, &kid) in g.children(&g.nodes[i]).iter().enumerate() {
                reach[1 - who][kid as usize] = reach[1 - who][i].clone();
                reach[who][kid as usize] = reach[who][i].iter().zip(&s[a * m..]).map(|(r, x)| r * (x + slip)).collect();
            }
            played[i] = s;
        }

        let averages = !river_sum.is_empty();
        let gather = |x: usize, b: &Batch| -> Vec<F4> {
            (0..hands[x].len()).map(|h| F4::new(b.lines.map(|c| if c == NONE { 0.0 } else { reach[x][c][h] }))).collect()
        };
        let theirs: Vec<Vec<F4>> = batches.iter().map(|b| gather(q, b)).collect();
        let mine: Vec<Vec<F4>> = if averages && mode != Mode::Best { batches.iter().map(|b| gather(p, b)).collect() } else { Vec::new() };
        let mut won = vec![vec![F4::ZERO; hands[p].len()]; batches.len()];
        for (c, river) in rivers.iter().enumerate() {
            let [np, nq] = [p, q].map(|x| river.order[x].hands.len());
            for (b, batch) in batches.iter().enumerate() {
                let reached = theirs[b].iter().any(|w| w.any());
                let (ro, rest) = scratch.split_at_mut(nq + 1);
                let (out, rest) = rest.split_at_mut(np);
                for (r, &h) in ro.iter_mut().zip(&river.order[q].hands) {
                    *r = theirs[b][h as usize];
                }
                ro[nq] = F4::ZERO;
                out.fill(F4::ZERO);
                let (rp, rest) = if let Some(m) = mine.get(b) {
                    let (rp, rest) = rest.split_at_mut(np);
                    for (r, &h) in rp.iter_mut().zip(&river.order[p].hands) {
                        *r = m[h as usize];
                    }
                    (&*rp, rest)
                } else {
                    (&[][..], rest)
                };
                let i = c * batches.len() + b;
                let span = river_at[i]..river_at.get(i + 1).copied().unwrap_or(river_regret.len());
                let mut walk = Walk {
                    river,
                    nodes: &batch.nodes,
                    regret: &mut river_regret[span.clone()],
                    sum: if averages { &mut river_sum[span] } else { &mut [] },
                    p,
                    dead: F4::splat(g.dead as f32),
                    half: F4::splat(0.5 * g.dead as f32),
                    mode,
                    gain: F4::splat(disc.gain - disc.loss),
                    loss: F4::splat(disc.loss),
                    avg: F4::splat(disc.avg),
                };
                walk.below(0, rp, ro, reached, out, rest);
                for (v, &h) in out.iter().zip(&river.order[p].hands) {
                    let w = &mut won[b][h as usize];
                    *w = *w + *v;
                }
            }
        }

        let mut value = none();
        for &i in turn.iter().rev() {
            let nd = &g.nodes[i];
            value[i] = match nd.kind {
                Kind::Fold(w) => {
                    let v = if w as usize == p { nd.contrib[q] + g.dead } else { -nd.contrib[p] };
                    let mut out = vec![0f32; hands[p].len()];
                    add_met(p, hands, same, &reach[q][i], v as f32, &mut out);
                    out
                }
                Kind::Chance => {
                    let (b, l) = line[i];
                    won[b].iter().map(|x| x.lanes()[l] / RIVERS_PER_PAIR).collect()
                }
                Kind::Showdown => unreachable!("a showdown before the river"),
                Kind::Decision(who) => {
                    let kids: Vec<Vec<f32>> = g.children(nd).iter().map(|&k| std::mem::take(&mut value[k as usize])).collect();
                    let m = hands[p].len();
                    let mut v = vec![0f32; m];
                    if who as usize != p {
                        for c in &kids {
                            for (x, y) in v.iter_mut().zip(c) {
                                *x += y;
                            }
                        }
                    } else if mode == Mode::Best && frozen[i].is_none() {
                        v.copy_from_slice(&kids[0]);
                        for c in &kids[1..] {
                            for (x, y) in v.iter_mut().zip(c) {
                                *x = x.max(*y);
                            }
                        }
                    } else {
                        for (a, c) in kids.iter().enumerate() {
                            for ((x, y), s) in v.iter_mut().zip(c).zip(&played[i][a * m..]) {
                                *x += s * y;
                            }
                        }
                        if mode != Mode::Best && frozen[i].is_none() {
                            for (a, c) in kids.iter().enumerate() {
                                let o = at[i] + a * m;
                                for ((r, y), x) in regret[o..o + m].iter_mut().zip(c).zip(&v) {
                                    *r = *r * if *r > 0.0 { disc.gain } else { disc.loss } + y - x;
                                }
                                for ((t, w), s) in sum[o..o + m].iter_mut().zip(&reach[p][i]).zip(&played[i][a * m..]) {
                                    *t = *t * disc.avg + w * s;
                                }
                            }
                        }
                    }
                    v
                }
            };
        }
        std::mem::take(&mut value[0])
    }
}

impl Solver for TurnSolver {
    fn tree(&self) -> &Subgame {
        &self.g
    }

    fn iterations(&self) -> u32 {
        self.iterations
    }

    fn run(&mut self, iterations: u32) {
        for _ in 0..iterations {
            self.iterations += 1;
            for p in 0..2 {
                self.pass(p, Mode::Train { slip: slip(self.iterations) }, Discount::at(self.iterations));
            }
            if self.iterations % 50 == 0 {
                let drop = |x: f32| if x.abs() < TINY { 0.0 } else { x };
                self.regret.iter_mut().for_each(|x| *x = drop(*x));
                self.river_regret.iter_mut().for_each(|x| *x = F4::new(x.lanes().map(drop)));
            }
        }
    }

    /// (Of the turn's decisions only.)
    fn strategy(&self, node: u32) -> Vec<f32> {
        let (q, n) = decision(&self.g, node as usize).expect("a decision");
        let m = self.hands[q].len();
        let s = match &self.frozen[node as usize] {
            Some(f) => f.clone(),
            None => shares(&self.sum[self.at[node as usize]..][..n * m], n, m),
        };
        let mut out = vec![1.0 / n as f32; n * H];
        for a in 0..n {
            for (&h, &x) in self.hands[q].iter().zip(&s[a * m..]) {
                out[a * H + h as usize] = x;
            }
        }
        out
    }

    /// (Only with the river's averages.)
    fn exploitability(&mut self) -> Option<f64> {
        if self.river_sum.len() != self.river_regret.len() {
            return None;
        }
        let mut total = 0.0;
        for p in 0..2 {
            let v = self.best_response_values(p);
            total += self.hands[p].iter().zip(&self.weight[p]).map(|(&h, &w)| v[h as usize] as f64 * w as f64).sum::<f64>();
        }
        let mut met = vec![0f32; self.hands[0].len()];
        add_met(0, &self.hands, &self.same, &self.weight[1], 1.0, &mut met);
        let pairs: f64 = met.iter().zip(&self.weight[0]).map(|(&m, &w)| m as f64 * w as f64).sum();
        // The game is constant-sum: every hand pair's payoffs add up to the
        // dead money (whoever wins the pot takes it), so the two best
        // responses together exceed it, not zero, by twice the gap.
        Some(if pairs > 0.0 { (total - self.g.dead as f64 * pairs) / pairs / 2.0 } else { 0.0 })
    }

    fn finish(&mut self) {
        (self.rivers, self.batches) = (Vec::new(), Vec::new());
        (self.river_regret, self.river_sum, self.scratch) = (Vec::new(), Vec::new(), Vec::new());
    }
}

/// The turn's lines to the river in batches of the same river betting, and
/// each chance node's batch and lane.
fn batch(g: &Subgame) -> (Vec<Batch>, Vec<(usize, usize)>) {
    // The shape of the betting below each chance node: its nodes' kinds and
    // options, in order.
    let mut lines: Vec<(Vec<(u8, u32)>, usize)> = (0..g.nodes.len())
        .filter(|&i| g.nodes[i].kind == Kind::Chance)
        .map(|i| {
            let root = g.children(&g.nodes[i])[0] as usize;
            let shape = g.nodes[root..end(g, root)]
                .iter()
                .map(|nd| match nd.kind {
                    Kind::Decision(q) => (q, nd.n),
                    Kind::Fold(w) => (2 + w, 0),
                    _ => (4, 0),
                })
                .collect();
            (shape, i)
        })
        .collect();
    lines.sort();
    let mut line = vec![(NONE, 0); g.nodes.len()];
    let batches = lines
        .chunk_by(|a, b| a.0 == b.0)
        .flat_map(|same| same.chunks(LANES))
        .enumerate()
        .map(|(b, chunk)| {
            for (l, x) in chunk.iter().enumerate() {
                line[x.1] = (b, l);
            }
            let chance: [usize; LANES] = std::array::from_fn(|l| chunk.get(l).map_or(NONE, |x| x.1));
            let roots = chance.map(|c| if c == NONE { NONE } else { g.children(&g.nodes[c])[0] as usize });
            let mut options = [0; 2];
            let nodes = (0..chunk[0].0.len())
                .map(|i| {
                    let nd = &g.nodes[roots[0] + i];
                    let chips = |q: usize| {
                        F4::new(roots.map(|r| {
                            if r == NONE {
                                return 0.0;
                            }
                            let nd = &g.nodes[r + i];
                            (if nd.kind == Kind::Showdown { nd.contrib[0].min(nd.contrib[1]) } else { nd.contrib[q] }) as f32
                        }))
                    };
                    let node = RiverNode {
                        kind: nd.kind,
                        kids: g.children(nd).iter().map(|&k| (k as usize - roots[0]) as u16).collect(),
                        before: options,
                        chips: [chips(0), chips(1)],
                    };
                    if let Kind::Decision(q) = nd.kind {
                        options[q as usize] += nd.n as usize;
                    }
                    node
                })
                .collect();
            Batch { lines: chance, nodes, options }
        })
        .collect();
    (batches, line)
}

/// The most decisions in a row from node `i` of a river's betting on.
fn levels(nodes: &[RiverNode], i: usize) -> usize {
    let below = nodes[i].kids.iter().map(|&k| levels(nodes, k as usize)).max().unwrap_or(0);
    below + matches!(nodes[i].kind, Kind::Decision(_)) as usize
}

/// Each hand's strategy from its regrets, or from its strategy sums: every
/// option's share of what is above 0 (uniform if nothing is). `n` options ×
/// `m` hands, option by option.
fn shares(x: &[f32], n: usize, m: usize) -> Vec<f32> {
    let mut total = vec![0f32; m];
    for a in 0..n {
        for (t, &y) in total.iter_mut().zip(&x[a * m..]) {
            *t += y.max(0.0);
        }
    }
    let uniform = 1.0 / n as f32;
    let share = |(h, &y): (usize, &f32)| if total[h] > 0.0 { y.max(0.0) / total[h] } else { uniform };
    (0..n).flat_map(|a| x[a * m..(a + 1) * m].iter().enumerate().map(share)).collect()
}

/// Adds `v` × the opponent's weight that each of `p`'s hands meets on the
/// turn.
fn add_met(p: usize, hands: &[Vec<u16>; 2], same: &[Vec<u16>; 2], theirs: &[f32], v: f32, out: &mut [f32]) {
    let mut held = [0f32; 52];
    let mut total = 0f32;
    for (&h, &w) in hands[1 - p].iter().zip(theirs) {
        for c in holes()[h as usize] {
            held[c as usize] += w;
        }
        total += w;
    }
    for ((&h, &s), x) in hands[p].iter().zip(&same[p]).zip(out) {
        let [a, b] = holes()[h as usize];
        *x += v * (total - held[a as usize] - held[b as usize] + theirs.get(s as usize).unwrap_or(&0.0));
    }
}

/// A walk of one batch's betting on one river card, for player `p`.
struct Walk<'a> {
    river: &'a River,
    nodes: &'a [RiverNode],
    /// Regrets and strategy sums at the batch's decisions: node by node (each
    /// player's by its `RiverNode::before`), hand by hand.
    regret: &'a mut [F4],
    sum: &'a mut [F4],
    p: usize,
    dead: F4,
    half: F4,
    mode: Mode,
    /// What an iteration keeps of a positive regret beyond `loss`; of any
    /// regret; and of the averages.
    gain: F4,
    loss: F4,
    avg: F4,
}

/// Runs a loop written for `N` options on the river menu's numbers of them.
macro_rules! options {
    ($n:expr, $f:ident($($x:expr),*)) => {
        match $n {
            2 => $f::<2>($($x),*),
            3 => $f::<3>($($x),*),
            4 => $f::<4>($($x),*),
            n => unreachable!("{n} options on the river of a turn solve"),
        }
    };
}

impl Walk<'_> {
    /// Adds to `out` what each of `p`'s hands wins from node `i` on, against
    /// the opponent's reach `ro` (one per hand, then a 0). `rp`: `p`'s own
    /// reach, if averages are kept. `reached`: whether any of `ro` is above 0;
    /// if not, there is nothing to win, and only `p`'s decisions are updated.
    fn below(&mut self, i: usize, rp: &[F4], ro: &[F4], reached: bool, out: &mut [F4], scratch: &mut [F4]) {
        let (nodes, river, p) = (self.nodes, self.river, self.p);
        let node = &nodes[i];
        let who = match node.kind {
            Kind::Decision(who) => who as usize,
            _ if !reached => return,
            Kind::Showdown => {
                // Win or lose what the other put in; the dead money is half
                // each's to win, and half comes back in every case.
                let (stake, half) = (node.chips[p] + self.half, self.half);
                return river.meet(p, ro, scratch, |k, edge, met| out[k] = out[k] + stake * edge + half * met);
            }
            Kind::Fold(w) => {
                let v = if w as usize == p { node.chips[1 - p] + self.dead } else { F4::ZERO - node.chips[p] };
                return river.met(p, ro, |k, met| out[k] = out[k] + v * met);
            }
            Kind::Chance => unreachable!("one river card"),
        };
        let n = node.kids.len();
        let at = (0..2).map(|x| node.before[x] * river.order[x].hands.len()).sum::<usize>();
        if who == p {
            let m = out.len();
            let here = at..at + n * m;
            let (value, scratch) = scratch.split_at_mut(n * m);
            value.fill(F4::ZERO);
            let (share, scratch) = scratch.split_at_mut(if rp.is_empty() { 0 } else { n * m });
            if !rp.is_empty() {
                options!(n, split(&self.regret[here.clone()], 0.0, rp, share, m));
                for (k, sums) in self.sum[here.clone()].chunks_exact_mut(n).enumerate() {
                    for (a, s) in sums.iter_mut().enumerate() {
                        *s = *s * self.avg + share[a * m + k];
                    }
                }
            }
            let mut a = 0;
            // Facing a bet, folding and calling come from one sweep.
            if matches!(nodes[node.kids[0] as usize].kind, Kind::Fold(_)) {
                let (fold, call) = (&nodes[node.kids[0] as usize], &nodes[node.kids[1] as usize]);
                debug_assert!(call.kind == Kind::Showdown);
                let (lost, stake, half) = (F4::ZERO - fold.chips[p], call.chips[p] + self.half, self.half);
                let (folds, calls) = value[..2 * m].split_at_mut(m);
                if reached {
                    river.meet(p, ro, scratch, |k, edge, met| {
                        folds[k] = lost * met;
                        calls[k] = stake * edge + half * met;
                    });
                }
                a = 2;
            }
            while a < n {
                let rp = if rp.is_empty() { rp } else { &share[a * m..][..m] };
                self.below(node.kids[a] as usize, rp, ro, reached, &mut value[a * m..][..m], scratch);
                a += 1;
            }
            if self.mode == Mode::Best {
                for (k, x) in out.iter_mut().enumerate() {
                    let best = (1..n).fold(value[k], |v, a| v.max(value[a * m + k]));
                    *x = *x + best;
                }
            } else {
                options!(n, learn(&mut self.regret[here], value, out, self.gain, self.loss));
            }
        } else if !reached {
            for &kid in &node.kids {
                self.below(kid as usize, rp, ro, false, out, scratch);
            }
        } else {
            let m = ro.len() - 1;
            let (reach, scratch) = scratch.split_at_mut(n * (m + 1));
            let (from, slip) = match self.mode {
                Mode::Train { slip } => (&*self.regret, slip),
                Mode::Best => (&*self.sum, 0.0),
            };
            let taken = options!(n, split(&from[at..at + n * m], slip, &ro[..m], reach, m + 1));
            for (a, &kid) in node.kids.iter().enumerate() {
                let ro = &mut reach[a * (m + 1)..][..m + 1];
                ro[m] = F4::ZERO;
                self.below(kid as usize, rp, ro, taken[a], out, scratch);
            }
        }
    }
}

/// Splits each hand's `reach` over its `N` options by `x` (regrets or strategy
/// sums, hand by hand): each option's share of what is above 0, or equal
/// shares if nothing is, and `slip` on top. Option `a`'s go to `out` from
/// `a * stride` on. Returns which options any hand takes.
#[inline(always)]
fn split<const N: usize>(x: &[F4], slip: f32, reach: &[F4], out: &mut [F4], stride: usize) -> [bool; MAX_OPTIONS] {
    let (even, slip) = (F4::splat(1.0 / N as f32), F4::splat(slip));
    let mut any = [F4::ZERO; N];
    let mut rows = out.chunks_mut(stride);
    let rows: [&mut [F4]; N] = std::array::from_fn(|_| &mut rows.next().expect("a row per option")[..reach.len()]);
    for (k, (x, &r)) in x.chunks_exact(N).zip(reach).enumerate() {
        let x: [F4; N] = std::array::from_fn(|a| x[a].max(F4::ZERO));
        let total = x.iter().fold(F4::ZERO, |t, &y| t + y);
        let (per, rest) = (r.over(total), (r * even).unless(total));
        for a in 0..N {
            let y = x[a] * per + rest + r * slip;
            any[a] = any[a] + y;
            rows[a][k] = y;
        }
    }
    std::array::from_fn(|a| a < N && any[a].any())
}

/// The traverser's decision, hand by hand: adds its value (the options'
/// values, `value`, mixed by regret matching) to `out`, and updates the
/// regrets.
#[inline(always)]
fn learn<const N: usize>(regret: &mut [F4], value: &[F4], out: &mut [F4], gain: F4, loss: F4) {
    let even = F4::splat(1.0 / N as f32);
    let m = out.len();
    let value: [&[F4]; N] = std::array::from_fn(|a| &value[a * m..][..m]);
    for (k, (r, out)) in regret.chunks_exact_mut(N).zip(out).enumerate() {
        let v: [F4; N] = std::array::from_fn(|a| value[a][k]);
        let up: [F4; N] = std::array::from_fn(|a| r[a].max(F4::ZERO));
        let (mut total, mut mixed, mut plain) = (F4::ZERO, F4::ZERO, F4::ZERO);
        for a in 0..N {
            total = total + up[a];
            mixed = mixed + up[a] * v[a];
            plain = plain + v[a];
        }
        let here = mixed.over(total) + (plain * even).unless(total);
        for a in 0..N {
            r[a] = up[a] * gain + r[a] * loss + (v[a] - here);
        }
        *out = *out + here;
    }
}
