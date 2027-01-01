use rand::rngs::SmallRng;
use rand::seq::SliceRandom;
use rand::{Rng, SeedableRng};

use crate::cards::{parse, rank, Card};
use crate::hand_eval::eval7;
use crate::live::{eligible, Live, Request};
use crate::menu::LiveMenu;
use crate::replay::{replay, HistAction, View};
use crate::rules::{Action, ActionType, Phase, State, Status, Street, SEATS};
use crate::showdown::{hand, holes, mask, H};
use crate::solver::Solver;
use crate::subgame::{self, Kind, Node, Subgame};
use crate::turn_solver::TurnSolver;
use crate::flop_net::Net;

fn card(s: &str) -> Card {
    parse(s).unwrap()
}

/// What a scripted action does.
#[derive(Clone, Copy)]
enum Do {
    Fold,
    Passive,
    To(i32),
}

/// A 6-handed hand (seat 0 on the button) played by script until the start
/// of `street`, with a shuffled deck; None if it has no betting.
fn scripted(street: Street, seed: u64, stacks: [i32; SEATS], script: &[Do]) -> Option<State> {
    let mut rng = SmallRng::seed_from_u64(seed);
    let mut deck: Vec<Card> = (0..52).collect();
    deck.shuffle(&mut rng);
    let mut s = State::new_table(stacks, None);
    s.start_hand(deck);
    let mut k = 0;
    loop {
        match s.phase {
            Phase::Betting => {
                let l = s.legal().unwrap();
                let a = match script.get(k).copied().unwrap_or(Do::Passive) {
                    Do::Fold if l.can_fold => Action::new(ActionType::Fold),
                    Do::To(to) if l.can_raise => Action::to(if l.opening { ActionType::Bet } else { ActionType::Raise }, to),
                    _ => Action::new(if l.can_check { ActionType::Check } else { ActionType::Call }),
                };
                s.apply(a);
                k += 1;
            }
            Phase::StreetComplete => {
                s.advance_street();
                if s.street == street && s.phase == Phase::Betting {
                    return Some(s);
                }
            }
            _ => return None,
        }
    }
}

/// Leaves UTG and MP heads-up with dead money: UTG raises to 6, MP calls,
/// CO/BTN/SB fold, BB calls; on the flop BB checks, UTG bets 10, MP calls,
/// BB folds (dead: SB 1 + BB 6).
const DEAD_SCRIPT: [Do; 10] = [Do::To(6), Do::Passive, Do::Fold, Do::Fold, Do::Fold, Do::Passive, Do::Passive, Do::To(10), Do::Passive, Do::Fold];

/// The default spot: UTG and MP heads-up on `street` with 7 chips dead.
fn at_street(street: Street, seed: u64) -> State {
    with_stacks(street, seed, [400; SEATS])
}

/// The default spot with these stacks.
fn with_stacks(street: Street, seed: u64, stacks: [i32; SEATS]) -> State {
    let s = scripted(street, seed, stacks, &DEAD_SCRIPT).unwrap();
    assert_eq!(subgame::two_left(&s), Some([3, 4]));
    s
}

/// Only checks and calls until the street: everyone stays in (no live solve
/// possible), used to make a blinds-only heads-up-ish spot: everyone but SB
/// and BB folds preflop (no dead money).
fn blinds_only(street: Street, seed: u64) -> State {
    let s = scripted(street, seed, [400; SEATS], &[Do::Fold, Do::Fold, Do::Fold, Do::Fold]).unwrap();
    assert_eq!(subgame::two_left(&s), Some([1, 2]));
    s
}

fn random_ranges(rng: &mut SmallRng) -> [Vec<f32>; 2] {
    ranges_without(rng, 0.4)
}

/// Every hand of these ranks ("KQ", "TT"), whatever its suits.
fn hands_of(ranks: &[&str]) -> Vec<f32> {
    let value = |c: u8| b"23456789TJQKA".iter().position(|&x| x == c).unwrap() as u8 + 2;
    let wanted: Vec<[u8; 2]> = ranks.iter().map(|r| [value(r.as_bytes()[0]), value(r.as_bytes()[1])]).collect();
    holes()
        .iter()
        .map(|&[a, b]| {
            let (a, b) = (rank(a), rank(b));
            (wanted.contains(&[a, b]) || wanted.contains(&[b, a])) as u8 as f32
        })
        .collect()
}

/// Random weights, this share of them 0.
fn ranges_without(rng: &mut SmallRng, share: f64) -> [Vec<f32>; 2] {
    let mut r = || (0..H).map(|_| if rng.gen_bool(share) { 0.0 } else { rng.gen::<f32>() }).collect::<Vec<f32>>();
    [r(), r()]
}

/// Bettor (player 0) with sets of kings and 6-5 air against a bluff-catcher
/// (aces), one pot-size bet: the bettor bets every set and bluffs half as
/// often as it value-bets; the catcher calls half the time.
#[test]
fn polarized_river_reaches_the_known_equilibrium() {
    let node = |kind, contrib, first, n| Node { kind, river: false, contrib, first, n };
    let g = Subgame {
        nodes: vec![
            node(Kind::Decision(0), [10, 10], 0, 2),
            node(Kind::Showdown, [10, 10], 0, 0),
            node(Kind::Decision(1), [30, 10], 2, 2),
            node(Kind::Fold(0), [30, 10], 0, 0),
            node(Kind::Showdown, [30, 30], 0, 0),
        ],
        kids: vec![1, 2, 3, 4],
        acts: vec![Action::new(ActionType::Check); 4],
        recs: vec![(ActionType::Check, 0); 4],
        street: Street::River,
        path: vec![0],
        path_edges: vec![],
        path_inserted: vec![],
        pot: 20,
        dead: 0,
        seats: [0, 1],
    };
    let board = ["Kh", "Qd", "7c", "4s", "2h"].map(card);
    let mut r0 = vec![0f32; H];
    let mut r1 = vec![0f32; H];
    let kings: Vec<usize> = [("Kd", "Kc"), ("Kd", "Ks"), ("Kc", "Ks")].iter().map(|(a, b)| hand([card(a), card(b)])).collect();
    let mut air = Vec::new();
    for s6 in ["c", "d", "h", "s"] {
        for s5 in ["c", "d", "h", "s"] {
            air.push(hand([card(&format!("6{s6}")), card(&format!("5{s5}"))]));
        }
    }
    for &h in kings.iter().chain(&air) {
        r0[h] = 1.0;
    }
    let aces = ["Ac", "Ad", "Ah", "As"];
    for i in 0..4 {
        for j in i + 1..4 {
            r1[hand([card(aces[i]), card(aces[j])])] = 1.0;
        }
    }
    let mut sv = Solver::new(&g, &board, [r0, r1.clone()], vec![]);
    sv.run(4000);
    let bet = sv.strategy(0);
    let call = sv.strategy(2);
    for &h in &kings {
        assert!(bet[H + h] > 0.98, "sets bet {}", bet[H + h]);
    }
    let bluffs: f32 = air.iter().map(|&h| bet[H + h]).sum();
    assert!((bluffs - 1.5).abs() < 0.15, "bluff combos {bluffs} (want 1.5)");
    let calls: Vec<f32> = (0..H).filter(|&h| r1[h] > 0.0).map(|h| call[H + h]).collect();
    let mean = calls.iter().sum::<f32>() / calls.len() as f32;
    assert!((mean - 0.5).abs() < 0.05, "call frequency {mean} (want 0.5)");
    let x = sv.exploitability();
    assert!(x < 0.1, "exploitability {x} chips");
}

