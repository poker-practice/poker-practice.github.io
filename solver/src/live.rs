//! A bot's decision after the flop, solved live: adapted from the 6-max
//! engine's cfr/sixmax_cfr/src/live/mod.rs (`eligible`, `solve`, `current`,
//! `decide`, `street_ranges`).
//!
//! - The subgame starts at the start of the street with the real pot and
//!   stacks; the street's real actions so far are in the tree as they
//!   happened (off-menu sizes inserted), and folded players' chips are dead
//!   money.
//! - The root ranges come from the caller: the app's TypeScript engine
//!   computes them from the table, as the engine's `table_ranges` does, or,
//!   when the street before was solved live, takes them from that solve
//!   (`Live::so_far`). If a range is empty, every hand the board allows
//!   is taken instead.
//! - The bot's own earlier decisions on the street are frozen to the
//!   strategy it played. On the river, the solve each was made from is found
//!   among the hand's, or recomputed exactly (solves are deterministic). On
//!   the flop and turn it must be there: recomputing would take seconds, and a
//!   decision that wasn't solved live wasn't played by a solve's strategy.
//! - A flop solve has the flop's betting only and asks a neural net what the
//!   hands are worth when the turn card comes (`flop_solver`, `flop_net`).
//!   With more chips left than the net has seen, the table plays the flop.
//! - A river solve takes a fraction of a second, a flop or turn solve up to a
//!   few: it is run a few iterations at a time (`start`, `run`, `finish`), so
//!   the caller can do other things in between.
//! - Sampling the action is left to the caller.

use std::collections::HashMap;
use std::sync::Arc;

use crate::cards::Card;
use crate::flop_net::{Net, Spot};
use crate::flop_solver::{self, FlopSolver, MAX_DEPTH};
use crate::menu::LiveMenu;
use crate::replay::{replay, state_at_street, street_start, HistAction, View};
use crate::rules::{Action, State, Street};
use crate::showdown::{hand, mask, H};
use crate::solver::Solver;
use crate::subgame::{self, two_left, Kind, Subgame};
use crate::turn_solver::TurnSolver;

/// A finished solve: the tree and the average strategy at the decisions of
/// its street.
struct Solved {
    g: Subgame,
    strat: HashMap<u32, Vec<f32>>,
    /// Root ranges per player (`g.seats` order), as solved.
    ranges: [Vec<f32>; 2],
    empty_guess: bool,
    iterations: u32,
    /// In chips per pair of hands; only measured for a river.
    exploitability: Option<f64>,
    /// A flop solve's cards and ranges, for the next one on the same flop.
    spot: Option<Arc<Spot>>,
}

/// One hand's solves on a street, keyed by the number of the street's actions
/// taken.
#[derive(Default)]
struct Solves {
    key: u64,
    by_actions: HashMap<usize, Solved>,
}

impl Solves {
    /// Keep the solves if they are `key`'s; otherwise start afresh.
    fn keep(&mut self, key: u64) {
        if self.key != key {
            self.key = key;
            self.by_actions.clear();
        }
    }
}

enum Solving {
    Flop(Subgame, FlopSolver, Arc<Spot>),
    Turn(TurnSolver),
}

/// The flop or turn solve being run.
struct Running {
    view: View,
    /// The street's actions taken before this decision.
    n: usize,
    solver: Solving,
    ranges: [Vec<f32>; 2],
    empty_guess: bool,
}

/// The live solver: what it keeps of the hand being played.
#[derive(Default)]
pub struct Live {
    /// Flops can't be solved without it.
    pub net: Option<Arc<Net>>,
    flop: Solves,
    turn: Solves,
    river: Solves,
    running: Option<Running>,
}

/// What a decision needs from the caller.
pub struct Request {
    pub view: View,
    /// Identifies the hand (with the bot): the app's hand-id hash.
    pub seed: u64,
    /// A river solve's iterations. (A flop's or turn's caller counts its own.)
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
    /// Of the solve this decision used, in % of the pot at its root; not
    /// measured for a flop or turn.
    pub exploitability_pct: Option<f64>,
    /// Σ weight of the bot's range, and the effective number of hands in the
    /// human's.
    pub bot_range: f64,
    pub opp_range: f64,
    pub empty_guess: bool,
    pub dead: i32,
}

