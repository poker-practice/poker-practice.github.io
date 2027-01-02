//! A bot's decision after the flop, solved live: adapted from the 6-max
//! engine's cfr/sixmax_cfr/src/live/mod.rs (`eligible`, `solve`, `current`,
//! `decide`, `street_ranges`).
//!
//! - The subgame starts at the start of the street with the real pot and
//!   stacks; the street's real actions so far are in the tree as they
//!   happened (off-menu sizes inserted), and the chips of players who folded
//!   on earlier streets are dead money.
//! - On the flop and turn it has two players, the bot and the human. On the river there
//!   can be more bots, up to six players in all. How long that takes, and so
//!   how many it is worth doing for, is the caller's business.
//! - The root ranges come from the caller: the app's TypeScript engine
//!   computes them from the table, as the engine's `table_ranges` does, or,
//!   when the street before was solved live, takes them from that solve
//!   (`Live::so_far`). If a range is empty, every hand the board allows
//!   is taken instead.
//! - The bots' earlier decisions on the street are frozen to the strategies
//!   they were played from. On the river, the solve each came from is found
//!   among the hand's, or recomputed exactly (solves are deterministic). On
//!   the flop and turn it must be there: recomputing would take seconds, and a
//!   decision that wasn't solved live wasn't played by a solve's strategy.
//! - A flop solve has the flop's betting only and asks a neural net what the
//!   hands are worth when the turn card comes (`flop_solver`, `flop_net`).
//!   With more chips left than the net has seen, the table plays the flop.
//! - With more than two players, one solve serves every bot's decisions until
//!   someone bets a size it doesn't have (`Solves::of`).
//! - A solve can take seconds, so it is run a few iterations at a time
//!   (`start`, `run`, `finish`): the caller can do other things in between.
//! - Sampling the action is left to the caller.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::cards::Card;
use crate::flop_net::{Net, Spot};
use crate::flop_solver::{self, FlopSolver, MAX_DEPTH};
use crate::index::{hand, mask, H};
use crate::menu::LiveMenu;
use crate::replay::{replay, state_at_street, street_start, HistAction, View};
use crate::river_solver::RiverSolver;
use crate::rules::{Action, State, Street};
use crate::solver::Solver;
use crate::subgame::{self, in_hand, Kind, Subgame};
use crate::turn_solver::TurnSolver;

/// A solve of a street.
struct Solve {
    solver: Box<dyn Solver>,
    /// Root ranges per player (`Subgame::seats` order), as solved.
    ranges: Vec<Vec<f32>>,
    empty_guess: bool,
    /// In chips a deal; only measured for a river.
    exploitability: Option<f64>,
    /// A flop's cards and ranges as the net takes them, for the next solve on
    /// the same flop.
    spot: Option<Arc<Spot>>,
}

/// The flop solver with its tree.
struct Flop {
    g: Subgame,
    solver: FlopSolver,
}

impl Solver for Flop {
    fn tree(&self) -> &Subgame {
        &self.g
    }

    fn iterations(&self) -> u32 {
        self.solver.iterations()
    }

    fn run(&mut self, iterations: u32) {
        self.solver.run(iterations)
    }

    fn strategy(&self, node: u32) -> Vec<f32> {
        self.solver.strategy(node)
    }

    fn exploitability(&mut self) -> Option<f64> {
        None
    }

    fn finish(&mut self) {}
}

impl Solve {
    /// Measured, and stripped of what only running takes.
    fn finish(mut self) -> Solve {
        self.exploitability = self.solver.exploitability();
        self.solver.finish();
        self
    }
}

/// One hand's solves on a street, keyed by the number of the street's actions
/// taken.
#[derive(Default)]
struct Solves {
    key: u64,
    by_actions: BTreeMap<usize, Solve>,
}

impl Solves {
    /// Keep the solves if they are `key`'s; otherwise start afresh.
    fn keep(&mut self, key: u64) {
        if self.key != key {
            self.key = key;
            self.by_actions.clear();
        }
    }

