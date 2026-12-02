//! A bot's river decision, solved live: adapted from the 6-max engine's
//! cfr/sixmax_cfr/src/live/mod.rs (`eligible`, `solve`, `current`,
//! `decide`), river only.
//!
//! - The subgame starts at the start of the river with the real pot and
//!   stacks; the river's real actions so far are in the tree as they
//!   happened (off-menu sizes inserted), and folded players' chips are dead
//!   money.
//! - The root ranges come from the caller (the app's TypeScript engine
//!   computes them from the table, as the engine's `table_ranges` does). If
//!   a range is empty, every hand the board allows is taken instead.
//! - The bot's own earlier decisions on the river are frozen to the strategy
//!   it played: the solve each was made from is found in the cache, or
//!   recomputed exactly (solves are deterministic).
//! - Sampling the action is left to the caller.

use std::collections::HashMap;

use crate::cards::Card;
use crate::menu::LiveMenu;
use crate::replay::{replay, state_at_street, street_start, View};
use crate::rules::{Action, State, Street};
use crate::showdown::{hand, mask, H};
use crate::solver::Solver;
use crate::subgame::{self, two_left, Kind, Subgame};

/// A finished solve: the tree and the average strategy at its decision nodes.
pub struct Solved {
    pub g: Subgame,
    pub strat: HashMap<u32, Vec<f32>>,
    /// Root ranges per player (`g.seats` order), as solved.
    pub ranges: [Vec<f32>; 2],
    pub exploitability: f64,
    pub empty_guess: bool,
}

/// The current hand's solves, keyed by the number of river actions taken.
/// Anything else (another hand, other ranges or iterations) clears it.
#[derive(Default)]
pub struct Cache {
    key: u64,
    solves: HashMap<usize, Solved>,
}

/// What a river decision needs from the caller.
pub struct Request {
    pub view: View,
    /// Identifies the hand (with the bot): the app's hand-id hash.
    pub seed: u64,
    pub iterations: u32,
    /// Root range weights over the 1,326 hands (`index::hole_index` order)
    /// for the bot and for the human.
    pub range_bot: Vec<f32>,
    pub range_human: Vec<f32>,
}

#[derive(Debug, Default)]
pub struct Answer {
    /// The bot's real options and its probability of each, for its hand.
    pub options: Vec<Action>,
    pub probs: Vec<f64>,
    pub solves: u32,
    pub iterations: u32,
    pub decision_nodes: usize,
    /// Of the solve this decision used, in % of the pot at its root.
    pub exploitability_pct: f64,
    /// Σ weight of the bot's range, and the effective number of hands in the
    /// human's.
    pub bot_range: f64,
    pub opp_range: f64,
    pub empty_guess: bool,
    pub dead: i32,
}

/// The two seats if the decision is solved live: the river, exactly two
/// players in the hand since the river began, the bot and the human.
pub fn eligible(v: &View, s: &State) -> Option<[usize; 2]> {
    if s.street != Street::River {
        return None;
    }
    let human = v.human?;
    if human == v.bot {
        return None;
    }
    let seats = two_left(s)?;
    if !(seats.contains(&v.bot) && seats.contains(&human)) {
        return None;
    }
    let start = state_at_street(v, street_start(&s.actions, s.street), s.street).ok()?;
    (two_left(&start) == Some(seats)).then_some(seats)
}

fn fnv(h: u64, bytes: &[u8]) -> u64 {
    bytes.iter().fold(h, |h, &b| (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3))
}

fn effective_hands(w: &[f32]) -> f64 {
    let (s, sq) = w.iter().fold((0f64, 0f64), |(s, q), &x| (s + x as f64, q + (x as f64).powi(2)));
    if sq > 0.0 {
        s * s / sq
    } else {
        0.0
    }
}

/// Every hand the board allows (an empty range's replacement).
fn any_hand(board: &[Card]) -> Vec<f32> {
    let mut w = vec![1f32; H];
    mask(&mut w, board);
    w
}

/// The root ranges in `seats` order, board hands zeroed, empty ones
/// replaced, and whether the human's came out empty.
fn ranges(r: &Request, seats: [usize; 2]) -> ([Vec<f32>; 2], bool) {
    let board = &r.view.board[..5];
    let mut out: [Vec<f32>; 2] = Default::default();
    let mut empty = false;
    for (q, x) in out.iter_mut().enumerate() {
        let bot = seats[q] == r.view.bot;
        *x = if bot { r.range_bot.clone() } else { r.range_human.clone() };
        mask(x, board);
        if x.iter().all(|&w| w == 0.0) {
            *x = any_hand(board);
            if !bot {
                empty = true;
            }
        }
    }
    (out, empty)
}

