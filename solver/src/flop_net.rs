//! The flop net: what each hand is worth once the flop's betting is over and
//! a turn card would come. The flop solver (`super::flop_solver`) asks it, so
//! that it needn't play out the turn and the river.
//!
//! - The net is a file of f32s (`Net::read`). A first part turns each hand
//!   into vectors, once per flop (`Spot::new`); the rest is asked once per
//!   betting line (`Spot::ask`), about both players' ranges and the chips
//!   left to bet.
//! - It only predicts what betting adds to each hand's all-in equity, which
//!   is computed exactly for every pair of hands.
//! - Player 0 is the one who acts first after the flop, here and in
//!   training. In the betting tree that can be either of the two.
//! - The arithmetic is the same in WebAssembly and native builds, to the bit
//!   (`super::lanes`; `libm` for the few functions).

use super::lanes::{floats, floats_mut, F4, LANES};
use super::showdown::{eval7, holes, H};

/// Matrices are kept in panels of this many outputs.
const PANEL: usize = 16;
const PV: usize = PANEL / LANES;
/// Numbers the net reads about a hand.
pub const INPUTS: usize = 97;
/// Functions of the chips left to bet, in pots.
pub const DEPTHS: usize = 8;

/// Vectors needed for `n` numbers, in whole panels.
pub fn width(n: usize) -> usize {
    n.div_ceil(PANEL) * PV
}

/// A matrix from `inputs` to `outputs` numbers.
pub struct Matrix {
    inputs: usize,
    outputs: usize,
    /// Panel by panel; in each, input by input, its weights to the panel's
    /// outputs.
    w: Vec<F4>,
}

impl Matrix {
    /// `f(i, o)`: the weight from input `i` to output `o`.
    pub fn new(inputs: usize, outputs: usize, f: impl Fn(usize, usize) -> f32) -> Matrix {
        let mut w = vec![F4::ZERO; inputs * width(outputs)];
        for (o, panel) in floats_mut(&mut w).chunks_exact_mut((inputs * PANEL).max(1)).enumerate() {
            for (i, row) in panel.chunks_exact_mut(PANEL).enumerate() {
                for (k, x) in row.iter_mut().enumerate().take(outputs - o * PANEL) {
                    *x = f(i, o * PANEL + k);
                }
            }
        }
        Matrix { inputs, outputs, w }
    }

    /// Vectors per row of the output.
    pub fn stride(&self) -> usize {
        width(self.outputs)
    }

    /// Each row of `x` (`xs` vectors apart) times the matrix, into `y`.
    #[inline(never)]
    pub fn apply(&self, x: &[F4], xs: usize, y: &mut [F4]) {
        let ys = self.stride();
        let rows = y.len() / ys.max(1);
        let n = self.inputs;
        let row = |r: usize| &floats(&x[r * xs..(r + 1) * xs])[..n];
        for (p, w) in self.w.chunks_exact((n * PV).max(1)).enumerate() {
            let mut r = 0;
            while r + 2 <= rows {
                let mut a = [F4::ZERO; 2 * PV];
                for ((&u, &v), w) in row(r).iter().zip(row(r + 1)).zip(w.chunks_exact(PV)) {
                    let (u, v) = (F4::splat(u), F4::splat(v));
                    let w: &[F4; PV] = w.try_into().unwrap();
                    for k in 0..PV {
                        a[k] = a[k] + u * w[k];
                        a[PV + k] = a[PV + k] + v * w[k];
                    }
                }
                y[r * ys + p * PV..][..PV].copy_from_slice(&a[..PV]);
                y[(r + 1) * ys + p * PV..][..PV].copy_from_slice(&a[PV..]);
                r += 2;
            }
            if r < rows {
                let mut a = [F4::ZERO; PV];
                for (&u, w) in row(r).iter().zip(w.chunks_exact(PV)) {
                    for k in 0..PV {
                        a[k] = a[k] + F4::splat(u) * w[k];
                    }
                }
                y[r * ys + p * PV..][..PV].copy_from_slice(&a);
            }
        }
    }
}

/// Fully connected layers, with everything below 0 cut off in between.
struct Layers(Vec<(Matrix, Vec<F4>)>);