/// Dead money changes the prices: the same toy with 20 chips dead (pot 40,
/// a 20-chip bet) has the catcher call 2/3 of the time (a bluff risks 20 to
/// win 40) and the bettor bluff a third as often as it value-bets (a call
/// risks 20 to win 60).
#[test]
fn dead_money_changes_the_equilibrium_as_it_should() {
    let node = |kind, contrib, first, n| Node { kind, river: false, contrib, first, n };
    let g = Subgame {
        nodes: vec![
            node(Kind::Decision(0), [10, 10], 0, 2),
            node(Kind::Showdown, [10, 10], 0, 0),
            node(Kind::Decision(1), [30, 10], 2, 2),
            node(Kind::Fold(0), [30, 10], 0, 0),
            node(Kind::Showdown, [30, 30], 0, 0),
        ],
        kids: vec![1, 2, 3, 4],
        acts: vec![Action::new(ActionType::Check); 4],
        recs: vec![(ActionType::Check, 0); 4],
        street: Street::River,
        path: vec![0],
        path_edges: vec![],
        path_inserted: vec![],
        pot: 40,
        dead: 20,
        seats: [0, 1],
    };
    let board = ["Kh", "Qd", "7c", "4s", "2h"].map(card);
    let mut r0 = vec![0f32; H];
    let mut r1 = vec![0f32; H];
    let kings: Vec<usize> = [("Kd", "Kc"), ("Kd", "Ks"), ("Kc", "Ks")].iter().map(|(a, b)| hand([card(a), card(b)])).collect();
    let mut air = Vec::new();
    for s6 in ["c", "d", "h", "s"] {
        for s5 in ["c", "d", "h", "s"] {
            air.push(hand([card(&format!("6{s6}")), card(&format!("5{s5}"))]));
        }
    }
    for &h in kings.iter().chain(&air) {
        r0[h] = 1.0;
    }
    let aces = ["Ac", "Ad", "Ah", "As"];
    for i in 0..4 {
        for j in i + 1..4 {
            r1[hand([card(aces[i]), card(aces[j])])] = 1.0;
        }
    }
    let mut sv = Solver::new(&g, &board, [r0, r1.clone()], vec![]);
    sv.run(4000);
    let bet = sv.strategy(0);
    let call = sv.strategy(2);
    for &h in &kings {
        assert!(bet[H + h] > 0.98, "sets bet {}", bet[H + h]);
    }
    let bluffs: f32 = air.iter().map(|&h| bet[H + h]).sum();
    // The catcher calls 20 to win 60 (needs 25%): bluffs are a quarter of
    // the bets, a third of the 3 value combos.
    assert!((bluffs - 1.0).abs() < 0.12, "bluff combos {bluffs} (want 1)");
    let calls: Vec<f32> = (0..H).filter(|&h| r1[h] > 0.0).map(|h| call[H + h]).collect();
    let mean = calls.iter().sum::<f32>() / calls.len() as f32;
    // The bluffs must be indifferent: fold equity 40 vs a 20 bet → call 2/3.
    assert!((mean - 2.0 / 3.0).abs() < 0.05, "call frequency {mean} (want 2/3)");
    // Measured on a constant-sum game (each pair's payoffs add up to the
    // dead money), exploitability still goes to 0.
    let x = sv.exploitability();
    assert!(x.abs() < 0.1, "exploitability {x} chips");
}

#[test]
fn subgames_see_the_dead_money() {
    let s = at_street(Street::River, 1);
    let g = subgame::build(&s, &[], &LiveMenu::river()).unwrap();
    assert_eq!(g.seats, [3, 4]);
    assert_eq!(g.dead, 7, "SB's blind and BB's preflop call");
    assert_eq!(g.pot, 39);
    assert_eq!(g.nodes[0].contrib, [16, 16]);
    // Three players in the hand: no subgame.
    let three = scripted(Street::River, 1, [400; SEATS], &[Do::To(6), Do::Passive, Do::Fold, Do::Fold, Do::Fold, Do::Passive]).unwrap();
    assert!(subgame::build(&three, &[], &LiveMenu::river()).is_err());
}