/// The river solve with its first `n` real actions taken (cached).
fn solve(cache: &mut Cache, r: &Request, s: &State, n: usize, seats: [usize; 2], solves: &mut u32) -> Result<(), String> {
    if cache.solves.contains_key(&n) {
        return Ok(());
    }
    let v = &r.view;
    let k = street_start(&s.actions, Street::River);
    let forced = v.actions[k..k + n].to_vec();
    let start = state_at_street(v, k, Street::River)?;
    // The bot's own earlier actions on the river, frozen.
    let mut frozen: Vec<(usize, Vec<f32>)> = Vec::new();
    for (j, a) in forced.iter().enumerate() {
        if a.seat == v.bot {
            solve(cache, r, s, j, seats, solves)?;
            let prev = &cache.solves[&j];
            let node = prev.g.path[j];
            frozen.push((j, prev.strat.get(&node).ok_or("no strategy at an earlier decision")?.clone()));
        }
    }
    let g = subgame::build(&start, &forced, &LiveMenu::river())?;
    if g.seats != seats {
        return Err("the subgame's players aren't the decision's".into());
    }
    let mut fz = Vec::with_capacity(frozen.len());
    for (j, sg) in frozen {
        let node = g.path[j];
        if g.nodes[node as usize].n as usize * H != sg.len() {
            return Err(format!("the bot's decision {j} on this street has a different set of options than when it was made"));
        }
        fz.push((node, sg));
    }
    let (root, empty_guess) = ranges(r, seats);
    let (strat, solved_ranges, exploitability) = {
        let mut sv = Solver::new(&g, &v.board[..5], root, fz);
        sv.run(r.iterations);
        let x = sv.exploitability();
        let mut strat = HashMap::new();
        for (i, nd) in g.nodes.iter().enumerate() {
            if matches!(nd.kind, Kind::Decision(_)) {
                strat.insert(i as u32, sv.strategy(i as u32));
            }
        }
        (strat, sv.ranges.clone(), x)
    };
    *solves += 1;
    cache.solves.insert(n, Solved { g, strat, ranges: solved_ranges, exploitability, empty_guess });
    Ok(())
}

/// The cache key of a request: the hand, the bot, its ranges and settings.
fn cache_key(r: &Request) -> u64 {
    let mut h = fnv(0xcbf2_9ce4_8422_2325, &r.seed.to_le_bytes());
    h = fnv(h, &(r.view.bot as u64).to_le_bytes());
    h = fnv(h, &r.iterations.to_le_bytes());
    for x in r.range_bot.iter().chain(&r.range_human) {
        h = fnv(h, &x.to_bits().to_le_bytes());
    }
    h
}

/// The bot's options and their probabilities for its hand, solved live.
pub fn decide(cache: &mut Cache, r: &Request) -> Result<Answer, String> {
    let v = &r.view;
    if v.board.len() != 5 {
        return Err("a river decision needs the full board".into());
    }
    if r.range_bot.len() != H || r.range_human.len() != H {
        return Err(format!("ranges must have {H} weights"));
    }
    let s = replay(v)?;
    let seats = eligible(v, &s).ok_or("not a live river decision (the pot isn't just the bot and the human since the river began)")?;
    let key = cache_key(r);
    if cache.key != key {
        cache.key = key;
        cache.solves.clear();
    }
    let k = street_start(&s.actions, Street::River);
    let n = s.actions.len() - k;
    let mut solves = 0;
    solve(cache, r, &s, n, seats, &mut solves)?;
    let solved = &cache.solves[&n];
    let g = &solved.g;
    if g.path.len() != n + 1 {
        return Err("live solve: no decision at the current node".into());
    }
    let node = g.current();
    let q = g.player_of(v.bot).ok_or("the bot isn't in the subgame")?;
    let nd = &g.nodes[node as usize];
    if nd.kind != Kind::Decision(q as u8) {
        return Err("live solve: the current node is not the bot's".into());
    }
    let sg = solved.strat.get(&node).ok_or("live solve: no strategy at the current node")?;
    let h = hand(v.hole);
    let probs: Vec<f64> = (0..nd.n as usize).map(|a| sg[a * H + h] as f64).collect();
    // As on the box, the strategy at the bot's hand is used even when the
    // ranges give that hand no weight (the hand is still solved).
    if !(probs.iter().sum::<f64>() > 0.0) {
        return Err("live solve: no strategy for the bot's hand".into());
    }
    Ok(Answer {
        options: g.actions(nd).to_vec(),
        probs,
        solves,
        iterations: r.iterations,
        decision_nodes: g.decisions(),
        exploitability_pct: solved.exploitability / g.pot.max(1) as f64 * 100.0,
        bot_range: solved.ranges[q].iter().map(|&x| x as f64).sum(),
        opp_range: effective_hands(&solved.ranges[1 - q]),
        empty_guess: solved.empty_guess,
        dead: g.dead,
    })
}