impl Layers {
    /// `x` holds `rows` rows; returns the output's rows and their width.
    fn apply(&self, mut x: Vec<F4>, rows: usize) -> (Vec<F4>, usize) {
        for (l, (m, bias)) in self.0.iter().enumerate() {
            let mut y = vec![F4::ZERO; rows * m.stride()];
            m.apply(&x, x.len() / rows, &mut y);
            for row in y.chunks_exact_mut(m.stride()) {
                for (v, b) in row.iter_mut().zip(bias) {
                    *v = *v + *b;
                    if l + 1 < self.0.len() {
                        *v = v.max(F4::ZERO);
                    }
                }
            }
            x = y;
        }
        let w = x.len() / rows;
        (x, w)
    }
}

/// The net's sizes: numbers per hand vector of each kind, the ways hands may
/// carry on betting, and the width of the first part's output.
#[derive(Clone, Copy)]
struct Sizes {
    sum: usize,
    gate: usize,
    ways: usize,
    way: usize,
    part: usize,
    hidden: usize,
}

pub struct Net {
    /// A hash of the file, to tell nets apart.
    pub id: u64,
    size: Sizes,
    hand: Layers,
    guess: Layers,
    values: Layers,
    scale: Vec<f32>,
    shift: Vec<f32>,
}

impl Net {
    /// From a file: six i32 sizes; three stacks of layers, each an i32 count
    /// and per layer two i32 sizes, the weights input by input and the
    /// biases; the scale and shift of the summed ranges. All little endian.
    pub fn read(file: &[u8]) -> Result<Net, String> {
        struct File<'a>(&'a [u8]);
        impl File<'_> {
            fn word(&mut self) -> Result<[u8; 4], String> {
                let (x, rest) = self.0.split_first_chunk::<4>().ok_or("the flop net's file is cut short")?;
                self.0 = rest;
                Ok(*x)
            }
            fn size(&mut self) -> Result<usize, String> {
                let x = i32::from_le_bytes(self.word()?);
                if (1..=4096).contains(&x) {
                    Ok(x as usize)
                } else {
                    Err(format!("the flop net's file has a size of {x}"))
                }
            }
            fn numbers(&mut self, n: usize) -> Result<Vec<f32>, String> {
                (0..n).map(|_| self.word().map(f32::from_le_bytes)).collect()
            }
            fn layers(&mut self) -> Result<Layers, String> {
                let n = self.size()?;
                let mut out = Vec::new();
                for _ in 0..n {
                    let (i, o) = (self.size()?, self.size()?);
                    let w = self.numbers(i * o)?;
                    let b = self.numbers(o)?;
                    let mut bias = vec![F4::ZERO; width(o)];
                    floats_mut(&mut bias)[..o].copy_from_slice(&b);
                    out.push((Matrix::new(i, o, |x, y| w[x * o + y]), bias));
                }
                Ok(Layers(out))
            }
        }
        let id = file.iter().fold(0xcbf2_9ce4_8422_2325, |h: u64, &b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
        let mut f = File(file);
        let size = Sizes { sum: f.size()?, gate: f.size()?, ways: f.size()?, way: f.size()?, part: f.size()?, hidden: f.size()? };
        let (hand, guess, values) = (f.layers()?, f.layers()?, f.layers()?);
        let (scale, shift) = (f.numbers(2 * size.sum)?, f.numbers(2 * size.sum)?);
        let ends = |l: &Layers, i: usize, o: usize| l.0[0].0.inputs == i && l.0.last().unwrap().0.outputs == o;
        let s = size;
        let per_hand = s.sum + s.gate + 1 + s.part + 3 * (s.sum + 1) + 2 * (s.way + 1);
        let fits = ends(&hand, INPUTS, 2 * per_hand)
            && ends(&guess, 2 * s.sum + DEPTHS, s.hidden + 2 * s.ways * (s.gate + 1))
            && ends(&values, s.hidden + 2 * s.ways * (1 + s.part) + DEPTHS, 2 * (3 * (s.sum + 1) + 2 * s.ways * (s.way + 1)));
        if !fits || !f.0.is_empty() {
            return Err("the flop net's file doesn't fit together".into());
        }
        Ok(Net { id, size, hand, guess, values, scale, shift })
    }
}