#[test]
fn river_solves_converge_and_are_deterministic() {
    let mut rng = SmallRng::seed_from_u64(9);
    for seed in 0..3 {
        let s = if seed == 0 { blinds_only(Street::River, seed) } else { at_street(Street::River, seed) };
        let g = subgame::build(&s, &[], &LiveMenu::river()).unwrap();
        assert!(g.decisions() > 10);
        let ranges = random_ranges(&mut rng);
        let mut a = Solver::new(&g, &s.community, ranges.clone(), vec![]);
        a.run(50);
        let early = a.exploitability();
        a.run(550);
        let late = a.exploitability();
        let pct = late / g.pot as f64 * 100.0;
        assert!(late < early, "{early} -> {late}");
        eprintln!("river seed {seed}: pot {} dead {} nodes {}: {:.2}% -> {pct:.2}% of the pot", g.pot, g.dead, g.decisions(), early / g.pot as f64 * 100.0);
        // The limped 4-chip pot with 200bb behind is the harshest: 0.42%.
        assert!(pct < 1.0, "seed {seed}: exploitability {pct}% of the pot after 600 iterations");
        let mut b = Solver::new(&g, &s.community, ranges, vec![]);
        b.run(600);
        assert_eq!(a.strategy(0), b.strategy(0), "same inputs, same strategy");
    }
}

/// Pot 32 (6 of it dead) and 187 behind, with K-5-5-A on the board. The first
/// player has a pair of aces or kings and gives up betting big within a few
/// iterations; the other one has full houses.
fn full_houses(street: Street) -> (State, Vec<Card>, [Vec<f32>; 2]) {
    let script = [Do::To(5), Do::Passive, Do::Fold, Do::Fold, Do::Fold, Do::Passive, Do::Passive, Do::To(8), Do::Passive, Do::Fold];
    let s = scripted(street, 1, [200; SEATS], &script).unwrap();
    let board = ["Kh", "5c", "5h", "Ah", "7c"].map(card);
    (s, board[..if street == Street::Turn { 4 } else { 5 }].to_vec(), [hands_of(&["KQ", "AQ"]), hands_of(&["AA", "KK", "QQ", "AK"])])
}

/// How often the second player folds aces full to each of the first player's
/// bets, given the strategies of a solve of `full_houses`.
fn aces_full_folded(g: &Subgame, strategy: impl Fn(u32) -> Vec<f32>) -> Vec<(i32, f32)> {
    let (root, aces) = (&g.nodes[0], hand([card("Ad"), card("Ac")]));
    let bets = g.records(root).iter().zip(g.children(root)).skip(1);
    bets.map(|(&(_, to), &reply)| {
        assert_eq!(g.actions(&g.nodes[reply as usize])[0].kind, ActionType::Fold);
        (to, strategy(reply)[aces])
    })
    .collect()
}

/// A solve keeps learning the answer to a bet after the opponent has given
/// the bet up, and the answer's average keeps up with it. (When lines the
/// opponent didn't take were left out of an iteration, the average stayed
/// what it was in the first few: aces full folded to an all-in half the
/// time.)
#[test]
fn bets_the_opponent_gives_up_are_still_answered_well() {
    let (s, board, ranges) = full_houses(Street::River);
    let g = subgame::build(&s, &[], &LiveMenu::river()).unwrap();
    assert_eq!((g.pot, g.dead), (32, 6));
    let mut sv = Solver::new(&g, &board, ranges, vec![]);
    sv.run(400);
    let folded = aces_full_folded(&g, |i| sv.strategy(i));
    eprintln!("river: aces full fold {folded:?}");
    assert!(folded.len() >= 5 && folded.iter().all(|x| x.1 < 1e-3), "aces full fold: {folded:?}");
    let pct = sv.exploitability() / g.pot as f64 * 100.0;
    eprintln!("river: {pct:.3}% of the pot");
    assert!(pct < 0.1, "{pct}% of the pot");
}

/// The same on the turn.
#[test]
fn turn_bets_the_opponent_gives_up_are_still_answered_well() {
    let (s, board, ranges) = full_houses(Street::Turn);
    let g = subgame::build(&s, &[], &LiveMenu::turn()).unwrap();
    let mut sv = TurnSolver::new(g, &board[..].try_into().unwrap(), &ranges, vec![], true);
    sv.run(150);
    let folded = aces_full_folded(&sv.g, |i| sv.strategy(i));
    eprintln!("turn: aces full fold {folded:?}");
    assert!(folded.len() >= 3 && folded.iter().all(|x| x.1 < 1e-3), "aces full fold: {folded:?}");
    let pct = sv.exploitability() / sv.g.pot as f64 * 100.0;
    eprintln!("turn: {pct:.3}% of the pot");
    assert!(pct < 0.1, "{pct}% of the pot");
}

#[test]
fn real_off_menu_actions_are_inserted() {
    let s = at_street(Street::River, 3);
    let first = s.to_act as usize;
    let pot = s.pot;
    // An off-menu bet (none of ¼, ½, ¾, 1, 1½ pot rounds to pot/3 + 1 here).
    let odd = pot / 3 + 1;
    let menu = LiveMenu::river();
    let on_menu: Vec<i32> = menu.bets.iter().map(|f| (f * pot as f64).round() as i32).collect();
    assert!(!on_menu.contains(&odd), "{odd} is on the menu {on_menu:?}");
    let forced = [HistAction { seat: first, kind: ActionType::Bet, to: odd }];
    let g = subgame::build(&s, &forced, &menu).unwrap();
    assert_eq!(g.path.len(), 2);
    let root = &g.nodes[g.path[0] as usize];
    assert_eq!(g.records(root)[g.path_edges[0] as usize], (ActionType::Bet, odd));
    assert!(g.path_inserted[0]);
    let second = g.seats.iter().position(|&x| x != first).unwrap();
    assert_eq!(g.nodes[g.current() as usize].kind, Kind::Decision(second as u8));
    // An on-menu action is matched, not duplicated.
    let forced = [HistAction { seat: first, kind: ActionType::Bet, to: on_menu[3] }];
    let g2 = subgame::build(&s, &forced, &menu).unwrap();
    assert_eq!(g2.nodes[0].n + 1, g.nodes[0].n);
    assert!(!g2.path_inserted[0]);
}



/// What player `p` wins at a terminal holding `mine` against `theirs` on a
/// complete board: pot-share accounting (the main pot is twice the smaller
/// contribution plus the dead money; a bigger contribution's excess comes
/// back), independent of the solver's formula.
fn settle(c: [i32; 2], dead: i32, p: usize, result: std::cmp::Ordering) -> f64 {
    let m = c[0].min(c[1]);
    let main = (2 * m + dead) as f64;
    let back = (c[p] - m) as f64;
    let share = match result {
        std::cmp::Ordering::Greater => main,
        std::cmp::Ordering::Equal => main / 2.0,
        std::cmp::Ordering::Less => 0.0,
    };
    share + back - c[p] as f64
}

