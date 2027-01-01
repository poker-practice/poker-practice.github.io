//! Discounted CFR on a river subgame of two to six players, on one thread.
//!
//! With two it solves the same game as the 6-max engine's river solves (cfr/
//! sixmax_cfr/src/live/solver.rs), which take about a second in WebAssembly, in
//! a twentieth of the time. What makes it quick:
//!
//! - Only the hands in a player's range are solved, four to a vector.
//! - They are kept weakest first, so what a hand beats of another player's
//!   is a running sum (`Walk::look`).
//! - To player `p`, who is being updated, an opponent comes down to a few
//!   numbers per hand of `p`'s (`Seen`). Opponents with nothing left to
//!   decide are multiplied into one, which every end below then shares.
//!
//! The opponents' hands are taken as independent of each other: each of them
//! is only known not to hold `p`'s cards. That turns a showdown into a product
//! over the opponents, however many there are. It is exact with two players.
//! With more, it lets two opponents hold the same card, and the players'
//! shares of a pot add up to a little more than the pot (about 3% with three
//! players, 7% with four).
//!
//! Ties: a hand that ties with k opponents and beats the rest gets 1/(k + 1)
//! of the pot, which is ∫₀¹ xᵏ dx. So against all of them it gets
//! ∫₀¹ Π (beaten + x · tied) dx, and a few points x give that exactly
//! (`points`).
//!
//! Values count from a decision on: the chips a hand goes on to win, less
//! those it still puts in. So a fold is worth 0.
//!
//! Every line is walked every iteration, also those an opponent doesn't take
//! at the moment. They teach `p` nothing, but each iteration's strategy has to
//! go into its averages: they are what it plays if the opponent takes the line
//! after all (`Walk::untaken`). And for the lines that are never worth taking,
//! the opponents slip up in every tenth iteration, each taking every option
//! with all its hands a little (`SLIP`), so that `p` has an answer to those
//! too.
//!
//! Re-solving is unsafe: the root ranges are taken as given. Decisions can be
//! frozen to a given strategy (the bots' earlier ones on this street keep the
//! strategy that was played).

use crate::cards::Card;
use crate::hand_eval::eval7;
use crate::index::{holes, H};
use crate::lanes::{F4, LANES};
use crate::rules::{ActionType, SEATS};
use crate::solver::{Discount, Solver, TINY};
use crate::subgame::{Kind, Subgame};

/// What share of a hand slips into each option, and in which iterations.
const SLIP: f32 = 1e-5;
const SLIP_EVERY: u32 = 10;
const NONE: usize = usize::MAX;

/// A player's hands on this board, weakest first. The last vector is filled up
/// with hands that no one holds.
struct Hands {
    /// Indices into the 1,326 (H for the filling).
    id: Vec<u16>,
    cards: Vec<[Card; 2]>,
    strength: Vec<u32>,
    /// Their weight at the root, 1 in all.
    weight: Vec<F4>,
}

impl Hands {
    fn new(board: &[Card; 5], range: &[f32]) -> Hands {
        let mut seven = [0, 0, board[0], board[1], board[2], board[3], board[4]];
        let mut held: Vec<(u32, u16)> = Vec::new();
        for (h, cards) in holes().iter().enumerate() {
            if range[h] > 0.0 && !cards.iter().any(|c| board.contains(c)) {
                seven[..2].copy_from_slice(cards);
                held.push((eval7(&seven), h as u16));
            }
        }
        held.sort_unstable();
        let total: f32 = held.iter().map(|x| range[x.1 as usize]).sum();
        held.resize(held.len().next_multiple_of(LANES), (u32::MAX, H as u16));
        let weight = |h: u16| range.get(h as usize).map_or(0.0, |w| w / total);
        Hands {
            id: held.iter().map(|x| x.1).collect(),
            cards: held.iter().map(|x| holes().get(x.1 as usize).copied().unwrap_or([52, 53])).collect(),
            strength: held.iter().map(|x| x.0).collect(),
            weight: held.chunks(LANES).map(|x| F4::new(std::array::from_fn(|l| weight(x[l].1)))).collect(),
        }
    }
}