/// How every hand does on every run-out of a flop.
pub struct Runouts {
    /// The hands the flop allows, and each hand's place among them.
    pub hands: Vec<usize>,
    place: Vec<usize>,
    count: usize,
    /// [run-out][hand]: its rank in the order of strength from 1 up, 0 if it
    /// holds one of the two cards.
    rank: Vec<i16>,
    /// [run-out][hand]: the hands below it, twice, and the ones it ties.
    beats: Vec<u16>,
}

impl Runouts {
    pub fn new(flop: [u8; 3]) -> Runouts {
        let hs = holes();
        let hands: Vec<usize> = (0..H).filter(|&h| !hs[h].iter().any(|c| flop.contains(c))).collect();
        let n = hands.len();
        let mut place = vec![usize::MAX; H];
        for (i, &h) in hands.iter().enumerate() {
            place[h] = i;
        }
        let deck: Vec<u8> = (0..52u8).filter(|c| !flop.contains(c)).collect();
        let count = deck.len() * (deck.len() - 1) / 2;
        let (mut rank, mut beats) = (vec![0i16; count * n], vec![0u16; count * n]);
        let mut order: Vec<(u32, u32)> = Vec::with_capacity(n);
        let mut r = 0;
        for (i, &x) in deck.iter().enumerate() {
            for &y in &deck[i + 1..] {
                order.clear();
                for (k, &h) in hands.iter().enumerate() {
                    let [a, b] = hs[h];
                    if a != x && a != y && b != x && b != y {
                        order.push((eval7(&[a, b, flop[0], flop[1], flop[2], x, y]), k as u32));
                    }
                }
                order.sort_unstable();
                let (mut from, mut at) = (0, 0i16);
                while from < order.len() {
                    let to = from + order[from..].iter().take_while(|o| o.0 == order[from].0).count();
                    at += 1;
                    for o in &order[from..to] {
                        rank[r * n + o.1 as usize] = at;
                        beats[r * n + o.1 as usize] = (from + to) as u16;
                    }
                    from = to;
                }
                r += 1;
            }
        }
        Runouts { hands, place, count, rank, beats }
    }

    /// What the net reads about hand `h`: its ranks, how it fits the flop,
    /// the flop's ranks, and its strength over the run-outs (ten points, best
    /// first, their mean and spread). No suit names.
    pub fn inputs(&self, flop: [u8; 3], h: usize, out: &mut [f32]) {
        let mut cards = holes()[h];
        cards.sort_unstable_by_key(|c| (c % 13, c / 13));
        let [low, high] = cards;
        let rank = |c: u8| (c % 13) as usize;
        let suit = |c: u8| (c / 13) as usize;
        let (mut ranks, mut suits) = ([0f32; 13], [0f32; 4]);
        for c in flop {
            ranks[rank(c)] += 1.0;
            suits[suit(c)] += 1.0;
        }
        let top = flop.iter().map(|&c| rank(c)).max().unwrap() as f32;
        let suited = if suit(high) == suit(low) { 1.0 } else { 0.0 };
        let yes = |b: bool| if b { 1.0 } else { 0.0 };
        let mut at = 0;
        let mut put = |x: f32| {
            out[at] = x;
            at += 1;
        };
        (0..13).for_each(|i| put(yes(i == rank(high))));
        (0..13).for_each(|i| put(yes(i == rank(low))));
        put(suited);
        put(yes(rank(high) == rank(low)));
        for c in [high, low] {
            let of_suit = (suits[suit(c)] + suited + 1.0) as usize;
            (0..7).for_each(|i| put(yes(i == of_suit)));
        }
        put(ranks[rank(high)]);
        put(ranks[rank(low)]);
        put(yes(ranks[rank(high)] > 0.0));
        put((top - rank(high) as f32) / 12.0);
        ranks.iter().for_each(|&x| put(x));
        suits.sort_unstable_by(|a, b| b.total_cmp(a));
        suits.iter().for_each(|&x| put(x / 2.0));

        let (n, k) = (self.hands.len(), self.place[h]);
        let mut s: Vec<u16> = (0..self.count).filter(|r| self.rank[r * n + k] > 0).map(|r| self.beats[r * n + k]).collect();
        s.sort_unstable_by(|a, b| b.cmp(a));
        let ten: [f32; 10] = std::array::from_fn(|i| s[i * 120] as f32 * 0.5 / 1081.0);
        let mean = ten.iter().sum::<f32>() / 10.0;
        let spread = (ten.iter().map(|x| (x - mean) * (x - mean)).sum::<f32>() / 9.0).sqrt();
        ten.iter().for_each(|&x| put(x));
        put(mean);
        put(spread);
    }