/// The settlement formula agrees with the rules engine's own payouts: play
/// the default dead-money spot to a showdown and to a fold, every board and
/// hand settled by `State::advance_street` (odd chips aside).
#[test]
fn settlement_matches_the_rules_engine() {
    for seed in 0..40 {
        let s = at_street(Street::River, seed);
        let start: Vec<i32> = s.players.iter().map(|p| p.stack + p.commit).collect();
        let [a, b] = subgame::two_left(&s).unwrap();
        let dead = s.players.iter().map(|p| p.commit).sum::<i32>() - s.players[a].commit - s.players[b].commit;
        // Check-check showdown.
        let mut t = s.clone();
        while t.phase == Phase::Betting {
            t.apply(Action::new(ActionType::Check));
        }
        let strength = |seat: usize| {
            let mut c = t.players[seat].hole.clone();
            c.extend_from_slice(&t.community);
            eval7(&c)
        };
        let (sa, sb) = (strength(a), strength(b));
        let c = [t.players[a].commit, t.players[b].commit];
        t.advance_street();
        for (q, seat) in [a, b].into_iter().enumerate() {
            let real = (t.players[seat].stack - start[seat]) as f64;
            let ord = if q == 0 { sa.cmp(&sb) } else { sb.cmp(&sa) };
            let want = settle(c, dead, q, ord);
            assert!((real - want).abs() <= 0.5, "seed {seed} seat {seat}: rules {real}, formula {want}");
        }
        // A bet and a fold.
        let mut t = s.clone();
        let l = t.legal().unwrap();
        t.apply(Action::to(ActionType::Bet, l.min_raise_to));
        t.apply(Action::new(ActionType::Fold));
        let (bettor, folder) = if t.players[a].status == Status::Folded { (b, a) } else { (a, b) };
        t.advance_street();
        assert_eq!((t.players[bettor].stack - start[bettor]) as i32, s.players[folder].commit + dead);
    }
}

/// What `p` holding `h` wins at `node` (state `s`), best-responding to an
/// opponent who plays uniformly at random with reach `ro` (per hand,
/// `holes()` order): every action through the rules port, every river card
/// dealt from the deck, every hand settled by pot-share accounting
/// (`settle`) and `eval7`. `strength[c][h']` is hand `h'`'s strength with
/// river card `c`.
fn brute_br(g: &Subgame, s: &State, node: u32, p: usize, h: [Card; 2], ro: &[f64], strength: &[Vec<u32>]) -> f64 {
    let nd = &g.nodes[node as usize];
    let kids = g.children(nd);
    let disjoint = |x: [Card; 2]| x[0] != h[0] && x[0] != h[1] && x[1] != h[0] && x[1] != h[1];
    let [sa, sb] = g.seats;
    let commits = |s: &State| [s.players[sa].commit, s.players[sb].commit];
    let dead = s.players.iter().map(|q| q.commit).sum::<i32>() - s.players[sa].commit - s.players[sb].commit;
    match nd.kind {
        Kind::Decision(q) => {
            assert_eq!((s.phase, s.to_act), (Phase::Betting, g.seats[q as usize] as i32), "the tree's seat to act");
            let vals: Vec<f64> = g
                .actions(nd)
                .iter()
                .zip(kids)
                .map(|(&a, &k)| {
                    let mut t = s.clone();
                    t.apply(a);
                    brute_br(g, &t, k, p, h, ro, strength)
                })
                .collect();
            if q as usize == p {
                vals.iter().copied().fold(f64::MIN, f64::max)
            } else {
                vals.iter().sum::<f64>() / vals.len() as f64
            }
        }
        Kind::Chance => {
            assert_eq!(s.phase, Phase::StreetComplete);
            let mut total = 0.0;
            for c in 0..52u8 {
                if s.community.contains(&c) || h.contains(&c) {
                    continue;
                }
                let ro2: Vec<f64> = holes().iter().zip(ro).map(|(&[a, b], &x)| if a == c || b == c { 0.0 } else { x }).collect();
                let mut t = s.clone();
                t.deck.retain(|&x| x != c);
                t.deck.push(c);
                t.advance_street();
                assert_eq!(t.community.last(), Some(&c));
                total += brute_br(g, &t, kids[0], p, h, &ro2, strength);
            }
            // Each pair of hands meets the 44 cards outside both and the board.
            total / 44.0
        }
        Kind::Fold(w) => {
            let folded = [sa, sb].iter().position(|&i| s.players[i].status == Status::Folded).expect("someone folded");
            assert_eq!(1 - folded, w as usize);
            let c = commits(s);
            let v = settle(c, dead, p, if w as usize == p { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Less });
            let reach: f64 = holes().iter().zip(ro).filter(|(&x, _)| disjoint(x)).map(|(_, &r)| r).sum();
            v * reach
        }
        Kind::Showdown => {
            assert_eq!(s.community.len(), 5);
            let c = s.community[4] as usize;
            let mut cards = h.to_vec();
            cards.extend_from_slice(&s.community);
            let mine = eval7(&cards);
            let cs = commits(s);
            let mut v = 0.0;
            for (k, (&x, &r)) in holes().iter().zip(ro).enumerate() {
                if r != 0.0 && disjoint(x) {
                    v += r * settle(cs, dead, p, mine.cmp(&strength[c][k]));
                }
            }
            v
        }
    }
}

/// Each hand's strength on `s`'s board with every river card (on the river,
/// with its own).
fn strengths(s: &State) -> Vec<Vec<u32>> {
    let (turn, river) = s.community.split_at(4);
    (0..52u8)
        .map(|c| {
            if turn.contains(&c) || river.iter().any(|&r| r != c) {
                return Vec::new();
            }
            let strength = |&[a, b]: &[Card; 2]| {
                if a == c || b == c || turn.contains(&a) || turn.contains(&b) {
                    0
                } else {
                    eval7(&[a, b, turn[0], turn[1], turn[2], turn[3], c])
                }
            };
            holes().iter().map(strength).collect()
        })
        .collect()
}