/// The two seats if the decision can be solved live: after the flop, with
/// exactly two players in the hand since the street began, the bot and the
/// human; on the flop also not too deep for the net.
pub fn eligible(v: &View, s: &State) -> Option<[usize; 2]> {
    if s.street == Street::Preflop {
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
    let pot: i32 = start.players.iter().map(|p| p.commit).sum();
    let left = seats.map(|i| start.players[i].stack);
    let deep = s.street == Street::Flop && f64::from(left[0].min(left[1])) > MAX_DEPTH * f64::from(pot);
    (two_left(&start) == Some(seats) && !deep).then_some(seats)
}

fn fnv(h: u64, bytes: &[u8]) -> u64 {
    bytes.iter().fold(h, |h, &b| (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3))
}

/// The hand and the bot.
fn hand_key(v: &View, seed: u64) -> u64 {
    fnv(fnv(0xcbf2_9ce4_8422_2325, &seed.to_le_bytes()), &(v.bot as u64).to_le_bytes())
}

/// The hand, the bot, its ranges and settings: all a river solve depends on.
fn river_key(r: &Request) -> u64 {
    let mut h = fnv(hand_key(&r.view, r.seed), &r.iterations.to_le_bytes());
    for x in r.range_bot.iter().chain(&r.range_human) {
        h = fnv(h, &x.to_bits().to_le_bytes());
    }
    h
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
    let board = &r.view.board;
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

/// The tree of `street` after the first `n` of its real actions, and the
/// strategies to freeze in it: those of `solves` at the bot's own actions
/// among them.
fn tree(v: &View, s: &State, street: Street, n: usize, seats: [usize; 2], solves: &Solves) -> Result<(Subgame, Vec<(u32, Vec<f32>)>), String> {
    let k = street_start(&s.actions, street);
    let forced: &[HistAction] = &v.actions[k..k + n];
    let menu = match street {
        Street::River => LiveMenu::river(),
        Street::Turn => LiveMenu::turn(),
        _ => LiveMenu::flop(),
    };
    let g = subgame::build(&state_at_street(v, k, street)?, forced, &menu)?;
    if g.seats != seats || g.path.len() != n + 1 {
        return Err("the subgame doesn't lead to the decision".into());
    }
    let mut frozen = Vec::new();
    for (j, _) in forced.iter().enumerate().filter(|(_, a)| a.seat == v.bot) {
        let prev = solves.by_actions.get(&j).ok_or("the bot's earlier decision on this street wasn't solved live")?;
        let sg = prev.strat.get(&prev.g.current()).ok_or("no strategy at an earlier decision")?;
        let node = g.path[j];
        if g.nodes[node as usize].n as usize * H != sg.len() {
            return Err(format!("the bot's decision {j} on this street has a different set of options than when it was made"));
        }
        frozen.push((node, sg.clone()));
    }
    Ok((g, frozen))
}

/// The bot's options and its hand's probabilities in `solved`.
fn answer(v: &View, solved: &Solved, solves: u32) -> Result<Answer, String> {
    let g = &solved.g;
    let node = g.current();
    let q = g.player_of(v.bot).ok_or("the bot isn't in the subgame")?;
    let nd = &g.nodes[node as usize];
    if nd.kind != Kind::Decision(q as u8) {
        return Err("live solve: the current node is not the bot's".into());
    }
    let sg = solved.strat.get(&node).ok_or("live solve: no strategy at the current node")?;
    let h = hand(v.hole);
    let probs: Vec<f64> = (0..nd.n as usize).map(|a| sg[a * H + h] as f64).collect();
    if !(probs.iter().sum::<f64>() > 0.0) {
        return Err("live solve: no strategy for the bot's hand".into());
    }
    Ok(Answer {
        options: g.actions(nd).to_vec(),
        probs,
        solves,
        iterations: solved.iterations,
        decision_nodes: g.decisions(),
        exploitability_pct: solved.exploitability.map(|x| x / g.pot.max(1) as f64 * 100.0),
        bot_range: solved.ranges[q].iter().map(|&x| x as f64).sum(),
        opp_range: effective_hands(&solved.ranges[1 - q]),
        empty_guess: solved.empty_guess,
        dead: g.dead,
    })
}

/// The state at the bot's decision on `street` and the two seats, if it can
/// be solved live.
fn decision(r: &Request, street: Street) -> Result<(State, [usize; 2]), String> {
    if r.range_bot.len() != H || r.range_human.len() != H {
        return Err(format!("ranges must have {H} weights"));
    }
    let s = replay(&r.view)?;
    if s.street != street {
        return Err(format!("not a {street:?} decision"));
    }
    let seats = eligible(&r.view, &s).ok_or("not a live decision (the pot isn't just the bot and the human since the street began)")?;
    Ok((s, seats))
}

impl Live {
    pub fn with_net(net: Net) -> Live {
        Live { net: Some(Arc::new(net)), ..Live::default() }
    }

    /// The bot's options on the river and their probabilities for its hand.
    /// A hand its range gives no weight plays them equally often, as on the
    /// box.
    pub fn river(&mut self, r: &Request) -> Result<Answer, String> {
        let (s, seats) = decision(r, Street::River)?;
        self.river.keep(river_key(r));
        let n = s.actions.len() - street_start(&s.actions, Street::River);
        let mut solves = 0;
        self.solve_river(r, &s, n, seats, &mut solves)?;
        answer(&r.view, &self.river.by_actions[&n], solves)
    }

    /// The river solve with its first `n` real actions taken, if the hand's
    /// solves don't have it yet.
    fn solve_river(&mut self, r: &Request, s: &State, n: usize, seats: [usize; 2], solves: &mut u32) -> Result<(), String> {
        if self.river.by_actions.contains_key(&n) {
            return Ok(());
        }
        let v = &r.view;
        let k = street_start(&s.actions, Street::River);
        for j in (0..n).filter(|j| v.actions[k + j].seat == v.bot) {
            self.solve_river(r, s, j, seats, solves)?;
        }
        let (g, frozen) = tree(v, s, Street::River, n, seats, &self.river)?;
        let (root, empty_guess) = ranges(r, seats);
        let mut sv = Solver::new(&g, &v.board, root, frozen);
        sv.run(r.iterations);
        let exploitability = Some(sv.exploitability());
        let strat = decisions(&g).map(|i| (i, sv.strategy(i))).collect();
        let (ranges, iterations) = (sv.ranges.clone(), sv.iterations);
        *solves += 1;
        self.river.by_actions.insert(n, Solved { g, strat, ranges, empty_guess, iterations, exploitability, spot: None });
        Ok(())
    }

    /// Start solving the bot's flop or turn decision (in place of any other
    /// still being run). Its own hand must have some weight in its range.
    pub fn start(&mut self, r: &Request) -> Result<(), String> {
        self.running = None;
        let v = &r.view;
        let street = if v.board.len() == 3 { Street::Flop } else { Street::Turn };
        let (s, seats) = decision(r, street)?;
        let solves = if street == Street::Flop { &mut self.flop } else { &mut self.turn };
        solves.keep(hand_key(v, r.seed));
        let n = s.actions.len() - street_start(&s.actions, street);
        let (g, frozen) = tree(v, &s, street, n, seats, solves)?;
        let (ranges, empty_guess) = ranges(r, seats);
        let q = g.player_of(v.bot).ok_or("the bot isn't in the subgame")?;
        if !(ranges[q][hand(v.hole)] > 0.0) {
            return Err("the bot's hand isn't in its range".into());
        }
        let solver = if street == Street::Flop {
            let net = self.net.as_ref().ok_or("there's no flop net")?;
            let known = solves.by_actions.values().find(|x| x.ranges == ranges).and_then(|x| x.spot.clone());
            let first = usize::from(flop_solver::swapped(&g));
            let spot = known.unwrap_or_else(|| Arc::new(Spot::new(net, [v.board[0], v.board[1], v.board[2]], [&ranges[first], &ranges[1 - first]])));
            let solver = FlopSolver::new(net.clone(), spot.clone(), &g, &frozen);
            Solving::Flop(g, solver, spot)
        } else {
            let board = [v.board[0], v.board[1], v.board[2], v.board[3]];
            Solving::Turn(TurnSolver::new(g, &board, &ranges, frozen, false))
        };
        self.running = Some(Running { view: v.clone(), n, solver, ranges, empty_guess });
        Ok(())
    }

    /// Run the solve `iterations` more; returns how many it has had.
    pub fn run(&mut self, iterations: u32) -> u32 {
        match self.running.as_mut().map(|r| &mut r.solver) {
            Some(Solving::Flop(_, s, _)) => {
                s.run(iterations);
                s.iterations()
            }
            Some(Solving::Turn(s)) => {
                s.run(iterations);
                s.iterations()
            }
            None => 0,
        }
    }

    /// End the solve: the bot's options and their probabilities for its
    /// hand. It is kept for the rest of the hand.
    pub fn finish(&mut self) -> Result<Answer, String> {
        let Running { view, n, solver, ranges, empty_guess } = self.running.take().ok_or("no solve is running")?;
        let (solves, solved) = match solver {
            Solving::Flop(g, sv, spot) => {
                let strat = decisions(&g).map(|i| (i, sv.strategy(i))).collect();
                (&mut self.flop, Solved { g, strat, ranges, empty_guess, iterations: sv.iterations(), exploitability: None, spot: Some(spot) })
            }
            Solving::Turn(sv) => {
                let iterations = sv.iterations();
                let strat = decisions(&sv.g).filter(|&i| !sv.g.nodes[i as usize].river).map(|i| (i, sv.strategy(i))).collect();
                (&mut self.turn, Solved { g: sv.g, strat, ranges, empty_guess, iterations, exploitability: None, spot: None })
            }
        };
        let out = answer(&view, &solved, 1)?;
        solves.by_actions.insert(n, solved);
        Ok(out)
    }

    /// The ranges at the start of the turn or river, the bot's and the
    /// human's, when every decision the bot made on the street before was
    /// solved live: the last solve's root ranges × its strategies along that
    /// street's real actions. (Hands that hold the new card are still in
    /// them.)
    pub fn so_far(&self, v: &View, seed: u64) -> Option<[Vec<f32>; 2]> {
        let s = replay(v).ok()?;
        let (before, solves) = match s.street {
            Street::Turn => (Street::Flop, &self.flop),
            Street::River => (Street::Turn, &self.turn),
            _ => return None,
        };
        if solves.key != hand_key(v, seed) {
            return None;
        }
        let played = &v.actions[street_start(&s.actions, before)..street_start(&s.actions, s.street)];
        let mut last = None;
        for (j, _) in played.iter().enumerate().filter(|(_, a)| a.seat == v.bot) {
            last = Some(solves.by_actions.get(&j)?);
        }
        let Solved { g, strat, ranges, .. } = last?;
        let mut ranges = ranges.clone();
        let mut node = 0u32;
        for a in played {
            let nd = &g.nodes[node as usize];
            let Kind::Decision(q) = nd.kind else { return None };
            if g.seats[q as usize] != a.seat {
                return None;
            }
            let e = g.records(nd).iter().position(|&rec| rec == (a.kind, a.to))?;
            let did = &strat.get(&node)?[e * H..(e + 1) * H];
            for (w, x) in ranges[q as usize].iter_mut().zip(did) {
                *w *= x;
            }
            node = g.children(nd)[e];
        }
        if g.nodes[node as usize].kind != Kind::Chance {
            return None;
        }
        if g.player_of(v.bot)? == 1 {
            ranges.swap(0, 1);
        }
        Some(ranges)
    }
}

/// The tree's decision nodes.
fn decisions(g: &Subgame) -> impl Iterator<Item = u32> + '_ {
    (0..g.nodes.len() as u32).filter(|&i| matches!(g.nodes[i as usize].kind, Kind::Decision(_)))
}