    /// Half of (wins − losses) of every hand of `a` against every one of `b`,
    /// all-in on the flop, `b`'s along the rows; 0 for hands that share a card.
    pub fn equity(&self, a: &[u16], b: &[u16]) -> Vec<f32> {
        let n = self.hands.len();
        let at = |x: &[u16]| x.iter().map(|&h| self.place[h as usize]).collect::<Vec<usize>>();
        let (pa, pb) = (at(a), at(b));
        let mut won = vec![0i16; a.len() * b.len()];
        let mut theirs = vec![0i16; b.len()];
        for row in self.rank.chunks_exact(n) {
            for (x, &j) in theirs.iter_mut().zip(&pb) {
                *x = row[j];
            }
            for (out, &k) in won.chunks_exact_mut(b.len()).zip(&pa) {
                let mine = row[k];
                if mine == 0 {
                    continue;
                }
                for (w, &t) in out.iter_mut().zip(&theirs) {
                    *w += (i16::from(mine > t) - i16::from(mine < t)) * i16::from(t != 0);
                }
            }
        }
        let hs = holes();
        let mut out = Vec::with_capacity(won.len());
        for (row, &x) in won.chunks_exact(b.len()).zip(a) {
            out.extend(row.iter().zip(b).map(|(&w, &y)| {
                let meet = !hs[x as usize].iter().any(|c| hs[y as usize].contains(c));
                if meet { f32::from(w) / 1980.0 } else { 0.0 } // 990 run-outs each
            }));
        }
        out
    }
}

/// A flop with both players' hands: all that doesn't depend on the betting,
/// so later decisions on the flop share it. Player 0 acts first.
pub struct Spot {
    size: Sizes,
    /// Each player's hands with any weight, and their weights (summing to 1).
    pub hands: [Vec<u16>; 2],
    pub weight: [Vec<F4>; 2],
    cards: [Vec<[u8; 2]>; 2],
    /// The same two cards' place in the other player's hands (or none).
    same: [Vec<Option<u16>>; 2],
    /// From the other player's hands to each hand's all-in equity.
    pub equity: [Matrix; 2],
    /// The hands' vectors: summed over a range; which hands carry on and what
    /// those look like; and read back hand by hand.
    sum: [Matrix; 2],
    gate: [Matrix; 2],
    part: [Matrix; 2],
    read: [[Matrix; 3]; 2],
    read_way: [[Matrix; 2]; 2],
}