/// The solver's game is the real game: `best`'s values (a player's best
/// response to an untrained solve, whose average strategy is uniformly
/// random) against an independent walk of the same tree that plays every
/// action through the rules port, deals every river card and settles every
/// hand by pot-share accounting with the dead money (`brute_br`). Covers the
/// tree, fold and showdown payoffs, all-ins, and card removal between the
/// hands, the river and the board.
fn check_best_responses(name: &str, s: &State, g: &Subgame, ranges: &[Vec<f32>; 2], step: usize, mut best: impl FnMut(usize) -> Vec<f32>) {
    let strength = strengths(s);
    let ours: Vec<usize> = (0..H).filter(|&h| ranges[0][h] > 0.0 && ranges[1][h] > 0.0).step_by(step).collect();
    assert!(ours.len() >= 8);
    for p in 0..2 {
        let br = best(p);
        let ro: Vec<f64> = ranges[1 - p].iter().map(|&x| x as f64).collect();
        let want: Vec<f64> = std::thread::scope(|t| {
            let walks: Vec<_> = ours.iter().map(|&h| t.spawn({ let (ro, strength) = (&ro, &strength); move || brute_br(g, s, 0, p, holes()[h], ro, strength) })).collect();
            walks.into_iter().map(|w| w.join().unwrap()).collect()
        });
        let scale = want.iter().fold(1.0f64, |m, x| m.max(x.abs()));
        for (&h, &x) in ours.iter().zip(&want) {
            let y = br[h] as f64;
            assert!((x - y).abs() <= 1e-4 * scale, "{name} (dead {}) player {p} hand {h}: solver {y}, rules engine {x}", g.dead);
        }
    }
}

#[test]
fn river_best_responses_match_the_rules_engine() {
    let spots = [at_street(Street::River, 3), blinds_only(Street::River, 5), at_street(Street::River, 9)];
    for (i, s) in spots.iter().enumerate() {
        let g = subgame::build(s, &[], &LiveMenu::river()).unwrap();
        let mut ranges = random_ranges(&mut SmallRng::seed_from_u64(i as u64 + 40));
        ranges.iter_mut().for_each(|r| mask(r, &s.community));
        let mut sv = Solver::new(&g, &s.community, ranges.clone(), vec![]);
        check_best_responses(&format!("river {i}"), s, &g, &ranges, 37, |p| sv.best_response_values(p));
    }
}

/// Turn trees too, with equal and uneven stacks (either player can put in
/// more than the other has), and after an off-menu bet.
#[test]
fn turn_best_responses_match_the_rules_engine() {
    let odd = |s: &State| vec![HistAction { seat: s.to_act as usize, kind: ActionType::Bet, to: 11 }];
    let short = with_stacks(Street::Turn, 7, [400, 400, 400, 60, 130, 400]);
    let shorter = with_stacks(Street::Turn, 9, [400, 400, 400, 130, 45, 400]);
    let spots = [(at_street(Street::Turn, 3), vec![]), (blinds_only(Street::Turn, 5), vec![]), (short, vec![]), (shorter.clone(), vec![]), (shorter.clone(), odd(&shorter))];
    for (i, (s, forced)) in spots.iter().enumerate() {
        let build = || subgame::build(s, forced, &LiveMenu::turn()).unwrap();
        let mut ranges = ranges_without(&mut SmallRng::seed_from_u64(i as u64 + 40), 0.6);
        ranges.iter_mut().for_each(|r| mask(r, &s.community));
        let mut sv = TurnSolver::new(build(), &s.community[..].try_into().unwrap(), &ranges, vec![], true);
        check_best_responses(&format!("turn {i}"), s, &build(), &ranges, 17, |p| sv.best_response_values(p));
    }
}

/// A turn solver for `s` after `forced`, ready to run.
fn turn_solver(s: &State, forced: &[HistAction], ranges: &[Vec<f32>; 2], frozen: Vec<(u32, Vec<f32>)>, averages: bool) -> TurnSolver {
    let g = subgame::build(s, forced, &LiveMenu::turn()).unwrap();
    TurnSolver::new(g, &s.community[..].try_into().unwrap(), ranges, frozen, averages)
}

#[test]
fn turn_solves_converge() {
    let spots = [at_street(Street::Turn, 1), with_stacks(Street::Turn, 2, [400, 400, 400, 90, 260, 400]), with_stacks(Street::Turn, 4, [400, 400, 400, 260, 70, 400])];
    for (i, s) in spots.iter().enumerate() {
        let ranges = ranges_without(&mut SmallRng::seed_from_u64(i as u64), 0.85);
        let mut sv = turn_solver(s, &[], &ranges, vec![], true);
        let mut pct = |iterations| {
            sv.run(iterations);
            sv.exploitability() / sv.g.pot as f64 * 100.0
        };
        let (early, late) = (pct(20), pct(130));
        eprintln!("turn {i}: {early:.2}% of the pot after 20 iterations, {late:.2}% after 150");
        assert!(late < early / 4.0 && late < 1.5, "turn {i}: {early}% -> {late}%");
        assert!(late > -0.01);
    }
}

/// Run in parts, and without the river's averages (as the bots do), a solve
/// gives the same strategies.
#[test]
fn turn_solves_can_be_run_in_parts() {
    let s = at_street(Street::Turn, 6);
    let ranges = ranges_without(&mut SmallRng::seed_from_u64(3), 0.9);
    let (mut once, mut parts) = (turn_solver(&s, &[], &ranges, vec![], true), turn_solver(&s, &[], &ranges, vec![], false));
    once.run(60);
    for n in [1, 2, 50, 7] {
        parts.run(n);
    }
    assert_eq!((once.iterations(), parts.iterations()), (60, 60));
    let turn: Vec<u32> = (0..once.g.nodes.len() as u32).filter(|&i| !once.g.nodes[i as usize].river && matches!(once.g.nodes[i as usize].kind, Kind::Decision(_))).collect();
    assert!(turn.len() > 10);
    for i in turn {
        assert_eq!(once.strategy(i), parts.strategy(i), "node {i}");
    }
}