/// How a player's hands stand against another player's.
struct Versus {
    runs: Vec<Run>,
    /// Each hand's place among the other player's (their number, if it isn't
    /// one of them).
    same: Vec<u16>,
}

/// Hands `from..to`, equally strong: they beat the other player's first
/// `beats` hands and tie with the others of the first `ties`.
struct Run {
    from: u16,
    to: u16,
    beats: u16,
    ties: u16,
}

impl Versus {
    fn new(me: &Hands, them: &Hands) -> Versus {
        let mut place = vec![them.id.len() as u16; H + 1];
        for (i, &h) in them.id.iter().enumerate().filter(|x| (*x.1 as usize) < H) {
            place[h as usize] = i as u16;
        }
        let mut from = 0;
        let runs = me
            .strength
            .chunk_by(|a, b| a == b)
            .map(|run| {
                let below = |tied: bool| them.strength.partition_point(|&s| s < run[0] || tied && s == run[0]) as u16;
                from += run.len() as u16;
                Run { from: from - run.len() as u16, to: from, beats: below(false), ties: below(true) }
            })
            .collect();
        Versus { runs, same: me.id.iter().map(|&h| place[h as usize]).collect() }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    /// The opponents take every option this often on top of their strategies.
    Train { slip: f32 },
    /// The average strategies.
    Mean,
    /// Best response against the average strategies.
    Best,
}

/// What each of `p`'s hands sees of an opponent's weight, or of several
/// opponents' (the product of theirs). Row 0: how much of it the hand meets
/// (hands that share a card never meet). The other rows: how much it beats,
/// with what it ties counted x times, at each of the `points`.
#[derive(Clone, Copy)]
struct Seen<'a, const N: usize>([&'a [F4]; N]);

impl<'a, const N: usize> Seen<'a, N> {
    fn rows(x: &'a [F4]) -> Seen<'a, N> {
        let n = x.len() / N;
        Seen(std::array::from_fn(|j| &x[j * n..][..n]))
    }

    /// The same of an opponent who can't win (any more).
    fn out_of_it(self) -> Seen<'a, N> {
        Seen([self.0[0]; N])
    }
}

/// The product of `factors`, in `room` if there is more than one.
fn product<'a, const N: usize>(factors: &[Seen<'a, N>], room: &'a mut [F4]) -> Seen<'a, N> {
    let [first, second, rest @ ..] = factors else { return factors[0] };
    let n = first.0[0].len();
    let room = &mut room[..N * n];
    for (j, out) in room.chunks_exact_mut(n).enumerate() {
        for ((o, &x), &y) in out.iter_mut().zip(first.0[j]).zip(second.0[j]) {
            *o = x * y;
        }
        for f in rest {
            for (o, &x) in out.iter_mut().zip(f.0[j]) {
                *o = *o * x;
            }
        }
    }
    Seen::rows(room)
}

/// The rows `Seen` needs with this many players: n points are exact for a
/// product over up to 2n − 1 opponents.
fn seen_rows(players: usize) -> usize {
    1 + players.div_ceil(2)
}

/// The points x and their weights that go with `seen_rows` (Gauss's), for the
/// integral over the ties (see the module docs).
fn points(seen_rows: usize) -> &'static [(f32, f32)] {
    match seen_rows {
        2 => &[(0.5, 1.0)],
        3 => &[(0.211_324_87, 0.5), (0.788_675_13, 0.5)],
        _ => &[(0.112_701_665, 5.0 / 18.0), (0.5, 8.0 / 18.0), (0.887_298_35, 5.0 / 18.0)],
    }
}