impl Spot {
    /// `ranges`: both players' weights over the 1,326 hands, none of them on
    /// the flop's cards and not all 0; player 0 acts first.
    pub fn new(net: &Net, flop: [u8; 3], ranges: [&[f32]; 2]) -> Spot {
        let s = net.size;
        let runs = Runouts::new(flop);
        let hands = ranges.map(|r| (0..H as u16).filter(|&h| r[h as usize] > 0.0).collect::<Vec<u16>>());
        let weight = [0, 1].map(|p| {
            let total: f32 = hands[p].iter().map(|&h| ranges[p][h as usize]).sum();
            let mut w = vec![F4::ZERO; width(hands[p].len())];
            for (x, &h) in floats_mut(&mut w).iter_mut().zip(&hands[p]) {
                *x = ranges[p][h as usize] / total;
            }
            w
        });
        let cards = [0, 1].map(|p: usize| hands[p].iter().map(|&h| holes()[h as usize]).collect::<Vec<_>>());
        let same = [0, 1].map(|p: usize| hands[p].iter().map(|h| hands[1 - p].binary_search(h).ok().map(|x| x as u16)).collect::<Vec<_>>());
        let e = runs.equity(&hands[0], &hands[1]);
        let m = hands[1].len();
        let equity = [Matrix::new(m, hands[0].len(), |j, i| e[i * m + j]), Matrix::new(hands[0].len(), m, |i, j| -e[i * m + j])];

        // Every hand's vectors, one after the other: first those of a hand of
        // player 0, then of player 1.
        let vectors = [0, 1].map(|p: usize| {
            let xs = width(INPUTS);
            let mut x = vec![F4::ZERO; hands[p].len() * xs];
            for (row, &h) in x.chunks_exact_mut(xs).zip(&hands[p]) {
                runs.inputs(flop, h as usize, floats_mut(row));
            }
            net.hand.apply(x, hands[p].len())
        });
        let per_hand = s.sum + s.gate + 1 + s.part + 3 * (s.sum + 1) + 2 * (s.way + 1);
        let value = |p: usize, h: usize, k: usize| floats(&vectors[p].0[h * vectors[p].1..])[p * per_hand + k];
        // From hands to a vector's numbers, and back from those to hands.
        let onto = |from: usize, n: usize| [0, 1].map(|p| Matrix::new(hands[p].len(), n, |h, k| value(p, h, from + k)));
        let back = |p: usize, from: usize, n: usize| Matrix::new(n, hands[p].len(), |k, h| value(p, h, from + k));
        let gate_at = s.sum;
        let part_at = gate_at + s.gate + 1;
        let read_at = part_at + s.part;
        let way_at = read_at + 3 * (s.sum + 1);
        Spot {
            size: s,
            sum: onto(0, s.sum),
            gate: [0, 1].map(|p| back(p, gate_at, s.gate + 1)),
            part: onto(part_at, s.part),
            read: [0, 1].map(|p| [0, 1, 2].map(|e| back(p, read_at + e * (s.sum + 1), s.sum + 1))),
            read_way: [0, 1].map(|p| [0, 1].map(|e| back(p, way_at + e * (s.way + 1), s.way + 1))),
            hands,
            weight,
            cards,
            same,
            equity,
        }
    }

    /// Vectors per row of `p`'s hands.
    pub fn stride(&self, p: usize) -> usize {
        self.weight[p].len()
    }

    /// The other player's weight in `theirs` that each of `p`'s hands can
    /// meet (hands that share a card never do).
    pub fn meets(&self, p: usize, theirs: &[F4], mut out: impl FnMut(usize, f32)) {
        let theirs = floats(theirs);
        let mut held = [0f32; 52];
        let mut all = 0f32;
        for (c, &w) in self.cards[1 - p].iter().zip(theirs) {
            held[c[0] as usize] += w;
            held[c[1] as usize] += w;
            all += w;
        }
        for (h, (c, same)) in self.cards[p].iter().zip(&self.same[p]).enumerate() {
            let twice = same.map_or(0.0, |i| theirs[i as usize]);
            out(h, all - held[c[0] as usize] - held[c[1] as usize] + twice);
        }
    }