/// A frozen decision keeps its strategy, and the rest is solved against it.
#[test]
fn frozen_turn_decisions_stay_as_they_were_played() {
    let s = at_street(Street::Turn, 8);
    let ranges = ranges_without(&mut SmallRng::seed_from_u64(5), 0.9);
    let free = turn_solver(&s, &[], &ranges, vec![], false);
    // The first player always makes its biggest bet short of all-in.
    let n = free.g.nodes[0].n as usize;
    let mut fixed = vec![0f32; n * H];
    fixed[(n - 2) * H..(n - 1) * H].fill(1.0);
    let mut sv = turn_solver(&s, &[], &ranges, vec![(0, fixed.clone())], true);
    sv.run(150);
    let (kept, first) = (sv.strategy(0), if sv.g.nodes[0].kind == Kind::Decision(0) { 0 } else { 1 });
    for h in (0..H).filter(|&h| ranges[first][h] > 0.0 && !holes()[h].iter().any(|c| s.community.contains(c))) {
        assert!((0..n).all(|a| kept[a * H + h] == fixed[a * H + h]), "hand {h}");
    }
    let pct = sv.exploitability() / sv.g.pot as f64 * 100.0;
    assert!(pct.abs() < 1.5, "{pct}% of the pot");
}

/// Trees of all kinds of stacks and betting: every one can be solved, and
/// its strategies are strategies.
#[test]
fn turn_solves_of_random_hands_hold_up() {
    let mut rng = SmallRng::seed_from_u64(21);
    let mut solved = 0;
    for seed in 0..4000 {
        let stacks: [i32; SEATS] = std::array::from_fn(|_| if rng.gen_bool(0.3) { rng.gen_range(2..40) } else { rng.gen_range(40..800) });
        let script: Vec<Do> = (0..14).map(|_| match rng.gen_range(0..10) { 0..=3 => Do::Fold, 4..=7 => Do::Passive, _ => Do::To(rng.gen_range(2..60)) }).collect();
        let Some(s) = scripted(Street::Turn, seed, stacks, &script).filter(|s| subgame::two_left(s).is_some()) else { continue };
        let first = s.to_act as usize;
        let l = s.legal().unwrap();
        // Half of them after a bet of any size.
        let forced: Vec<HistAction> = if l.can_raise && rng.gen_bool(0.5) {
            let mut t = s.clone();
            t.apply(Action::to(ActionType::Bet, rng.gen_range(l.min_raise_to..=l.max_raise_to)));
            let a = t.actions.last().unwrap();
            vec![HistAction { seat: first, kind: a.kind, to: a.to }]
        } else {
            vec![]
        };
        let ranges = ranges_without(&mut rng, 0.97);
        let mut sv = turn_solver(&s, &forced, &ranges, vec![], true);
        sv.run(3);
        let x = sv.exploitability();
        assert!(x.is_finite() && x > -1e-3, "hand {seed}: exploitability {x}");
        let n = sv.g.nodes[0].n as usize;
        let st = sv.strategy(0);
        for h in 0..H {
            let total: f32 = (0..n).map(|a| st[a * H + h]).sum();
            assert!((total - 1.0).abs() < 1e-4, "hand {seed}: strategy adds up to {total}");
        }
        solved += 1;
    }
    eprintln!("{solved} random turns solved");
    assert!(solved > 100);
}

/// The bot's view of `s` (at the bot's turn): stacks before the blinds,
/// its own cards, the board and the actions so far.
fn view_of(s: &State, bot: usize, human: usize) -> View {
    let mut stacks = [0; SEATS];
    for (i, p) in s.players.iter().enumerate() {
        stacks[i] = p.stack + p.commit;
    }
    View {
        bot,
        button: s.button as usize,
        stacks,
        hole: [s.players[bot].hole[0], s.players[bot].hole[1]],
        board: s.community.clone(),
        actions: s.actions.iter().map(|a| HistAction { seat: a.seat, kind: a.kind, to: a.to }).collect(),
        human: Some(human),
    }
}

fn request_for(s: &State, bot: usize, human: usize, seed: u64) -> Request {
    request_without(s, bot, human, seed, 0.4)
}

/// A request whose ranges have this share of the hands at no weight.
fn request_without(s: &State, bot: usize, human: usize, seed: u64, share: f64) -> Request {
    let mut rng = SmallRng::seed_from_u64(seed);
    let [mut range_bot, range_human] = ranges_without(&mut rng, share);
    let h = [s.players[bot].hole[0], s.players[bot].hole[1]];
    range_bot[hand(h)] = 0.7;
    Request { view: view_of(s, bot, human), seed, iterations: 200, range_bot, range_human }
}

/// A river line through the decision API: the bot (UTG) checks, the human
/// (MP) bets an off-menu size, the bot answers. The second decision freezes
/// the bot's check at the strategy of the first solve, which it still has
/// or, starting afresh, recomputes identically.
#[test]
fn river_decisions_freeze_earlier_play_and_recompute_exactly() {
    let mut s = at_street(Street::River, 11);
    let (bot, human) = (3, 4);
    assert_eq!(s.to_act as usize, bot);
    let mut live = Live::default();
    let t0 = std::time::Instant::now();
    let first = live.river(&request_for(&s, bot, human, 77)).unwrap();
    eprintln!("first river decision: {} ms native, {} nodes", t0.elapsed().as_millis(), first.decision_nodes);
    assert_eq!(first.solves, 1);
    assert!((first.probs.iter().sum::<f64>() - 1.0).abs() < 1e-4);
    assert_eq!(first.options[0].kind, ActionType::Check, "nothing to fold to");
    // Not eligible for the human's own decisions, or with three players.
    assert!(eligible(&view_of(&s, bot, bot), &replay(&view_of(&s, bot, bot)).unwrap()).is_none());

    s.apply(Action::new(ActionType::Check));
    let odd = s.pot / 3 + 1;
    s.apply(Action::to(ActionType::Bet, odd));
    assert_eq!(s.to_act as usize, bot);
    let r = request_for(&s, bot, human, 77);
    let warm = live.river(&r).unwrap();
    assert_eq!(warm.solves, 1, "the first solve was still there");
    let cold = Live::default().river(&r).unwrap();
    assert_eq!(cold.solves, 2, "the first solve recomputed for the frozen check");
    assert_eq!(warm.probs, cold.probs);
    assert_eq!(warm.options, cold.options);
    assert_eq!(warm.options[0].kind, ActionType::Fold);
    // Other ranges are another solve.
    let other = live.river(&request_for(&s, bot, human, 78)).unwrap();
    assert_eq!(other.solves, 2);
}