    /// The solve that the decision after `line` (the street's actions before
    /// it) is played from, and the decision's node in it.
    ///
    /// With two players each decision has its own, as on the box. With more, a
    /// solve takes far longer, and the last one whose tree has the line will
    /// do: it holds every player's strategy, so the bots also play by the same
    /// one.
    fn of(&self, line: &[HistAction]) -> Option<(&Solve, u32)> {
        self.by_actions.range(..=line.len()).rev().find_map(|(&n, solve)| {
            let g = solve.solver.tree();
            let node = g.follow(line)?;
            (n == line.len() || g.seats.len() > 2).then_some((solve, node))
        })
    }
}

/// The decision being solved.
struct Running {
    view: View,
    street: Street,
    /// The street's actions before it.
    line: Vec<HistAction>,
    /// Its solve (None if an earlier one has the line), and the iterations
    /// that are still to run.
    solve: Option<Solve>,
    left: u32,
    /// The solves it took.
    solves: u32,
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
    /// Identifies the hand: the app's hand-id hash.
    pub seed: u64,
    pub iterations: u32,
    /// Root range weights over the 1,326 hands (`index::hole_index` order) for
    /// each player in the hand since the street began, in seat order.
    pub ranges: Vec<Vec<f32>>,
}

#[derive(Debug, Default)]
pub struct Answer {
    /// The bot's real options and its probability of each, for its hand.
    pub options: Vec<Action>,
    pub probs: Vec<f64>,
    /// The solves this decision took (0 if an earlier one answered it).
    pub solves: u32,
    /// Of the solve it is played from, as is the rest.
    pub iterations: u32,
    pub decision_nodes: usize,
    /// In % of the pot at the root; only measured for a river.
    pub exploitability_pct: Option<f64>,
    /// Σ weight of the bot's range, and the effective number of hands in the
    /// human's.
    pub bot_range: f64,
    pub opp_range: f64,
    /// Another player's range came out empty.
    pub empty_guess: bool,
    pub dead: i32,
}

/// The seats in the hand since the street began, if the decision can be solved
/// live: on the river, or before it with only two, the bot and the human among
/// them; on the flop also not too deep for the net.
pub fn eligible(v: &View, s: &State) -> Option<Vec<usize>> {
    let most = match s.street {
        Street::Flop | Street::Turn => 2,
        Street::River => crate::rules::SEATS,
        _ => return None,
    };
    let human = v.human?;
    let start = state_at_street(v, street_start(&s.actions, s.street), s.street).ok()?;
    let seats = in_hand(&start);
    let pot: i32 = start.players.iter().map(|p| p.commit).sum();
    let left = seats.iter().map(|&i| start.players[i].stack).min()?;
    if s.street == Street::Flop && f64::from(left) > MAX_DEPTH * f64::from(pot) {
        return None;
    }
    (human != v.bot && seats.len() <= most && seats.contains(&v.bot) && seats.contains(&human)).then_some(seats)
}

fn fnv(h: u64, bytes: &[u8]) -> u64 {
    bytes.iter().fold(h, |h, &b| (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3))
}

fn hand_key(seed: u64) -> u64 {
    fnv(0xcbf2_9ce4_8422_2325, &seed.to_le_bytes())
}