    /// Ask the net about betting lines: both players' ranges at the end of
    /// each (`ranges[p]`, a row per line, any scale) and the chips left to
    /// bet there, as `depth` gives them. Returns what each of `p`'s hands
    /// wins on average in half pots either way, per unit of the other's
    /// range.
    pub fn ask(&self, net: &Net, ranges: &[Vec<F4>; 2], depth: &[[f32; DEPTHS]]) -> [Vec<F4>; 2] {
        let s = self.size;
        let lines = depth.len();
        let st = [self.stride(0), self.stride(1)];
        let r = [0, 1].map(|p: usize| {
            let mut r = ranges[p].clone();
            for row in r.chunks_exact_mut(st[p]) {
                let total = floats(row).iter().sum::<f32>().max(1e-12);
                let by = F4::splat(1.0 / total);
                row.iter_mut().for_each(|x| *x = *x * by);
            }
            r
        });

        // Both ranges summed up, scaled to mean 0 and spread 1.
        let zs = width(2 * s.sum + DEPTHS);
        let mut z = vec![F4::ZERO; lines * zs];
        for p in 0..2 {
            let w = self.sum[p].stride();
            let mut t = vec![F4::ZERO; lines * w];
            self.sum[p].apply(&r[p], st[p], &mut t);
            for (z, t) in z.chunks_exact_mut(zs).zip(t.chunks_exact(w)) {
                floats_mut(z)[p * s.sum..][..s.sum].copy_from_slice(&floats(t)[..s.sum]);
            }
        }
        for (z, d) in z.chunks_exact_mut(zs).zip(depth) {
            let z = floats_mut(z);
            let (x, rest) = z.split_at_mut(2 * s.sum);
            let n = x.len() as f32;
            let mean = x.iter().sum::<f32>() / n;
            let var = x.iter().map(|v| (v - mean) * (v - mean)).sum::<f32>() / n;
            let by = 1.0 / (var + 1e-5).sqrt();
            for ((v, a), b) in x.iter_mut().zip(&net.scale).zip(&net.shift) {
                *v = (*v - mean) * by * a + b;
            }
            rest[..DEPTHS].copy_from_slice(d);
        }
        let (y, ys) = net.guess.apply(z, lines);

        // The ways hands may carry on, and what those parts of the ranges
        // look like.
        let per_way = 1 + s.part;
        let z2s = width(s.hidden + 2 * s.ways * per_way + DEPTHS);
        let mut z2 = vec![F4::ZERO; lines * z2s];
        for ((z, y), d) in z2.chunks_exact_mut(z2s).zip(y.chunks_exact(ys)).zip(depth) {
            let z = floats_mut(z);
            for (a, b) in z.iter_mut().zip(&floats(y)[..s.hidden]) {
                *a = if *b > 0.0 { *b } else { 0.0 };
            }
            z[s.hidden + 2 * s.ways * per_way..][..DEPTHS].copy_from_slice(d);
        }
        let on: [Vec<F4>; 2] = [0, 1].map(|p: usize| {
            let g1 = s.gate + 1;
            let gs = width(g1);
            let mut g = vec![F4::ZERO; lines * s.ways * gs];
            for (i, row) in g.chunks_exact_mut(gs).enumerate() {
                let (l, k) = (i / s.ways, i % s.ways);
                let from = s.hidden + (p * s.ways + k) * g1;
                floats_mut(row)[..g1].copy_from_slice(&floats(&y[l * ys..(l + 1) * ys])[from..from + g1]);
            }
            let mut a = vec![F4::ZERO; lines * s.ways * st[p]];
            self.gate[p].apply(&g, gs, &mut a);
            for (i, row) in a.chunks_exact_mut(st[p]).enumerate() {
                let whole = &r[p][i / s.ways * st[p]..][..st[p]];
                floats_mut(row).iter_mut().for_each(|x| *x = sigmoid(*x));
                for (x, w) in row.iter_mut().zip(whole) {
                    *x = *x * *w;
                }
            }
            let ps = self.part[p].stride();
            let mut t = vec![F4::ZERO; lines * s.ways * ps];
            self.part[p].apply(&a, st[p], &mut t);
            for (i, (row, t)) in a.chunks_exact(st[p]).zip(t.chunks_exact(ps)).enumerate() {
                let (l, k) = (i / s.ways, i % s.ways);
                let z = &mut floats_mut(&mut z2[l * z2s..(l + 1) * z2s])[s.hidden + (p * s.ways + k) * per_way..][..per_way];
                z[0] = floats(row).iter().sum();
                z[1..].copy_from_slice(&floats(t)[..s.part]);
            }
            a
        });
        let (x, xs) = net.values.apply(z2, lines);

        // Each hand's value: a few readings of its equity and of the weight
        // it can meet, against the other's whole range and each part of it.
        let (d1, w1) = (s.sum + 1, s.way + 1);
        let per_player = 3 * d1 + 2 * s.ways * w1;
        let parts = s.ways + 1;
        let mut out = [0, 1].map(|p: usize| vec![F4::ZERO; lines * st[p]]);
        let mut met = [0, 1].map(|p: usize| vec![F4::ZERO; lines * st[p]]);
        let (mut off, mut mass) = (vec![0f32; lines], vec![0f32; lines]);
        for p in 0..2 {
            let (o, w, wo) = (1 - p, st[p], st[1 - p]);
            let mut theirs = vec![F4::ZERO; lines * parts * wo];
            for (l, t) in theirs.chunks_exact_mut(parts * wo).enumerate() {
                t[..wo].copy_from_slice(&r[o][l * wo..(l + 1) * wo]);
                t[wo..].copy_from_slice(&on[o][l * s.ways * wo..(l + 1) * s.ways * wo]);
            }
            let mut eq = vec![F4::ZERO; lines * parts * w];
            self.equity[p].apply(&theirs, wo, &mut eq);
            let mut can = vec![F4::ZERO; lines * parts * w];
            for (t, c) in theirs.chunks_exact(wo).zip(can.chunks_exact_mut(w)) {
                let c = floats_mut(c);
                self.meets(p, t, |h, x| c[h] = x);
            }
            let readings = |m: &Matrix, from: usize, n: usize, times: usize, step: usize| {
                let cs = width(n);
                let mut c = vec![F4::ZERO; lines * times * cs];
                for (i, row) in c.chunks_exact_mut(cs).enumerate() {
                    let at = p * per_player + from + i % times * step;
                    floats_mut(row)[..n].copy_from_slice(&floats(&x[i / times * xs..][..xs])[at..at + n]);
                }
                let mut y = vec![F4::ZERO; lines * times * w];
                m.apply(&c, cs, &mut y);
                y
            };
            let rd = [0, 1, 2].map(|e| readings(&self.read[p][e], e * d1, d1, 1, 0));
            let rw = [0, 1].map(|e| readings(&self.read_way[p][e], 3 * d1 + e * w1, w1, s.ways, 2 * w1));
            for l in 0..lines {
                let (mut a, mut b) = (F4::ZERO, F4::ZERO);
                for h in 0..w {
                    let i = l * w + h;
                    let at = |k: usize| (l * parts + k) * w + h;
                    let (e, c) = (eq[at(0)], can[at(0)].max(F4::splat(1e-4)));
                    let mut v = e + rd[0][i] * c + rd[1][i] * e + rd[2][i] * (e * e * F4::splat(4.0)).over(c);
                    for k in 0..s.ways {
                        let j = (l * s.ways + k) * w + h;
                        v = v + rw[0][j] * eq[at(k + 1)] + rw[1][j] * can[at(k + 1)];
                    }
                    out[p][i] = v;
                    met[p][i] = c;
                    a = a + v * r[p][i];
                    b = b + c * r[p][i];
                }
                off[l] += a.total();
                mass[l] += b.total();
            }
        }
        // What one wins the other loses: take out what's left over.
        for p in 0..2 {
            for (l, row) in out[p].chunks_exact_mut(st[p]).enumerate() {
                let over = F4::splat(off[l] / mass[l]);
                for (v, c) in row.iter_mut().zip(&met[p][l * st[p]..]) {
                    *v = *v - over * *c;
                }
            }
        }
        out
    }
}

/// What the net is told about the chips left to bet, `x` times the pot.
pub fn depth(x: f32) -> [f32; DEPTHS] {
    let l = libm::logf(x);
    let s = |y: f32| 1.0 / (1.0 + libm::expf(-y));
    [l / 2.0, x / (1.0 + x), 1.0 / (1.0 + 4.0 * x), libm::tanhf(x / 4.0), s(4.0 * l), s(4.0 * (l - 1.0)), s(4.0 * (l + 1.0)), s(4.0 * (l - 2.0))]
}

/// 1 / (1 + e^−x), close enough and quick.
#[inline(always)]
fn sigmoid(x: f32) -> f32 {
    let y = (-x).clamp(-30.0, 30.0) * std::f32::consts::LOG2_E;
    let n = y.round_ties_even();
    let f = y - n;
    let mut p = 1.339_887_4e-3;
    for c in [9.618_437e-3, 5.550_332_5e-2, 2.402_264_7e-1, 6.931_472e-1, 1.0] {
        p = p * f + c;
    }
    1.0 / (1.0 + p * f32::from_bits(((n as i32 + 127) << 23) as u32))
}