/// A whole turn through the decision API, run in parts: the bot (UTG)
/// checks, the human (MP) bets an off-menu size, the bot calls. The second
/// decision freezes the bot's check, and the river gets the ranges that the
/// two solves make of the turn: both as worked out here from the solver
/// itself.
#[test]
fn turn_decisions_freeze_earlier_play_and_give_the_river_its_ranges() {
    let (bot, human) = (3, 4);
    let start = at_street(Street::Turn, 11);
    let mut s = start.clone();
    assert_eq!(s.to_act as usize, bot);
    let request = |s: &State| request_without(s, bot, human, 77, 0.9);
    let solve = |live: &mut Live, r: &Request| {
        live.start(r)?;
        assert_eq!((live.run(5), live.run(25)), (5, 30));
        live.finish()
    };
    let mut live = Live::default();
    assert_eq!(live.run(1), 0, "nothing to run yet");
    assert!(live.finish().is_err());
    let first = solve(&mut live, &request(&s)).unwrap();
    assert_eq!((first.iterations, first.solves, first.exploitability_pct), (30, 1, None));
    assert_eq!(first.options[0].kind, ActionType::Check);

    s.apply(Action::new(ActionType::Check));
    let odd = s.pot / 2 - 1;
    s.apply(Action::to(ActionType::Bet, odd));
    let r = request(&s);
    let err = Live::default().start(&r).unwrap_err();
    assert!(err.contains("wasn't solved live"), "{err}");
    let second = solve(&mut live, &r).unwrap();
    let call = second.options.iter().position(|a| a.kind == ActionType::Call).unwrap();

    // The same from the solver itself.
    let mut root = [r.range_bot.clone(), r.range_human.clone()];
    root.iter_mut().for_each(|x| mask(x, &start.community));
    let mut one = turn_solver(&start, &[], &root, vec![], false);
    one.run(30);
    let forced: Vec<HistAction> = s.actions.iter().filter(|a| a.street == Street::Turn).map(|a| HistAction { seat: a.seat, kind: a.kind, to: a.to }).collect();
    let mut two = turn_solver(&start, &forced, &root, vec![(0, one.strategy(0))], false);
    two.run(30);
    let h = hand(r.view.hole);
    let probs = |sv: &TurnSolver, i: u32| -> Vec<f64> { (0..sv.g.nodes[i as usize].n as usize).map(|a| sv.strategy(i)[a * H + h] as f64).collect() };
    assert_eq!(first.probs, probs(&one, 0));
    let path = two.g.path.clone();
    assert_eq!(second.probs, probs(&two, path[2]));

    // The bot calls; the river comes.
    s.apply(Action::new(ActionType::Call));
    s.advance_street();
    assert_eq!((s.street, s.to_act as usize), (Street::River, bot));
    let v = view_of(&s, bot, human);
    let [b, m] = live.so_far(&v, 77).unwrap();
    let edge = two.g.path_edges[1] as usize;
    let (check, bet, called) = (two.strategy(path[0]), two.strategy(path[1]), two.strategy(path[2]));
    for h in 0..H {
        assert_eq!(b[h], root[0][h] * check[h] * called[call * H + h], "the bot's hand {h}");
        assert_eq!(m[h], root[1][h] * bet[edge * H + h], "the human's hand {h}");
    }
    assert!((b[h] as f64 - 0.7 * first.probs[0] * second.probs[call]).abs() < 1e-6);
    // Another hand, or a turn that wasn't all solved live, has none.
    assert!(live.so_far(&v, 78).is_none());
    let mut partly = Live::default();
    solve(&mut partly, &request(&start)).unwrap();
    assert!(partly.so_far(&v, 77).is_none());
    // And the river is solved from them.
    let river = live.river(&Request { view: v, seed: 77, iterations: 50, range_bot: b, range_human: m }).unwrap();
    assert!((river.probs.iter().sum::<f64>() - 1.0).abs() < 1e-4);
}

fn with_net() -> Live {
    Live::with_net(Net::read(include_bytes!("../nets/flop.bin")).unwrap())
}

/// A whole flop through the decision API, run in parts, with the bot first
/// to act (UTG against MP) and last (the button against BB): it acts, the
/// other bets or raises off the menu, it calls. The second decision keeps the
/// first, and the turn gets the ranges the solves make of the flop.
#[test]
fn flop_decisions_freeze_earlier_play_and_give_the_turn_its_ranges() {
    let utg = [Do::To(6), Do::Passive, Do::Fold, Do::Fold, Do::Fold, Do::Fold];
    let button = [Do::Fold, Do::Fold, Do::Fold, Do::To(6), Do::Fold, Do::Passive];
    for (script, bot, human) in [(utg, 3, 4), (button, 0, 2)] {
        let mut s = scripted(Street::Flop, 11, [200; SEATS], &script).unwrap();
        if bot == 0 {
            s.apply(Action::new(ActionType::Check));
        }
        assert_eq!(s.to_act as usize, bot);
        let request = |s: &State| request_without(s, bot, human, 77, 0.8);
        let solve = |live: &mut Live, r: &Request| {
            live.start(r)?;
            assert_eq!((live.run(12), live.run(228)), (12, 240));
            live.finish()
        };
        assert!(Live::default().start(&request(&s)).unwrap_err().contains("net"));
        let mut live = with_net();
        let first = solve(&mut live, &request(&s)).unwrap();
        assert_eq!((first.iterations, first.solves, first.exploitability_pct), (240, 1, None));
        assert_eq!(first.options[0].kind, ActionType::Check);
        // It bets its smallest size and is raised to an odd one.
        let size = first.options[1].amount.unwrap();
        s.apply(Action::to(ActionType::Bet, size));
        s.apply(Action::to(ActionType::Raise, 3 * size + 2));
        assert_eq!(s.to_act as usize, bot);
        let r = request(&s);
        assert!(with_net().start(&r).unwrap_err().contains("wasn't solved live"));
        let second = solve(&mut live, &r).unwrap();
        let call = second.options.iter().position(|a| a.kind == ActionType::Call).unwrap();
        s.apply(Action::new(ActionType::Call));
        s.advance_street();
        if s.to_act as usize == human {
            s.apply(Action::new(ActionType::Check));
        }
        let v = view_of(&s, bot, human);
        let [b, m] = live.so_far(&v, 77).unwrap();
        let want = 0.7 * first.probs[1] * second.probs[call];
        assert!((b[hand(r.view.hole)] as f64 - want).abs() < 1e-6, "{} {want}", b[hand(r.view.hole)]);
        let sum = |x: &[f32]| x.iter().sum::<f32>();
        assert!(sum(&m) > 0.0 && sum(&m) < sum(&r.range_human));
        assert!(live.so_far(&v, 78).is_none());
        assert!(with_net().so_far(&v, 77).is_none());
    }
}