/// The hand, the ranges and the iterations: all that a river's first solve
/// depends on. (Not the bot: they share their solves.)
fn river_key(r: &Request) -> u64 {
    let h = fnv(hand_key(r.seed), &r.iterations.to_le_bytes());
    r.ranges.iter().flatten().fold(h, |h, x| fnv(h, &x.to_bits().to_le_bytes()))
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

/// The root ranges, board hands zeroed, empty ones replaced, and whether
/// another player's than the bot's came out empty.
fn root_ranges(r: &Request, seats: &[usize]) -> (Vec<Vec<f32>>, bool) {
    let board = &r.view.board;
    let mut empty = false;
    let ranges = r
        .ranges
        .iter()
        .zip(seats)
        .map(|(range, &seat)| {
            let mut w = range.clone();
            mask(&mut w, board);
            if w.iter().all(|&x| x == 0.0) {
                w = any_hand(board);
                empty |= seat != r.view.bot;
            }
            w
        })
        .collect();
    (ranges, empty)
}

/// The places in `line` of the bots' decisions.
fn by_bots<'a>(line: &'a [HistAction], v: &'a View) -> impl Iterator<Item = usize> + 'a {
    (0..line.len()).filter(|&j| Some(line[j].seat) != v.human)
}

/// The solve for the decision after `line`, ready to run: of the street that
/// starts at `start`, with the line in its tree and the bots' decisions in it
/// frozen as the earlier `solves` have them.
fn begin(v: &View, start: &State, line: &[HistAction], (ranges, empty_guess): (Vec<Vec<f32>>, bool), solves: &Solves, net: Option<&Arc<Net>>) -> Result<Solve, String> {
    let menu = match start.street {
        Street::River => LiveMenu::river(),
        Street::Turn => LiveMenu::turn(),
        _ => LiveMenu::flop(),
    };
    let g = subgame::build(start, line, &menu)?;
    if g.path.len() != line.len() + 1 {
        return Err("the subgame doesn't lead to the decision".into());
    }
    let mut frozen = Vec::new();
    for j in by_bots(line, v) {
        let (solve, node) = solves.of(&line[..j]).ok_or("an earlier decision on this street wasn't solved live")?;
        let played = solve.solver.strategy(node);
        if g.nodes[g.path[j] as usize].n as usize * H != played.len() {
            return Err(format!("decision {j} on this street has a different set of options than when it was made"));
        }
        frozen.push((g.path[j], played));
    }
    let board = |n| v.board.get(..n).ok_or("too few cards on the board");
    let mut spot = None;
    let solver: Box<dyn Solver> = match start.street {
        Street::River => Box::new(RiverSolver::new(g, board(5)?.try_into().expect("5 cards"), &ranges, frozen)),
        Street::Turn => Box::new(TurnSolver::new(g, board(4)?.try_into().expect("4 cards"), ranges[..].try_into().expect("2 ranges"), frozen, false)),
        _ => {
            let net = net.ok_or("there's no flop net")?;
            let known = solves.by_actions.values().find(|x| x.ranges == ranges).and_then(|x| x.spot.clone());
            let first = usize::from(flop_solver::swapped(&g));
            let flop = board(3)?.try_into().expect("3 cards");
            let at = known.unwrap_or_else(|| Arc::new(Spot::new(net, flop, [&ranges[first], &ranges[1 - first]])));
            spot = Some(at.clone());
            let solver = FlopSolver::new(net.clone(), at, &g, &frozen);
            Box::new(Flop { g, solver })
        }
    };
    Ok(Solve { solver, ranges, empty_guess, exploitability: None, spot })
}

/// The bot's options and its hand's probabilities at `node` of `solve`.
fn answer(v: &View, solve: &Solve, node: u32, solves: u32) -> Result<Answer, String> {
    let g = solve.solver.tree();
    let player = |seat: usize| g.player_of(seat).ok_or("live solve: a player isn't in the subgame");
    let (bot, human) = (player(v.bot)?, player(v.human.ok_or("live solve: no human")?)?);
    let nd = &g.nodes[node as usize];
    if nd.kind != Kind::Decision(bot as u8) {
        return Err("live solve: the current node is not the bot's".into());
    }
    let played = solve.solver.strategy(node);
    let h = hand(v.hole);
    let probs: Vec<f64> = (0..nd.n as usize).map(|a| played[a * H + h] as f64).collect();
    if !(probs.iter().sum::<f64>() > 0.0) {
        return Err("live solve: no strategy for the bot's hand".into());
    }
    Ok(Answer {
        options: g.actions(nd).to_vec(),
        probs,
        solves,
        iterations: solve.solver.iterations(),
        decision_nodes: g.decisions(),
        exploitability_pct: solve.exploitability.map(|x| x / g.pot.max(1) as f64 * 100.0),
        bot_range: solve.ranges[bot].iter().map(|&x| x as f64).sum(),
        opp_range: effective_hands(&solve.ranges[human]),
        empty_guess: solve.empty_guess,
        dead: g.dead,
    })
}

impl Live {
    pub fn with_net(net: Net) -> Live {
        Live { net: Some(Arc::new(net)), ..Live::default() }
    }

    /// Start on the bot's decision (in place of any other still being
    /// solved).
    ///
    /// On the river, a hand that its range gives no weight plays all options
    /// equally often, as on the box. Before the river it must have some.
    pub fn start(&mut self, r: &Request) -> Result<(), String> {
        self.running = None;
        let v = &r.view;
        let s = replay(v)?;
        let seats = eligible(v, &s).ok_or("not a live decision")?;
        if r.ranges.len() != seats.len() || r.ranges.iter().any(|x| x.len() != H) {
            return Err(format!("expected {} ranges of {H} weights", seats.len()));
        }
        let ranges = root_ranges(r, &seats);
        let river = s.street == Street::River;
        if !river && seats.iter().zip(&ranges.0).any(|(&seat, w)| seat == v.bot && !(w[hand(v.hole)] > 0.0)) {
            return Err("the bot's hand isn't in its range".into());
        }
        let k = street_start(&s.actions, s.street);
        let (start, line) = (state_at_street(v, k, s.street)?, &v.actions[k..]);
        let solves = match s.street {
            Street::River => &mut self.river,
            Street::Turn => &mut self.turn,
            _ => &mut self.flop,
        };
        let net = self.net.as_ref();
        solves.keep(if river { river_key(r) } else { hand_key(r.seed) });
        let mut made = 0;
        if river {
            for line in by_bots(line, v).map(|j| &line[..j]) {
                if solves.of(line).is_none() {
                    let mut solve = begin(v, &start, line, ranges.clone(), solves, net)?;
                    solve.solver.run(r.iterations);
                    solves.by_actions.insert(line.len(), solve.finish());
                    made += 1;
                }
            }
        }
        let solve = if solves.of(line).is_some() { None } else { Some(begin(v, &start, line, ranges, solves, net)?) };
        made += solve.is_some() as u32;
        let left = if solve.is_some() { r.iterations } else { 0 };
        self.running = Some(Running { view: v.clone(), street: s.street, line: line.to_vec(), solve, left, solves: made });
        Ok(())
    }

    /// Run up to `iterations` more of the solve; returns how many it still
    /// has to run.
    pub fn run(&mut self, iterations: u32) -> u32 {
        let Some(Running { solve: Some(solve), left, .. }) = &mut self.running else { return 0 };
        let n = iterations.min(*left);
        solve.solver.run(n);
        *left -= n;
        *left
    }

    /// The bot's options and their probabilities for its hand, from the solve
    /// as it stands. It is kept for the rest of the hand.
    pub fn finish(&mut self) -> Result<Answer, String> {
        let Running { view, street, line, solve, solves: made, .. } = self.running.take().ok_or("nothing is being solved")?;
        let solves = match street {
            Street::River => &mut self.river,
            Street::Turn => &mut self.turn,
            _ => &mut self.flop,
        };
        if let Some(solve) = solve {
            solves.by_actions.insert(line.len(), solve.finish());
        }
        let (solve, node) = solves.of(&line).ok_or("the decision's solve is gone")?;
        answer(&view, solve, node, made)
    }

    /// The ranges at the start of the turn or river, in seat order, when every
    /// decision the bot made on the street before was solved live: the last
    /// solve's root ranges × its strategies along that street's real actions.
    /// (Hands that hold the new card are still in them.)
    pub fn so_far(&self, v: &View, seed: u64) -> Option<Vec<Vec<f32>>> {
        let s = replay(v).ok()?;
        let (before, solves) = match s.street {
            Street::Turn => (Street::Flop, &self.flop),
            Street::River => (Street::Turn, &self.turn),
            _ => return None,
        };
        if solves.key != hand_key(seed) {
            return None;
        }
        let played = v.actions.get(street_start(&s.actions, before)..street_start(&s.actions, s.street))?;
        let mut last = None;
        for j in by_bots(played, v) {
            last = Some(solves.of(&played[..j])?.0);
        }
        let Solve { solver, ranges, .. } = last?;
        let g = solver.tree();
        let mut ranges = ranges.clone();
        let mut node = 0;
        for a in played {
            let Kind::Decision(q) = g.nodes[node as usize].kind else { return None };
            let (e, next) = g.step(node, a)?;
            for (w, x) in ranges[q as usize].iter_mut().zip(&solver.strategy(node)[e * H..]) {
                *w *= x;
            }
            node = next;
        }
        (g.nodes[node as usize].kind == Kind::Chance).then_some(ranges)
    }
}