/// `p`'s opponents, on the way down the tree.
#[derive(Clone, Copy)]
struct Opponents<'a, const N: usize> {
    /// The weight each one's hands get here with.
    reach: [&'a [F4]; SEATS],
    seen: [Seen<'a, N>; SEATS],
    /// The ones who may still act, a bit each.
    left: u8,
    /// The product of the others, if there are any.
    done: Option<Seen<'a, N>>,
}

impl<'a, const N: usize> Opponents<'a, N> {
    /// Calls `f` with the product's factors, those of `of` taken singly.
    fn factors<T>(&self, of: u8, f: impl FnOnce(&[Seen<'a, N>]) -> T) -> T {
        let mut out = [Seen([&[][..]; N]); SEATS];
        let mut n = 0;
        let singly = (0..SEATS).filter(|q| of >> q & 1 == 1).map(|q| self.seen[q]);
        for x in self.done.into_iter().chain(singly) {
            out[n] = x;
            n += 1;
        }
        f(&out[..n])
    }
}

/// A weight by hand, summed up: all of it, and the part with each card.
struct Sum {
    all: F4,
    with: [F4; 64],
}

impl Sum {
    #[inline(always)]
    fn add(&mut self, weight: &[F4], cards: &[[Card; 2]]) {
        for (&w, hand) in weight.iter().zip(cards) {
            self.all = self.all + w;
            for c in hand {
                let x = &mut self.with[*c as usize % 64];
                *x = *x + w;
            }
        }
    }

    /// The part that a hand with these cards meets, less what holds both of
    /// them: that is the same hand.
    #[inline(always)]
    fn met(&self, [a, b]: [Card; 2]) -> F4 {
        self.all - self.with[a as usize % 64] - self.with[b as usize % 64]
    }
}

pub struct RiverSolver {
    pub g: Subgame,
    hands: Vec<Hands>,
    /// Each player's hands against each other player's.
    versus: Vec<Vec<Versus>>,
    /// Who still decides something at or below each node, a bit each.
    acts: Vec<u8>,
    /// Where each decision's numbers start: its regrets and its strategy sums
    /// (a row of the player's hands per option).
    at: Vec<usize>,
    regret: Vec<F4>,
    sum: Vec<F4>,
    frozen: Vec<Option<Vec<F4>>>,
    scratch: Vec<F4>,
    iterations: u32,
}

impl RiverSolver {
    /// `g`: a river tree; `board`: its 5 cards. `ranges`: every player's
    /// weights on the 1,326 hands (hands touching the board don't count; some
    /// other must be there). `frozen` fixes the strategy (options × 1,326) at
    /// some decisions.
    pub fn new(g: Subgame, board: &[Card; 5], ranges: &[Vec<f32>], frozen: Vec<(u32, Vec<f32>)>) -> RiverSolver {
        assert_eq!(g.seats.len(), ranges.len(), "a range per player");
        let hands: Vec<Hands> = ranges.iter().map(|r| Hands::new(board, r)).collect();
        let versus = hands.iter().map(|me| hands.iter().map(|them| Versus::new(me, them)).collect()).collect();
        let nn = g.nodes.len();
        let (mut acts, mut levels) = (vec![0u8; nn], vec![0usize; nn]);
        let (mut at, mut len) = (vec![NONE; nn], 0);
        // Children come after their parents.
        for i in (0..nn).rev() {
            let nd = &g.nodes[i];
            let Kind::Decision(q) = nd.kind else { continue };
            acts[i] = g.children(nd).iter().fold(1 << q, |all, &k| all | acts[k as usize]);
            levels[i] = 1 + g.children(nd).iter().map(|&k| levels[k as usize]).max().unwrap_or(0);
            at[i] = len;
            len += nd.n as usize * hands[q as usize].weight.len();
        }
        let mut fixed = vec![None; nn];
        for (node, s) in frozen {
            let nd = &g.nodes[node as usize];
            let Kind::Decision(q) = nd.kind else { panic!("a frozen node that isn't a decision") };
            assert_eq!(s.len(), nd.n as usize * H, "frozen strategy size");
            let row = |of: &[f32]| hands[q as usize].id.chunks(LANES).map(|x| F4::new(std::array::from_fn(|l| of.get(x[l] as usize).copied().unwrap_or(0.0)))).collect::<Vec<F4>>();
            fixed[node as usize] = Some(s.chunks(H).flat_map(row).collect());
        }
        // Room for a walk down the tree: what `p` sees of everyone at the
        // root; at each level a product, and up to 2 rows or what `p` sees per
        // option and 2 more rows; and `Walk::look`'s numbers by hand.
        let wide = hands.iter().map(|x| x.weight.len()).max().unwrap_or(0);
        let options = g.nodes.iter().map(|x| x.n as usize).max().unwrap_or(0);
        let seen = seen_rows(hands.len());
        let rows = hands.len() * seen + levels[0] * (seen + options * (seen + 1) + 2) + LANES * (seen + 1);
        RiverSolver { hands, versus, acts, at, regret: vec![F4::ZERO; len], sum: vec![F4::ZERO; len], frozen: fixed, scratch: vec![F4::ZERO; rows * wide + 1], iterations: 0, g }
    }

    /// Each hand's value when `p` best-responds to the others' average
    /// strategies: what it wins, times the weight it meets when everyone's
    /// range weighs 1 (0 for hands that weren't solved).
    pub fn best_response_values(&mut self, p: usize) -> Vec<f32> {
        let (won, _) = self.pass(p, Mode::Best, Discount::NONE);
        let mut out = vec![0f32; H + 1];
        for (&h, x) in self.hands[p].id.iter().zip(won.iter().flat_map(|x| x.lanes())) {
            out[h as usize] = x;
        }
        out.truncate(H);
        out
    }

    /// One traversal for player `p`: for each of its hands, what it wins times
    /// the weight it meets, and that weight. In Train it updates `p`'s regrets
    /// and averages on the way.
    fn pass(&mut self, p: usize, mode: Mode, disc: Discount) -> (Vec<F4>, Vec<F4>) {
        match seen_rows(self.hands.len()) {
            2 => self.walk::<2>(p, mode, disc),
            3 => self.walk::<3>(p, mode, disc),
            _ => self.walk::<4>(p, mode, disc),
        }
    }

    fn walk<const N: usize>(&mut self, p: usize, mode: Mode, disc: Discount) -> (Vec<F4>, Vec<F4>) {
        let RiverSolver { g, hands, versus, acts, at, regret, sum, frozen, scratch, .. } = self;
        let n = hands[p].weight.len();
        let (mut won, mut met) = (vec![F4::ZERO; n], vec![F4::splat(1.0); n]);
        let mut walk = Walk::<N> { g, hands, versus: &versus[p], acts, at, regret, sum, frozen, p, mode, disc };
        let mut opps = Opponents { reach: [&[]; SEATS], seen: [Seen([&[]; N]); SEATS], left: 0, done: None };
        let mut room = &mut scratch[..];
        for q in (0..hands.len()).filter(|&q| q != p) {
            let (seen, rest) = room.split_at_mut(N * n);
            walk.look(q, &hands[q].weight, seen, rest);
            (opps.reach[q], opps.seen[q], opps.left) = (&hands[q].weight, Seen::rows(seen), opps.left | 1 << q);
            for (m, &x) in met.iter_mut().zip(opps.seen[q].0[0]) {
                *m = *m * x;
            }
            room = rest;
        }
        walk.below(0, &hands[p].weight, &opps, &mut won, room);
        (won, met)
    }
}

impl Solver for RiverSolver {
    fn tree(&self) -> &Subgame {
        &self.g
    }

    fn iterations(&self) -> u32 {
        self.iterations
    }

    fn run(&mut self, iterations: u32) {
        for _ in 0..iterations {
            self.iterations += 1;
            let slip = if self.iterations % SLIP_EVERY == 0 { SLIP } else { 0.0 };
            for p in 0..self.hands.len() {
                self.pass(p, Mode::Train { slip }, Discount::at(self.iterations));
            }
            if self.iterations % 50 == 0 {
                self.regret.iter_mut().for_each(|x| *x = F4::new(x.lanes().map(|x| if x.abs() < TINY { 0.0 } else { x })));
            }
        }
    }

    fn strategy(&self, node: u32) -> Vec<f32> {
        let nd = &self.g.nodes[node as usize];
        let Kind::Decision(q) = nd.kind else { panic!("not a decision") };
        let (n, hands) = (nd.n as usize, &self.hands[q as usize]);
        let m = hands.weight.len();
        let mut rows = vec![F4::ZERO; n * m];
        match &self.frozen[node as usize] {
            Some(f) => rows.copy_from_slice(f),
            None => shares(&self.sum[self.at[node as usize]..][..n * m], &mut rows, n),
        }
        let mut out = vec![1.0 / n as f32; n * H];
        for (out, row) in out.chunks_mut(H).zip(rows.chunks(m)) {
            for (&h, x) in hands.id.iter().zip(row.iter().flat_map(|x| x.lanes())).filter(|x| (*x.0 as usize) < H) {
                out[h as usize] = x;
            }
        }
        out
    }

    fn exploitability(&mut self) -> Option<f64> {
        let players = self.hands.len();
        let gains = (0..players).map(|p| {
            let (best, met) = self.pass(p, Mode::Best, Discount::NONE);
            let (mean, _) = self.pass(p, Mode::Mean, Discount::NONE);
            let total = |x: &[F4]| -> f64 { x.iter().zip(&self.hands[p].weight).flat_map(|(&x, &w)| (x * w).lanes()).map(f64::from).sum() };
            let deals = total(&met);
            if deals > 0.0 { (total(&best) - total(&mean)) / deals } else { 0.0 }
        });
        Some(gains.sum::<f64>() / players as f64)
    }

    fn finish(&mut self) {
        (self.regret, self.scratch) = (Vec::new(), Vec::new());
    }
}

/// Each hand's strategy from its regrets, or from its strategy sums: every
/// option's share of what is above 0 (uniform if nothing is). `n` options, a
/// row each.
fn shares(x: &[F4], out: &mut [F4], n: usize) {
    let m = x.len() / n;
    let uniform = F4::splat(1.0 / n as f32);
    for k in 0..m {
        let mut total = F4::ZERO;
        for a in 0..n {
            let y = x[a * m + k].max(F4::ZERO);
            out[a * m + k] = y;
            total = total + y;
        }
        let even = uniform.unless(total);
        for a in 0..n {
            let y = &mut out[a * m + k];
            *y = y.over(total) + even;
        }
    }
}

/// A walk of the tree for player `p`.
struct Walk<'a, const N: usize> {
    g: &'a Subgame,
    hands: &'a [Hands],
    /// `p`'s hands against each player's.
    versus: &'a [Versus],
    acts: &'a [u8],
    at: &'a [usize],
    regret: &'a mut [F4],
    sum: &'a mut [F4],
    frozen: &'a [Option<Vec<F4>>],
    p: usize,
    mode: Mode,
    disc: Discount,
}

impl<const N: usize> Walk<'_, N> {
    fn training(&self) -> bool {
        matches!(self.mode, Mode::Train { .. })
    }

    /// What `p`'s hands see of player `q` with each of some weights: `reach`
    /// has a row of `q`'s hands for each, `seen` gets `Seen`'s rows.
    fn look(&self, q: usize, reach: &[F4], seen: &mut [F4], scratch: &mut [F4]) {
        let (me, them, versus) = (&self.hands[self.p], &self.hands[q], &self.versus[q]);
        let (np, nq) = (me.weight.len(), them.weight.len());
        let (theirs, scratch) = scratch.split_at_mut(LANES * nq + 1);
        let mut rows = scratch.chunks_exact_mut(LANES * np);
        let mut by_hand: [&mut [F4]; N] = std::array::from_fn(|_| rows.next().expect("room for the rows"));
        for (reach, seen) in reach.chunks(LANES * nq).zip(seen.chunks_mut(LANES * N * np)) {
            // Four weights at a time: a lane each, a vector per hand.
            let n = reach.len() / nq;
            for (i, x) in theirs.chunks_exact_mut(LANES).enumerate() {
                x.copy_from_slice(&F4::transpose(std::array::from_fn(|a| if a < n { reach[a * nq + i] } else { F4::ZERO })));
            }
            theirs[LANES * nq] = F4::ZERO;
            let mut sum = Sum { all: F4::ZERO, with: [F4::ZERO; 64] };
            let mut summed = 0;
            for run in &versus.runs {
                let (beats, ties) = (run.beats as usize, run.ties as usize);
                sum.add(&theirs[summed..beats], &them.cards[summed..beats]);
                summed = ties;
                let mine = run.from as usize..run.to as usize;
                if beats == ties {
                    for k in mine {
                        let beaten = sum.met(me.cards[k]);
                        by_hand[1..].iter_mut().for_each(|x| x[k] = beaten);
                    }
                    continue;
                }
                for k in mine.clone() {
                    by_hand[0][k] = sum.met(me.cards[k]);
                }
                sum.add(&theirs[beats..ties], &them.cards[beats..ties]);
                for k in mine {
                    let beaten = by_hand[0][k];
                    let tied = sum.met(me.cards[k]) + theirs[versus.same[k] as usize] - beaten;
                    for (x, &(at, _)) in by_hand[1..].iter_mut().zip(points(N)) {
                        x[k] = beaten + tied * F4::splat(at);
                    }
                }
            }
            sum.add(&theirs[summed..LANES * nq], &them.cards[summed..]);
            for ((x, &cards), &same) in by_hand[0].iter_mut().zip(&me.cards).zip(&versus.same) {
                *x = sum.met(cards) + theirs[same as usize];
            }
            for (j, x) in by_hand.iter().enumerate() {
                for (k, x) in x.chunks_exact(LANES).enumerate() {
                    let x = F4::transpose(x.try_into().expect("a vector per lane"));
                    for a in 0..n {
                        seen[(a * N + j) * np + k] = x[a];
                    }
                }
            }
        }
    }

    /// Adds to `out` what each of `p`'s hands wins from node `i` on, times the
    /// weight it meets. `own`: the weight `p`'s hands get here with.
    fn below(&mut self, i: usize, own: &[F4], opps: &Opponents<N>, out: &mut [F4], scratch: &mut [F4]) {
        let Kind::Decision(q) = self.g.nodes[i].kind else { return self.end(i, opps, out) };
        let (room, scratch) = scratch.split_at_mut(N * out.len());
        let mut opps = *opps;
        let done = opps.left & !self.acts[i];
        if done != 0 {
            opps.done = Some(opps.factors(done, |x| product(x, room)));
            opps.left &= self.acts[i];
        }
        if q as usize == self.p {
            self.mine(i, own, &opps, out, scratch);
        } else {
            self.theirs(i, q as usize, own, &opps, out, scratch);
        }
    }

    /// The end of the hand: `p`'s shares of the pots it can win.
    fn end(&self, i: usize, opps: &Opponents<N>, out: &mut [F4]) {
        let pots = &self.g.nodes[i].pots;
        if let [pot] = pots[..] {
            // Everyone still in can win it.
            return opps.factors(opps.left, |x| share(pot.chips, x, out));
        }
        for pot in pots.iter().filter(|x| x.players >> self.p & 1 == 1) {
            let mut all = Opponents { left: 0, done: None, ..*opps };
            for q in (0..self.hands.len()).filter(|&q| q != self.p) {
                all.left |= 1 << q;
                if pot.players >> q & 1 == 0 {
                    all.seen[q] = all.seen[q].out_of_it();
                }
            }
            all.factors(all.left, |x| share(pot.chips, x, out));
        }
    }

    /// Player `q`'s decision: every option, with the weight that takes it.
    fn theirs(&mut self, i: usize, q: usize, own: &[F4], opps: &Opponents<N>, out: &mut [F4], scratch: &mut [F4]) {
        let g = self.g;
        let nd = &g.nodes[i];
        let (n, np, nq) = (nd.n as usize, out.len(), opps.reach[q].len());
        let (reach, scratch) = scratch.split_at_mut(n * nq);
        let (seen, scratch) = scratch.split_at_mut(n * N * np);
        self.strategy(i, reach, n);
        let slip = match self.mode {
            Mode::Train { slip } if self.frozen[i].is_none() => F4::splat(slip),
            _ => F4::ZERO,
        };
        for reach in reach.chunks_exact_mut(nq) {
            for (x, &w) in reach.iter_mut().zip(opps.reach[q]) {
                *x = (*x + slip) * w;
            }
        }
        self.look(q, reach, seen, scratch);
        for (a, (&kid, action)) in g.children(nd).iter().zip(g.actions(nd)).enumerate() {
            let reach = &reach[a * nq..][..nq];
            if reach.iter().any(|w| w.any()) {
                let mut opps = *opps;
                opps.reach[q] = reach;
                opps.seen[q] = Seen::rows(&seen[a * N * np..][..N * np]);
                if action.kind == ActionType::Fold {
                    opps.seen[q] = opps.seen[q].out_of_it();
                }
                self.below(kid as usize, own, &opps, out, scratch);
            } else if self.training() {
                self.untaken(kid as usize, own, scratch);
            }
        }
    }

    /// `p`'s own decision.
    fn mine(&mut self, i: usize, own: &[F4], opps: &Opponents<N>, out: &mut [F4], scratch: &mut [F4]) {
        let g = self.g;
        let nd = &g.nodes[i];
        let (n, m) = (nd.n as usize, out.len());
        let (played, scratch) = scratch.split_at_mut(n * m);
        let (value, scratch) = scratch.split_at_mut(n * m);
        let (met, scratch) = scratch.split_at_mut(m);
        let (row, scratch) = scratch.split_at_mut(m);
        self.strategy(i, played, n);
        value.fill(F4::ZERO);
        met.fill(F4::splat(1.0));
        opps.factors(opps.left, |x| x.iter().for_each(|x| met.iter_mut().zip(x.0[0]).for_each(|(m, &x)| *m = *m * x)));
        for (a, (&kid, action)) in g.children(nd).iter().zip(g.actions(nd)).enumerate() {
            if action.kind == ActionType::Fold {
                continue;
            }
            for ((r, &w), &x) in row.iter_mut().zip(own).zip(&played[a * m..]) {
                *r = w * x;
            }
            let value = &mut value[a * m..][..m];
            self.below(kid as usize, row, opps, value, scratch);
            let chips = F4::splat((g.nodes[kid as usize].contrib[self.p] - nd.contrib[self.p]) as f32);
            for (v, &met) in value.iter_mut().zip(&*met) {
                *v = *v - met * chips;
            }
        }
        // The hand's value here: its best option's, or its strategy's mix.
        let frozen = self.frozen[i].is_some();
        if self.mode == Mode::Best && !frozen {
            row.copy_from_slice(&value[..m]);
            for value in value.chunks_exact(m).skip(1) {
                row.iter_mut().zip(value).for_each(|(r, &v)| *r = r.max(v));
            }
        } else {
            row.fill(F4::ZERO);
            for (value, played) in value.chunks_exact(m).zip(played.chunks_exact(m)) {
                for ((r, &v), &x) in row.iter_mut().zip(value).zip(played) {
                    *r = *r + v * x;
                }
            }
        }
        out.iter_mut().zip(&*row).for_each(|(o, &r)| *o = *o + r);
        if self.training() && !frozen {
            let (gain, loss) = (F4::splat(self.disc.gain - self.disc.loss), F4::splat(self.disc.loss));
            let regret = self.regret[self.at[i]..][..n * m].chunks_exact_mut(m);
            for (regret, value) in regret.zip(value.chunks_exact(m)) {
                for ((r, &v), &mix) in regret.iter_mut().zip(value).zip(&*row) {
                    *r = *r * loss + r.max(F4::ZERO) * gain + v - mix;
                }
            }
            self.average(i, own, played);
        }
    }

    /// `p`'s decisions from node `i` on, when an opponent never gets there at
    /// the moment: nothing is won or lost, so the regrets only fade, but the
    /// averages go on.
    fn untaken(&mut self, i: usize, own: &[F4], scratch: &mut [F4]) {
        if self.acts[i] >> self.p & 1 == 0 {
            return;
        }
        let g = self.g;
        let nd = &g.nodes[i];
        if nd.kind != Kind::Decision(self.p as u8) {
            return g.children(nd).iter().for_each(|&kid| self.untaken(kid as usize, own, scratch));
        }
        let (n, m) = (nd.n as usize, own.len());
        let (played, scratch) = scratch.split_at_mut(n * m);
        let (row, scratch) = scratch.split_at_mut(m);
        self.strategy(i, played, n);
        if self.frozen[i].is_none() {
            let (gain, loss) = (F4::splat(self.disc.gain - self.disc.loss), F4::splat(self.disc.loss));
            for r in &mut self.regret[self.at[i]..][..n * m] {
                *r = *r * loss + r.max(F4::ZERO) * gain;
            }
            self.average(i, own, played);
        }
        for (&kid, played) in g.children(nd).iter().zip(played.chunks_exact(m)) {
            for ((r, &w), &x) in row.iter_mut().zip(own).zip(played) {
                *r = w * x;
            }
            self.untaken(kid as usize, row, scratch);
        }
    }

    /// The strategy at decision `i`, a row per option: the current one in
    /// Train, else the average.
    fn strategy(&self, i: usize, out: &mut [F4], n: usize) {
        match &self.frozen[i] {
            Some(f) => out.copy_from_slice(f),
            None => shares(&(if self.training() { &*self.regret } else { &*self.sum })[self.at[i]..][..out.len()], out, n),
        }
    }

    /// Adds what is `played` at decision `i` to its averages.
    fn average(&mut self, i: usize, own: &[F4], played: &[F4]) {
        let avg = F4::splat(self.disc.avg);
        let sum = self.sum[self.at[i]..][..played.len()].chunks_exact_mut(own.len());
        for (sum, played) in sum.zip(played.chunks_exact(own.len())) {
            for ((s, &w), &x) in sum.iter_mut().zip(own).zip(played) {
                *s = *s * avg + w * x;
            }
        }
    }
}

/// Adds to `out` each hand's part of a pot of `chips` against the opponents
/// whose product is that of `factors`.
fn share<const N: usize>(chips: i32, factors: &[Seen<N>], out: &mut [F4]) {
    for (j, &(_, weight)) in points(N).iter().enumerate() {
        let c = F4::splat(chips as f32 * weight);
        match factors {
            [a] => out.iter_mut().zip(a.0[j + 1]).for_each(|(o, &a)| *o = *o + a * c),
            [a, b] => out.iter_mut().zip(a.0[j + 1]).zip(b.0[j + 1]).for_each(|((o, &a), &b)| *o = *o + a * b * c),
            _ => {
                for (k, o) in out.iter_mut().enumerate() {
                    *o = *o + factors.iter().fold(c, |x, f| x * f.0[j + 1][k]);
                }
            }
        }
    }
}