/// Flops too deep for the net are left to the table.
#[test]
fn deep_flops_are_not_solved_live() {
    // The blinds alone: 4 chips in the pot.
    for (stack, live) in [(182, true), (183, false)] {
        let s = scripted(Street::Flop, 3, [stack; SEATS], &[Do::Fold, Do::Fold, Do::Fold, Do::Fold]).unwrap();
        let v = view_of(&s, 1, 2);
        assert_eq!(eligible(&v, &s).is_some(), live, "{stack} chips each");
    }
}

/// Live decisions are after the flop comes, with just the bot and the human
/// since the street began.
#[test]
fn only_decisions_against_the_human_are_live() {
    let seats = |s: &State, human| eligible(&view_of(s, 3, human), &replay(&view_of(s, 3, human)).unwrap());
    for street in [Street::Flop, Street::Turn, Street::River] {
        let s = if street == Street::Flop { scripted(street, 2, [400; SEATS], &[Do::To(6), Do::Passive, Do::Fold, Do::Fold, Do::Fold, Do::Fold]).unwrap() } else { at_street(street, 2) };
        assert_eq!(seats(&s, 4), Some([3, 4]));
        assert_eq!(seats(&s, 3), None, "the human's own decision");
        assert_eq!(seats(&s, 0), None, "the human folded");
    }
    let mut live = Live::default();
    let (turn, river) = (at_street(Street::Turn, 2), at_street(Street::River, 2));
    assert!(live.start(&request_for(&river, 3, 4, 1)).is_err());
    assert!(live.river(&request_for(&turn, 3, 4, 1)).is_err());
    // Three players saw the turn; one folds there.
    let mut s = scripted(Street::Turn, 1, [400; SEATS], &[Do::To(6), Do::Passive, Do::Fold, Do::Fold, Do::Fold, Do::Passive]).unwrap();
    s.apply(Action::new(ActionType::Check));
    s.apply(Action::to(ActionType::Bet, 10));
    s.apply(Action::new(ActionType::Call));
    s.apply(Action::new(ActionType::Fold));
    s.advance_street();
    assert_eq!(subgame::two_left(&s), Some([3, 4]));
    assert_eq!(seats(&s, 4), Some([3, 4]), "two are left from the river on");
    assert!(live.so_far(&view_of(&s, 3, 4), 1).is_none());
}

/// The C interface's JSON agrees with the Rust API.
#[test]
fn json_interface_round_trips() {
    for street in [Street::Turn, Street::River] {
        json_round_trip(&at_street(street, 12));
    }
}

fn json_round_trip(s: &State) {
    use crate::cards::id;
    let (bot, human) = (3, 4);
    let r = Request { iterations: 40, ..request_without(s, bot, human, 5, 0.9) };
    let v = &r.view;
    let kind = |k: ActionType| format!("{k:?}").to_lowercase();
    let json = serde_json::json!({
        "seed": r.seed.to_string(),
        "iterations": r.iterations,
        "bot": v.bot,
        "button": v.button,
        "stacks": v.stacks,
        "hole": v.hole.iter().map(|&c| id(c)).collect::<Vec<_>>(),
        "board": v.board.iter().map(|&c| id(c)).collect::<Vec<_>>(),
        "actions": v.actions.iter().map(|a| serde_json::json!({"seat": a.seat, "type": kind(a.kind), "to": a.to})).collect::<Vec<_>>(),
        "human": v.human,
    })
    .to_string();
    let mut ranges = r.range_bot.clone();
    ranges.extend_from_slice(&r.range_human);
    let out: serde_json::Value = serde_json::from_str(&crate::solve_json(&mut Default::default(), &json, &ranges)).unwrap();
    let mut live = Live::default();
    let want = if s.street == Street::River {
        live.river(&r).unwrap()
    } else {
        live.start(&r).unwrap();
        live.run(r.iterations);
        live.finish().unwrap()
    };
    assert!(out.get("error").is_none(), "{out}");
    assert_eq!(out.get("exploitabilityPct").is_some(), s.street == Street::River);
    let opts = out["options"].as_array().unwrap();
    assert_eq!(opts.len(), want.options.len());
    for ((o, a), p) in opts.iter().zip(&want.options).zip(&want.probs) {
        // serde_json's default float parser can be one ulp off.
        assert!((o["prob"].as_f64().unwrap() - p).abs() <= 1e-15);
        assert_eq!(o["type"], kind(a.kind));
        if a.kind != ActionType::AllIn {
            assert_eq!(o["amount"].as_i64().map(|x| x as i32), a.amount);
        }
    }
    assert_eq!(out["decisionNodes"].as_u64().unwrap() as usize, want.decision_nodes);
    // Errors come back as JSON too.
    let bad: serde_json::Value = serde_json::from_str(&crate::solve_json(&mut Default::default(), "{}", &ranges)).unwrap();
    assert!(bad["error"].as_str().unwrap().starts_with("bad request"));
}
