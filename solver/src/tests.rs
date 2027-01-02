use rand::rngs::SmallRng;
use rand::seq::SliceRandom;
use rand::{Rng, SeedableRng};

use crate::cards::{parse, rank, Card};
use crate::hand_eval::eval7;
use crate::index::{hand, holes, mask, H};
use crate::live::{eligible, Answer, Live, Request};
use crate::menu::LiveMenu;
use crate::replay::{replay, HistAction, View};
use crate::river_solver::RiverSolver;
use crate::rules::{Action, ActionType, Phase, State, Status, Street, SEATS};
use crate::solver::Solver;
use crate::subgame::{self, in_hand, Kind, Node, Pot, Subgame};
use crate::turn_solver::TurnSolver;
use crate::flop_net::Net;
use crate::flop_solver::FLOP_ITERATIONS;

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
    assert_eq!(in_hand(&s), [3, 4]);
    s
}

/// The blinds alone, without dead money: everyone else folds preflop.
fn blinds_only(street: Street, seed: u64) -> State {
    let s = scripted(street, seed, [400; SEATS], &[Do::Fold, Do::Fold, Do::Fold, Do::Fold]).unwrap();
    assert_eq!(in_hand(&s), [1, 2]);
    s
}

/// UTG raises to 6 and the `players` - 1 seats from MP on that can (BB first)
/// call; the others fold. Nothing but checks until the street.
fn multiway(street: Street, seed: u64, stacks: [i32; SEATS], players: usize) -> State {
    // MP, CO, BTN, SB, BB
    let calls = |place: usize| if place == 4 || place < players - 2 { Do::Passive } else { Do::Fold };
    let script: Vec<Do> = std::iter::once(Do::To(6)).chain((0..5).map(calls)).collect();
    let s = scripted(street, seed, stacks, &script).unwrap();
    assert_eq!(in_hand(&s).len(), players);
    s
}

/// A hand with all kinds of stacks, played at random up to the street; None if
/// it has no betting there. `folds`: how often a player gives up.
fn random_hand(street: Street, seed: u64, rng: &mut SmallRng, folds: f64) -> Option<State> {
    let stacks = std::array::from_fn(|_| if rng.gen_bool(0.3) { rng.gen_range(2..40) } else { rng.gen_range(40..800) });
    let script: Vec<Do> = (0..14)
        .map(|_| match rng.gen_bool(folds) {
            true => Do::Fold,
            false if rng.gen_bool(0.3) => Do::To(rng.gen_range(2..60)),
            false => Do::Passive,
        })
        .collect();
    scripted(street, seed, stacks, &script)
}

/// The first player's bet of `to`, as a real action before the decision.
fn bet(s: &State, to: i32) -> Vec<HistAction> {
    vec![HistAction { seat: s.to_act as usize, kind: ActionType::Bet, to }]
}

/// A bet of any size that is allowed.
fn random_bet(s: &State, rng: &mut SmallRng) -> Vec<HistAction> {
    let l = s.legal().unwrap();
    let mut t = s.clone();
    t.apply(Action::to(ActionType::Bet, rng.gen_range(l.min_raise_to..=l.max_raise_to)));
    let a = t.actions.last().unwrap();
    vec![HistAction { seat: a.seat, kind: a.kind, to: a.to }]
}

fn random_ranges(rng: &mut SmallRng) -> [Vec<f32>; 2] {
    ranges_without(rng, 0.4)
}

/// `hands` of these ranks for each of `players`, with random weights.
fn few_hands(rng: &mut SmallRng, players: usize, hands: usize, ranks: &[&str], board: &[Card]) -> Vec<Vec<f32>> {
    let mut of = hands_of(ranks);
    mask(&mut of, board);
    let of: Vec<usize> = (0..H).filter(|&h| of[h] > 0.0).collect();
    (0..players)
        .map(|_| {
            let mut w = vec![0f32; H];
            of.choose_multiple(rng, hands).for_each(|&h| w[h] = rng.gen_range(0.1..1.0));
            w
        })
        .collect()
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

/// Random weights for each player, this share of them 0.
fn ranges_without<const PLAYERS: usize>(rng: &mut SmallRng, share: f64) -> [Vec<f32>; PLAYERS] {
    std::array::from_fn(|_| (0..H).map(|_| if rng.gen_bool(share) { 0.0 } else { rng.gen::<f32>() }).collect())
}

/// A toy river with 10 chips in from each of two players and `dead` from
/// others. Player 0 has sets of kings (3 hands) or 6-5 air (16); it checks, and
/// that's that, or bets 20. Player 1 has aces, and folds or calls. Returns how
/// many of the air hands bet, and how often the aces call.
fn one_bet_game(dead: i32) -> (f32, f32) {
    let node = |kind, put_in: [i32; 2], pot: Option<(i32, u8)>, first, n| Node {
        kind,
        river: false,
        contrib: std::array::from_fn(|q| put_in.get(q).copied().unwrap_or(0)),
        pots: pot.map(|(chips, players)| Pot { chips: chips + dead, players }).into_iter().collect(),
        first,
        n,
    };
    let acts = [ActionType::Check, ActionType::Bet, ActionType::Fold, ActionType::Call];
    let g = Subgame {
        nodes: vec![
            node(Kind::Decision(0), [10, 10], None, 0, 2),
            node(Kind::Showdown, [10, 10], Some((20, 0b11)), 0, 0),
            node(Kind::Decision(1), [30, 10], None, 2, 2),
            node(Kind::Fold(0), [30, 10], Some((40, 0b01)), 0, 0),
            node(Kind::Showdown, [30, 30], Some((60, 0b11)), 0, 0),
        ],
        kids: vec![1, 2, 3, 4],
        acts: acts.map(Action::new).to_vec(),
        recs: acts.map(|kind| (kind, 0)).to_vec(),
        street: Street::River,
        path: vec![0],
        path_edges: vec![],
        path_inserted: vec![],
        pot: 20 + dead,
        dead,
        seats: vec![0, 1],
    };
    let board = ["Kh", "Qd", "7c", "4s", "2h"].map(card);
    let in_range = |ranks| {
        let mut w = hands_of(&[ranks]);
        mask(&mut w, &board);
        (0..H).filter(|&h| w[h] > 0.0).collect::<Vec<usize>>()
    };
    let (kings, air, aces) = (in_range("KK"), in_range("65"), in_range("AA"));
    assert_eq!((kings.len(), air.len(), aces.len()), (3, 16, 6));
    let mut sv = RiverSolver::new(g, &board, &[hands_of(&["KK", "65"]), hands_of(&["AA"])], vec![]);
    sv.run(4000);
    let (bet, call) = (sv.strategy(0), sv.strategy(2));
    for &h in &kings {
        assert!(bet[H + h] > 0.98, "sets bet {}", bet[H + h]);
    }
    let x = sv.exploitability().unwrap();
    assert!(x.abs() < 0.1, "exploitability {x} chips");
    (air.iter().map(|&h| bet[H + h]).sum(), aces.iter().map(|&h| call[H + h]).sum::<f32>() / 6.0)
}

/// A bet of the pot: the caller needs to win one time in three, so the bluffs
/// are half as many as the 3 sets; a bluff has to work half the time.
#[test]
fn polarized_river_reaches_the_known_equilibrium() {
    let (bluffs, calls) = one_bet_game(0);
    assert!((bluffs - 1.5).abs() < 0.15, "bluff combos {bluffs} (want 1.5)");
    assert!((calls - 0.5).abs() < 0.05, "call frequency {calls} (want 0.5)");
}

/// 20 more chips in the pot, a bet of half of it: the caller needs to win one
/// time in four (bluffs a third as many as the sets), and a bluff has to work
/// one time in three.
#[test]
fn dead_money_changes_the_equilibrium_as_it_should() {
    let (bluffs, calls) = one_bet_game(20);
    assert!((bluffs - 1.0).abs() < 0.12, "bluff combos {bluffs} (want 1)");
    assert!((calls - 2.0 / 3.0).abs() < 0.05, "call frequency {calls} (want 2/3)");
}

#[test]
fn subgames_see_the_dead_money() {
    let s = at_street(Street::River, 1);
    let g = subgame::build(&s, &[], &LiveMenu::river()).unwrap();
    assert_eq!(g.seats, [3, 4]);
    assert_eq!(g.dead, 7, "SB's blind and BB's preflop call");
    assert_eq!(g.pot, 39);
    assert_eq!(g.nodes[0].contrib, [16, 16, 0, 0, 0, 0]);
}

/// Rivers have up to six players, turns two.
#[test]
fn subgames_have_everyone_who_is_in() {
    for players in 2..=SEATS {
        let g = subgame::build(&multiway(Street::River, 1, [50; SEATS], players), &[], &LiveMenu::river()).unwrap();
        // UTG and BB, and who called in between.
        let callers = [4, 5, 0, 1];
        let mut seats: Vec<usize> = [2, 3].into_iter().chain(callers[..players - 2].iter().copied()).collect();
        seats.sort();
        assert_eq!(g.seats, seats);
        assert_eq!(g.pot, 6 * players as i32 + g.dead);
        // Everyone may check, bet half the pot or go all-in.
        assert_eq!(g.records(&g.nodes[0]).iter().filter(|r| r.0 == ActionType::Bet).count(), if players == 2 { 6 } else { 2 });
        let turn = subgame::build(&multiway(Street::Turn, 1, [50; SEATS], players), &[], &LiveMenu::turn());
        assert_eq!(turn.is_ok(), players == 2);
    }
}

/// What a player could still gain, in % of the pot.
fn gain(sv: &mut impl Solver) -> f64 {
    let pot = sv.tree().pot;
    sv.exploitability().unwrap() / pot as f64 * 100.0
}

/// A river solve gets close to equilibrium, and the same inputs give the same
/// strategies. `share` of the hands are in nobody's range.
fn check_river_converges(s: &State, share: f64) {
    let ranges: [Vec<f32>; SEATS] = ranges_without(&mut SmallRng::seed_from_u64(9), share);
    let players = in_hand(s).len();
    let solver = || RiverSolver::new(subgame::build(s, &[], &LiveMenu::river()).unwrap(), s.community[..].try_into().unwrap(), &ranges[..players], vec![]);
    let (mut a, mut b) = (solver(), solver());
    a.run(50);
    let early = gain(&mut a);
    a.run(350);
    let late = gain(&mut a);
    eprintln!("{players} players, {} decisions: {early:.2}% of the pot after 50 iterations, {late:.2}% after 400", a.g.decisions());
    assert!(late > -1e-3 && late < early / 4.0 && late < 1.0, "{early}% -> {late}%");
    b.run(400);
    b.finish();
    for node in (0..a.g.nodes.len() as u32).filter(|&i| matches!(a.g.nodes[i as usize].kind, Kind::Decision(_))) {
        assert_eq!(a.strategy(node), b.strategy(node), "same inputs, same strategy");
    }
}

#[test]
fn two_player_rivers_converge_and_are_deterministic() {
    // (The limped 4-chip pot with 200bb behind is the harshest.)
    for s in [blinds_only(Street::River, 0), at_street(Street::River, 1), at_street(Street::River, 2)] {
        check_river_converges(&s, 0.4);
    }
}

#[test]
fn three_player_rivers_converge_and_are_deterministic() {
    check_river_converges(&multiway(Street::River, 3, [200; SEATS], 3), 0.8);
    check_river_converges(&multiway(Street::River, 4, [200, 200, 90, 200, 45, 200], 3), 0.8);
}

#[test]
fn bigger_rivers_converge_and_are_deterministic() {
    check_river_converges(&multiway(Street::River, 5, [80; SEATS], 4), 0.95);
    check_river_converges(&multiway(Street::River, 6, [40, 60, 30, 25, 50, 40], 5), 0.97);
    check_river_converges(&multiway(Street::River, 7, [16, 12, 18, 15, 14, 13], 6), 0.97);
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
    let mut sv = RiverSolver::new(g, &board[..].try_into().unwrap(), &ranges, vec![]);
    sv.run(400);
    let folded = aces_full_folded(&sv.g, |i| sv.strategy(i));
    eprintln!("river: aces full fold {folded:?}");
    assert!(folded.len() >= 5 && folded.iter().all(|x| x.1 < 1e-3), "aces full fold: {folded:?}");
    let pct = gain(&mut sv);
    eprintln!("river: {pct:.3}% of the pot");
    assert!(pct < 0.1, "{pct}% of the pot");
}

/// The same with a third player, who has full houses too. Here no hand ever
/// has a reason to go all-in, and only the slips teach the others to call.
#[test]
fn bets_given_up_are_still_answered_well_by_three() {
    let (_, board, [weak, strong]) = full_houses(Street::River);
    let s = multiway(Street::River, 1, [180; SEATS], 3);
    let g = subgame::build(&s, &[], &LiveMenu::river()).unwrap();
    let mut sv = RiverSolver::new(g, &board[..].try_into().unwrap(), &[weak, strong.clone(), strong], vec![]);
    sv.run(200);
    let folded = aces_full_folded(&sv.g, |i| sv.strategy(i));
    eprintln!("three players: aces full fold {folded:?}");
    assert!(folded.len() == 2 && folded.iter().all(|x| x.1 < 1e-3), "aces full fold: {folded:?}");
    let pct = gain(&mut sv);
    eprintln!("three players: {pct:.3}% of the pot");
    assert!(pct < 0.3, "{pct}% of the pot");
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
    let pct = gain(&mut sv);
    eprintln!("turn: {pct:.3}% of the pot");
    assert!(pct < 0.1, "{pct}% of the pot");
}

/// The same when the first player has threes and the other one all kinds of
/// high cards. Here no hand ever has a reason to go all-in, and only the slips
/// teach the other player to call.
#[test]
fn turn_bets_that_no_hand_ever_makes_are_answered_well() {
    let (_, board, _) = full_houses(Street::Turn);
    let s = multiway(Street::Turn, 1, [200; SEATS], 2);
    let g = subgame::build(&s, &[], &LiveMenu::turn()).unwrap();
    let pairs = ["AA", "KK", "QQ", "JJ", "TT", "99", "88"];
    let others = ["AK", "AQ", "AJ", "AT", "A9", "A8", "KQ", "KJ", "KT", "K9", "QJ", "QT", "JT"];
    let ranges = [hands_of(&["33"]), hands_of(&[&pairs[..], &others].concat())];
    let mut sv = TurnSolver::new(g, &board[..].try_into().unwrap(), &ranges, vec![], true);
    sv.run(150);
    let folded = aces_full_folded(&sv.g, |i| sv.strategy(i));
    eprintln!("threes on the turn: aces full fold {folded:?}");
    assert!(folded.len() == 4 && folded.iter().all(|x| x.1 < 1e-3), "aces full fold: {folded:?}");
    let pct = gain(&mut sv);
    eprintln!("threes on the turn: {pct:.3}% of the pot");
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

/// With three or more players, all-in is offered for up to ten times the pot.
/// When someone does it for more, it's in the tree, and the bots answer it.
#[test]
fn multiway_rivers_leave_out_giant_all_ins() {
    let stack = 400;
    for players in 2..=4 {
        let s = multiway(Street::River, 1, [stack; SEATS], players);
        let g = subgame::build(&s, &[], &LiveMenu::river()).unwrap();
        let (mut offered, mut left_out) = (0, 0);
        for nd in &g.nodes {
            let Kind::Decision(q) = nd.kind else { continue };
            let most = *nd.contrib.iter().max().unwrap();
            if most == stack {
                continue; // someone is all-in: no one has more
            }
            let after_call = g.dead + nd.contrib.iter().sum::<i32>() + most - nd.contrib[q as usize];
            let all_in = g.children(nd).iter().any(|&c| g.nodes[c as usize].contrib[q as usize] == stack);
            assert_eq!(all_in, players == 2 || stack - most <= 10 * after_call, "{players} players, {nd:?}");
            *if all_in { &mut offered } else { &mut left_out } += 1;
        }
        assert!(offered > 0 && (left_out > 0) == (players > 2), "{players} players: {offered} offered, {left_out} left out");
    }

    let (human, mut s) = (2, multiway(Street::River, 1, [stack; SEATS], 3));
    assert_eq!(s.to_act as usize, human);
    s.apply(Action::new(ActionType::AllIn));
    let bot = s.to_act as usize;
    let a = solve(&mut Live::default(), &request_without(&s, bot, human, 1, 0.9)).unwrap();
    assert_eq!(a.options, [Action::new(ActionType::Fold), Action::new(ActionType::Call)]);
}


/// What a player gets of the pots at the end of a hand. `chips`: what every
/// seat has put in; `hands`: how strong those still in are.
fn winnings(chips: &[i32; SEATS], hands: &[Option<u32>; SEATS], seat: usize) -> f64 {
    let (mut won, mut below) = (0.0, 0);
    // In layers: those who put in this much play for it.
    while let Some(level) = chips.iter().copied().filter(|&c| c > below).min() {
        let layer: i32 = chips.iter().map(|&c| c.min(level) - c.min(below)).sum();
        let playing = || (0..SEATS).filter(|&i| chips[i] >= level).filter_map(|i| hands[i]);
        let best = playing().max();
        if chips[seat] >= level && hands[seat].is_some() && hands[seat] == best {
            won += layer as f64 / playing().filter(|&x| Some(x) == best).count() as f64;
        }
        below = level;
    }
    won
}

fn strength(hole: [Card; 2], board: &[Card]) -> u32 {
    eval7(&[hole[0], hole[1], board[0], board[1], board[2], board[3], board[4]])
}

/// `winnings` agrees with the rules engine's own payouts (odd chips aside): of
/// hands with all kinds of stacks, played at random.
#[test]
fn settlement_matches_the_rules_engine() {
    let mut rng = SmallRng::seed_from_u64(1);
    let mut settled = [0; SEATS + 1];
    for seed in 0..6000 {
        let folds = [0.05, 0.4][seed as usize % 2];
        let Some(mut s) = random_hand(Street::River, seed, &mut rng, folds) else { continue };
        while s.phase == Phase::Betting {
            let l = s.legal().unwrap();
            s.apply(match rng.gen_range(0..6) {
                0 if l.can_fold => Action::new(ActionType::Fold),
                1 if l.can_raise => Action::new(ActionType::AllIn),
                2 if l.can_raise => Action::to(if l.opening { ActionType::Bet } else { ActionType::Raise }, l.min_raise_to),
                _ => Action::new(if l.can_check { ActionType::Check } else { ActionType::Call }),
            });
        }
        let live = in_hand(&s);
        let chips = std::array::from_fn(|i| s.players[i].commit);
        let hands = std::array::from_fn(|i| live.contains(&i).then(|| strength([s.players[i].hole[0], s.players[i].hole[1]], &s.community)));
        let pots = s.build_pots().len();
        let mut paid = s.clone();
        paid.advance_street();
        for i in 0..SEATS {
            let (real, want) = ((paid.players[i].stack - s.players[i].stack) as f64, winnings(&chips, &hands, i));
            assert!((real - want).abs() < pots as f64, "hand {seed} seat {i}: rules {real}, layers {want}");
        }
        settled[live.len()] += 1;
    }
    eprintln!("hands settled by the players left: {settled:?}");
    assert!(settled[1..].iter().all(|&n| n >= 20), "{settled:?}");
}

/// Hands (`holes` order) and their weights.
type Range = Vec<(usize, f64)>;

fn range(w: &[f32]) -> Range {
    w.iter().enumerate().filter(|x| *x.1 > 0.0).map(|(h, &x)| (h, x as f64)).collect()
}

fn disjoint(x: [Card; 2], y: [Card; 2]) -> bool {
    !x.iter().any(|c| y.contains(c))
}

/// A walk of a solve's tree that shares nothing with the solvers: every action
/// goes through the rules port, every river card is dealt from the deck, and
/// every combination of hands is settled by `winnings` and `eval7`.
struct Plain<'a> {
    g: &'a Subgame,
    /// Each decision's strategy (options × 1,326), or nothing: all options
    /// equally often.
    strategies: &'a [Vec<f32>],
    /// The player whose hand is valued, and the hand.
    p: usize,
    hole: [Card; 2],
    /// It best-responds to the others, or plays its strategy too.
    best: bool,
    /// The chips it has put in that don't count against it any more.
    sunk: i32,
    /// Each hand's strength by the river card (`strengths`).
    strengths: &'a [Vec<u32>],
}

impl Plain<'_> {
    /// What the hand wins from `node` (state `s`) on, times the weight of the
    /// others' hands that it meets (`others`: everyone's range, as it gets
    /// here).
    fn value(&self, s: &State, node: u32, others: &[Range]) -> f64 {
        let g = self.g;
        let nd = &g.nodes[node as usize];
        match nd.kind {
            Kind::Decision(q) => {
                let q = q as usize;
                assert_eq!((s.phase, s.to_act), (Phase::Betting, g.seats[q] as i32), "the tree's seat to act");
                let played = |a: usize, h: usize| self.strategies.get(node as usize).map_or(1.0 / nd.n as f64, |st| st[a * H + h] as f64);
                let options = g.actions(nd).iter().zip(g.children(nd)).enumerate().map(|(a, (&action, &kid))| {
                    let mut t = s.clone();
                    t.apply(action);
                    if q == self.p {
                        return (played(a, hand(self.hole)), self.value(&t, kid, others));
                    }
                    let mut others = others.to_vec();
                    others[q].iter_mut().for_each(|(h, w)| *w *= played(a, *h));
                    (1.0, self.value(&t, kid, &others))
                });
                if q == self.p && self.best {
                    options.map(|x| x.1).fold(f64::MIN, f64::max)
                } else {
                    options.map(|(x, v)| x * v).sum()
                }
            }
            Kind::Chance => {
                assert_eq!(s.phase, Phase::StreetComplete);
                let cards = (0..52u8).filter(|c| !s.community.contains(c) && !self.hole.contains(c));
                let total: f64 = cards
                    .map(|c| {
                        let others: Vec<Range> = others.iter().map(|r| r.iter().copied().filter(|x| !holes()[x.0].contains(&c)).collect()).collect();
                        let mut t = s.clone();
                        t.deck.retain(|&x| x != c);
                        t.deck.push(c);
                        t.advance_street();
                        assert_eq!(t.community.last(), Some(&c));
                        self.value(&t, g.children(nd)[0], &others)
                    })
                    .sum();
                // Each pair of hands meets the 44 cards outside both and the board.
                total / 44.0
            }
            Kind::Fold(_) | Kind::Showdown => {
                let live = in_hand(s);
                match nd.kind {
                    Kind::Fold(w) => assert_eq!(live, [g.seats[w as usize]]),
                    _ => assert_eq!(s.community.len(), 5),
                }
                let chips = std::array::from_fn(|i| s.players[i].commit);
                let others: Vec<(usize, &Range)> = (0..g.seats.len()).filter(|&q| q != self.p).map(|q| (g.seats[q], &others[q])).collect();
                // What it wins when the others' hands are worse than its own
                // (0), as good (1) or better (2): a digit each.
                let worth: Vec<f64> = (0..3usize.pow(others.len() as u32))
                    .map(|mut results| {
                        let mut hands = [None; SEATS];
                        hands[g.seats[self.p]] = live.contains(&g.seats[self.p]).then_some(1);
                        for &(seat, _) in others.iter().rev() {
                            hands[seat] = live.contains(&seat).then_some(results as u32 % 3);
                            results /= 3;
                        }
                        winnings(&chips, &hands, g.seats[self.p]) - (chips[g.seats[self.p]] - self.sunk) as f64
                    })
                    .collect();
                let strengths = s.community.get(4).map(|&c| &self.strengths[c as usize][..]);
                let mine = strengths.map_or(0, |x| x[hand(self.hole)]);
                let met: Vec<Vec<(usize, f64)>> = others
                    .iter()
                    .map(|(_, r)| {
                        let result = |h: usize| strengths.map_or(0, |x| x[h].cmp(&mine) as i8 + 1) as usize;
                        r.iter().filter(|x| disjoint(holes()[x.0], self.hole)).map(|&(h, w)| (result(h), w)).collect()
                    })
                    .collect();
                every_deal(&met, &worth, 0)
            }
        }
    }
}

/// The sum over every combination of the players' hands (each given as its
/// result and its weight) of their weights' product × what it's `worth`.
fn every_deal(met: &[Vec<(usize, f64)>], worth: &[f64], results: usize) -> f64 {
    let Some((first, rest)) = met.split_first() else { return worth[results] };
    first.iter().map(|&(x, w)| w * every_deal(rest, worth, results * 3 + x)).sum()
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
            let board = [turn[0], turn[1], turn[2], turn[3], c];
            holes().iter().map(|&x| if disjoint(x, [c, c]) && !x.iter().any(|y| turn.contains(y)) { strength(x, &board) } else { 0 }).collect()
        })
        .collect()
}

/// What `hands` of player `p` win with their best response to the others (or
/// with their own strategy): `Plain`'s values. `sunk`: the chips put in
/// before the street don't count.
fn plain_values(s: &State, g: &Subgame, strategies: &[Vec<f32>], ranges: &[Vec<f32>], p: usize, hands: &[usize], best: bool, sunk: bool) -> Vec<f64> {
    let strengths = strengths(s);
    let others: Vec<Range> = ranges.iter().map(|r| range(r)).collect();
    let sunk = if sunk { s.players[g.seats[p]].commit } else { 0 };
    std::thread::scope(|t| {
        let (strengths, others) = (&strengths, &others);
        let walks: Vec<_> = hands.iter().map(|&h| t.spawn(move || Plain { g, strategies, p, hole: holes()[h], best, sunk, strengths }.value(s, 0, others))).collect();
        walks.into_iter().map(|w| w.join().unwrap()).collect()
    })
}

/// The solver's game is the real game: a player's best responses as the
/// solver has them (`best`) against `Plain`'s. Covers the tree, what folds and
/// showdowns pay, all-ins, side pots, ties, and card removal between the
/// hands, the river and the board.
fn check_best_responses(name: &str, s: &State, g: &Subgame, strategies: &[Vec<f32>], ranges: &[Vec<f32>], step: usize, mut best: impl FnMut(usize) -> Vec<f32>) {
    for p in 0..ranges.len() {
        let hands: Vec<usize> = (0..H).filter(|&h| ranges[p][h] > 0.0).step_by(step).collect();
        let want = plain_values(s, g, strategies, ranges, p, &hands, true, s.street == Street::River);
        let got = best(p);
        let scale = want.iter().fold(1.0f64, |m, x| m.max(x.abs()));
        for (&h, &x) in hands.iter().zip(&want) {
            let y = got[h] as f64;
            assert!((x - y).abs() <= 1e-4 * scale, "{name} (dead {}) player {p} hand {h}: solver {y}, rules engine {x}", g.dead);
        }
    }
}

/// `ranges` without the board's cards, each weighing 1 in all, as the river
/// solver has them.
fn weighing_one(ranges: &[Vec<f32>], board: &[Card]) -> Vec<Vec<f32>> {
    ranges
        .iter()
        .map(|r| {
            let mut r = r.clone();
            mask(&mut r, board);
            let total: f32 = r.iter().sum();
            r.iter().map(|x| x / total).collect()
        })
        .collect()
}

#[test]
fn river_best_responses_match_the_rules_engine() {
    let spots = [at_street(Street::River, 3), blinds_only(Street::River, 5), at_street(Street::River, 9)];
    for (i, s) in spots.iter().enumerate() {
        let g = || subgame::build(s, &[], &LiveMenu::river()).unwrap();
        let ranges = weighing_one(&random_ranges(&mut SmallRng::seed_from_u64(i as u64 + 40)), &s.community);
        let mut sv = RiverSolver::new(g(), s.community[..].try_into().unwrap(), &ranges, vec![]);
        check_best_responses(&format!("river {i}"), s, &g(), &[], &ranges, 29, |p| sv.best_response_values(p));
    }
}

/// With up to six players, side pots and someone all-in since before the
/// river; against strategies that were trained a little; and what the players
/// could still gain adds up.
#[test]
fn multiway_rivers_match_the_rules_engine() {
    let even = |players, stack| multiway(Street::River, players as u64, [stack; SEATS], players);
    let uneven = |seed, stacks, players| multiway(Street::River, seed, stacks, players);
    // UTG raises to 6 and bets the rest of a short stack on the flop; BB, MP
    // and CO call.
    let script = [Do::To(6), Do::Passive, Do::Passive, Do::Fold, Do::Fold, Do::Passive, Do::Passive, Do::To(9), Do::Passive, Do::Passive, Do::Passive];
    let all_in = scripted(Street::River, 21, [200, 200, 60, 15, 90, 40], &script).unwrap();
    assert_eq!((in_hand(&all_in).len(), all_in.players[3].status), (4, Status::AllIn));
    let spots = [
        (even(3, 200), 0),
        (even(3, 200), 11),
        (uneven(11, [200, 200, 90, 17, 45, 200], 3), 0),
        (uneven(12, [200, 200, 30, 90, 14, 200], 3), 5),
        (even(4, 60), 0),
        (uneven(13, [200, 200, 35, 60, 13, 24], 4), 0),
        (all_in, 0),
        (uneven(14, [30, 200, 14, 21, 17, 10], 5), 0),
        (uneven(15, [12, 9, 16, 11, 14, 13], 6), 0),
    ];
    let mut rng = SmallRng::seed_from_u64(31);
    for (i, (s, off_menu)) in spots.iter().enumerate() {
        let forced = if *off_menu > 0 { bet(s, *off_menu) } else { vec![] };
        let g = || subgame::build(s, &forced, &LiveMenu::river()).unwrap();
        let players = in_hand(s).len();
        // Few hands, many of them equally strong or with a card in common.
        let hands = [12, 12, 12, 9, 6, 5][players - 1];
        let ranges = weighing_one(&few_hands(&mut rng, players, hands, &["AK", "KQ", "QQ", "88", "54"], &s.community), &s.community);
        let mut sv = RiverSolver::new(g(), s.community[..].try_into().unwrap(), &ranges, vec![]);
        sv.run(10);
        let g = g();
        let strategies: Vec<Vec<f32>> = (0..g.nodes.len() as u32).map(|i| if matches!(g.nodes[i as usize].kind, Kind::Decision(_)) { sv.strategy(i) } else { vec![] }).collect();
        eprintln!("river {i}: {players} players, {} decisions, {} nodes", g.decisions(), g.nodes.len());
        check_best_responses(&format!("river {i} of {players}"), s, &g, &strategies, &ranges, 1, |p| sv.best_response_values(p));
        // On average over the players and the deals.
        let gains = (0..players).map(|p| {
            let of = range(&ranges[p]);
            let hands: Vec<usize> = of.iter().map(|x| x.0).collect();
            let values = |best| plain_values(s, &g, &strategies, &ranges, p, &hands, best, true);
            let met = |h: usize| (0..players).filter(|&q| q != p).map(|q| range(&ranges[q]).iter().filter(|x| disjoint(holes()[x.0], holes()[h])).map(|x| x.1).sum::<f64>()).product::<f64>();
            let gained: f64 = values(true).iter().zip(values(false)).zip(&of).map(|((b, m), x)| (b - m) * x.1).sum();
            gained / of.iter().map(|x| x.1 * met(x.0)).sum::<f64>()
        });
        let (want, got) = (gains.sum::<f64>() / players as f64, sv.exploitability().unwrap());
        assert!(want > 0.0 && (got - want).abs() < 1e-4 * g.pot as f64, "river {i}: a gain of {got}, by the rules engine {want}");
    }
}

/// Turn trees too, with equal and uneven stacks (either player can put in
/// more than the other has), and after an off-menu bet.
#[test]
fn turn_best_responses_match_the_rules_engine() {
    let short = with_stacks(Street::Turn, 7, [400, 400, 400, 60, 130, 400]);
    let shorter = with_stacks(Street::Turn, 9, [400, 400, 400, 130, 45, 400]);
    let spots = [(at_street(Street::Turn, 3), vec![]), (blinds_only(Street::Turn, 5), vec![]), (short, vec![]), (shorter.clone(), vec![]), (shorter.clone(), bet(&shorter, 11))];
    for (i, (s, forced)) in spots.iter().enumerate() {
        let build = || subgame::build(s, forced, &LiveMenu::turn()).unwrap();
        let mut ranges = ranges_without(&mut SmallRng::seed_from_u64(i as u64 + 40), 0.6);
        ranges.iter_mut().for_each(|r| mask(r, &s.community));
        let mut sv = TurnSolver::new(build(), &s.community[..].try_into().unwrap(), &ranges, vec![], true);
        check_best_responses(&format!("turn {i}"), s, &build(), &[], &ranges, 29, |p| sv.best_response_values(p));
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
            gain(&mut sv)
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
    let pct = gain(&mut sv);
    assert!(pct.abs() < 1.5, "{pct}% of the pot");
}

/// The same on the river, with two and with four players.
#[test]
fn frozen_river_decisions_stay_as_they_were_played() {
    for (s, players) in [(at_street(Street::River, 8), 2), (multiway(Street::River, 8, [100; SEATS], 4), 4)] {
        let ranges: [Vec<f32>; SEATS] = ranges_without(&mut SmallRng::seed_from_u64(5), 0.9);
        let g = || subgame::build(&s, &[], &LiveMenu::river()).unwrap();
        // The first player always bets half the pot.
        let n = g().nodes[0].n as usize;
        let half = g().records(&g().nodes[0]).iter().position(|r| r.1 == (s.pot as f64 / 2.0).round() as i32).unwrap();
        let mut fixed = vec![0f32; n * H];
        fixed[half * H..][..H].fill(1.0);
        let mut sv = RiverSolver::new(g(), s.community[..].try_into().unwrap(), &ranges[..players], vec![(0, fixed.clone())]);
        sv.run(400);
        let kept = sv.strategy(0);
        for h in (0..H).filter(|&h| ranges[0][h] > 0.0 && disjoint(holes()[h], [s.community[0], s.community[1]]) && !holes()[h].iter().any(|c| s.community.contains(c))) {
            assert!((0..n).all(|a| kept[a * H + h] == fixed[a * H + h]), "hand {h}");
        }
        let pct = gain(&mut sv);
        assert!((0.0..1.0).contains(&pct), "{players} players: {pct}% of the pot");
    }
}

/// Trees of all kinds of stacks and betting: every one can be solved, and
/// its strategies are strategies.
fn check_random_solve(seed: u64, sv: &mut impl Solver) {
    sv.run(3);
    let x = sv.exploitability().unwrap();
    assert!(x.is_finite() && x > -1e-3, "hand {seed}: exploitability {x}");
    let n = sv.tree().nodes[0].n as usize;
    let st = sv.strategy(0);
    for h in 0..H {
        let total: f32 = (0..n).map(|a| st[a * H + h]).sum();
        assert!((total - 1.0).abs() < 1e-4, "hand {seed}: strategy adds up to {total}");
    }
}

#[test]
fn turn_solves_of_random_hands_hold_up() {
    let mut rng = SmallRng::seed_from_u64(21);
    let mut solved = 0;
    for seed in 0..4000 {
        let Some(s) = random_hand(Street::Turn, seed, &mut rng, 0.4).filter(|s| in_hand(s).len() == 2) else { continue };
        // Half of them after a bet of any size.
        let forced = if s.legal().unwrap().can_raise && rng.gen_bool(0.5) { random_bet(&s, &mut rng) } else { vec![] };
        check_random_solve(seed, &mut turn_solver(&s, &forced, &ranges_without(&mut rng, 0.97), vec![], true));
        solved += 1;
    }
    eprintln!("{solved} random turns solved");
    assert!(solved > 100);
}

#[test]
fn river_solves_of_random_hands_hold_up() {
    let mut rng = SmallRng::seed_from_u64(22);
    let mut solved = [0; SEATS + 1];
    for seed in 0..1500 {
        let folds = [0.05, 0.4][seed as usize % 2];
        let Some(s) = random_hand(Street::River, seed, &mut rng, folds) else { continue };
        let players = in_hand(&s).len();
        let forced = if s.legal().unwrap().can_raise && rng.gen_bool(0.5) { random_bet(&s, &mut rng) } else { vec![] };
        let g = subgame::build(&s, &forced, &LiveMenu::river()).unwrap();
        let ranges: [Vec<f32>; SEATS] = ranges_without(&mut rng, 0.98);
        check_random_solve(seed, &mut RiverSolver::new(g, s.community[..].try_into().unwrap(), &ranges[..players], vec![]));
        solved[players] += 1;
    }
    eprintln!("random rivers solved, by players: {solved:?}");
    assert!(solved[2..].iter().all(|&n| n >= 10), "{solved:?}");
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

/// A request whose ranges have this share of the hands at no weight, but
/// everyone's own. They don't depend on the bot.
fn request_without(s: &State, bot: usize, human: usize, seed: u64, share: f64) -> Request {
    let view = view_of(s, bot, human);
    let seats = eligible(&view, &replay(&view).unwrap()).unwrap();
    let ranges: [Vec<f32>; SEATS] = ranges_without(&mut SmallRng::seed_from_u64(seed), share);
    let mut ranges = ranges[..seats.len()].to_vec();
    for (range, &seat) in ranges.iter_mut().zip(&seats) {
        range[hand([s.players[seat].hole[0], s.players[seat].hole[1]])] = 0.7;
    }
    Request { view, seed, iterations: 200, ranges }
}

fn solve(live: &mut Live, r: &Request) -> Result<Answer, String> {
    live.start(r)?;
    assert_eq!(live.run(r.iterations), 0);
    live.finish()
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
    let first = solve(&mut live, &request_for(&s, bot, human, 77)).unwrap();
    assert_eq!((first.solves, first.iterations), (1, 200));
    assert!((first.probs.iter().sum::<f64>() - 1.0).abs() < 1e-4);
    assert_eq!(first.options[0].kind, ActionType::Check, "nothing to fold to");

    s.apply(Action::new(ActionType::Check));
    let odd = s.pot / 3 + 1;
    s.apply(Action::to(ActionType::Bet, odd));
    assert_eq!(s.to_act as usize, bot);
    let r = request_for(&s, bot, human, 77);
    let warm = solve(&mut live, &r).unwrap();
    assert_eq!(warm.solves, 1, "the first solve was still there");
    let cold = solve(&mut Live::default(), &r).unwrap();
    assert_eq!(cold.solves, 2, "the first solve recomputed for the frozen check");
    assert_eq!(warm.probs, cold.probs);
    assert_eq!(warm.options, cold.options);
    assert_eq!(warm.options[0].kind, ActionType::Fold);
    // Other ranges are another solve.
    let other = solve(&mut live, &request_for(&s, bot, human, 78)).unwrap();
    assert_eq!(other.solves, 2);
}

/// Three on the river: BB and UTG are bots, MP is the human. One solve serves
/// both bots, until the human bets a size it doesn't have.
#[test]
fn bots_in_the_same_pot_share_their_solves() {
    let (bb, utg, human) = (2, 3, 4);
    let start = multiway(Street::River, 3, [200; SEATS], 3);
    assert_eq!((in_hand(&start), start.to_act as usize), (vec![bb, utg, human], bb));
    let request = |s: &State| request_without(s, s.to_act as usize, human, 5, 0.9);
    let played = |sv: &RiverSolver, node: u32, seat: usize| -> Vec<f64> {
        let h = hand([start.players[seat].hole[0], start.players[seat].hole[1]]);
        (0..sv.g.nodes[node as usize].n as usize).map(|a| sv.strategy(node)[a * H + h] as f64).collect()
    };
    let line = |s: &State| -> Vec<HistAction> { s.actions.iter().filter(|a| a.street == Street::River).map(|a| HistAction { seat: a.seat, kind: a.kind, to: a.to }).collect() };
    let solver = |s: &State, frozen| {
        let mut sv = RiverSolver::new(subgame::build(&start, &line(s), &LiveMenu::river()).unwrap(), s.community[..].try_into().unwrap(), &request(&start).ranges, frozen);
        sv.run(200);
        sv
    };
    let one = solver(&start, vec![]);

    let mut live = Live::default();
    let mut s = start.clone();
    let first = solve(&mut live, &request(&s)).unwrap();
    assert_eq!((first.solves, &first.probs), (1, &played(&one, 0, bb)));
    s.apply(Action::new(ActionType::Check));
    let second = solve(&mut live, &request(&s)).unwrap();
    assert_eq!((second.solves, second.iterations), (0, 200), "UTG plays by BB's solve");
    let at = |s: &State| one.g.follow(&line(s)).unwrap();
    assert_eq!(second.probs, played(&one, at(&s), utg));
    s.apply(Action::new(ActionType::Check));

    // The human bets half the pot, a size that is in the tree.
    let mut on_menu = s.clone();
    on_menu.apply(Action::to(ActionType::Bet, (s.pot as f64 / 2.0).round() as i32));
    let third = solve(&mut live, &request(&on_menu)).unwrap();
    assert_eq!((third.solves, &third.probs), (0, &played(&one, at(&on_menu), bb)));

    // Another size takes another solve, with both checks as they were played.
    s.apply(Action::to(ActionType::Bet, s.pot / 2 + 4));
    assert!(one.g.follow(&line(&s)).is_none());
    let two = solver(&s, vec![(0, one.strategy(0)), (one.g.children(&one.g.nodes[0])[0], one.strategy(one.g.children(&one.g.nodes[0])[0]))]);
    let third = solve(&mut live, &request(&s)).unwrap();
    assert_eq!((third.solves, &third.probs), (1, &played(&two, two.g.current(), bb)));
    s.apply(Action::new(ActionType::Fold));
    let fourth = solve(&mut live, &request(&s)).unwrap();
    assert_eq!((fourth.solves, &fourth.probs), (0, &played(&two, two.g.follow(&line(&s)).unwrap(), utg)));
    // Starting afresh, both are made again.
    let cold = solve(&mut Live::default(), &request(&s)).unwrap();
    assert_eq!((cold.solves, cold.probs), (2, fourth.probs));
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
    let request = |s: &State| Request { iterations: 30, ..request_without(s, bot, human, 77, 0.9) };
    let solve = |live: &mut Live, r: &Request| {
        live.start(r)?;
        assert_eq!((live.run(5), live.run(20), live.run(100)), (25, 5, 0));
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
    let mut root = [r.ranges[0].clone(), r.ranges[1].clone()];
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
    let after = live.so_far(&v, 77).unwrap();
    let (b, m) = (&after[0], &after[1]);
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
    let river = solve(&mut live, &Request { view: v, seed: 77, iterations: 30, ranges: after }).unwrap();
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
        let request = |s: &State| Request { iterations: FLOP_ITERATIONS, ..request_without(s, bot, human, 77, 0.8) };
        let solve = |live: &mut Live, r: &Request| {
            live.start(r)?;
            assert_eq!((live.run(12), live.run(300)), (FLOP_ITERATIONS - 12, 0));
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
        let after = live.so_far(&v, 77).unwrap();
        let (b, m) = if bot < human { (&after[0], &after[1]) } else { (&after[1], &after[0]) };
        let want = 0.7 * first.probs[1] * second.probs[call];
        assert!((b[hand(r.view.hole)] as f64 - want).abs() < 1e-6, "{} {want}", b[hand(r.view.hole)]);
        let sum = |x: &[f32]| x.iter().sum::<f32>();
        assert!(sum(m) > 0.0 && sum(m) < sum(&r.ranges[usize::from(bot < human)]));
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

/// Live decisions are on the river, or before it with just the bot and the
/// human since the street began.
#[test]
fn only_decisions_against_the_human_are_live() {
    let seats = |s: &State, human| eligible(&view_of(s, 3, human), &replay(&view_of(s, 3, human)).unwrap());
    for street in [Street::Flop, Street::Turn, Street::River] {
        let s = if street == Street::Flop { scripted(street, 2, [400; SEATS], &[Do::To(6), Do::Passive, Do::Fold, Do::Fold, Do::Fold, Do::Fold]).unwrap() } else { at_street(street, 2) };
        assert_eq!(seats(&s, 4), Some(vec![3, 4]));
        assert_eq!(seats(&s, 3), None, "the human's own decision");
        assert_eq!(seats(&s, 0), None, "the human folded");
    }
    // More players, UTG to act after BB's check.
    for players in 3..=SEATS {
        for street in [Street::Flop, Street::Turn, Street::River] {
            let mut s = multiway(street, 1, [100; SEATS], players);
            while s.to_act != 3 {
                s.apply(Action::new(ActionType::Check));
            }
            assert_eq!(seats(&s, 4), (street == Street::River).then(|| in_hand(&s)), "{players} on the {street:?}");
        }
    }
    // One range each, and the bot's turn.
    let s = at_street(Street::River, 2);
    let r = request_for(&s, 3, 4, 1);
    let err = |r: Request| Live::default().start(&r).unwrap_err();
    assert!(err(Request { ranges: r.ranges[..1].to_vec(), ..r }).contains("expected 2 ranges"));
    assert!(Live::default().start(&Request { view: view_of(&s, 4, 3), ..request_for(&s, 3, 4, 1) }).is_err());

    // Three players saw the turn; one folds there.
    let mut s = multiway(Street::Turn, 1, [400; SEATS], 3);
    s.apply(Action::new(ActionType::Check));
    s.apply(Action::to(ActionType::Bet, 10));
    s.apply(Action::new(ActionType::Call));
    s.apply(Action::new(ActionType::Fold));
    s.advance_street();
    assert_eq!(in_hand(&s), [3, 4]);
    assert_eq!(seats(&s, 4), Some(vec![3, 4]), "two are left from the river on");
    assert!(Live::default().so_far(&view_of(&s, 3, 4), 1).is_none());

    // One of three folds on the river: they're still all in the solve.
    let mut s = multiway(Street::River, 1, [400; SEATS], 3);
    s.apply(Action::new(ActionType::Check));
    s.apply(Action::new(ActionType::Check));
    s.apply(Action::to(ActionType::Bet, 10));
    s.apply(Action::new(ActionType::Fold));
    assert_eq!((s.to_act, in_hand(&s)), (3, vec![3, 4]));
    assert_eq!(seats(&s, 4), Some(vec![2, 3, 4]));
}

/// The C interface's JSON agrees with the Rust API.
#[test]
fn json_interface_round_trips() {
    for s in [at_street(Street::Turn, 12), at_street(Street::River, 12), multiway(Street::River, 12, [100; SEATS], 4)] {
        json_round_trip(&s);
    }
}

fn json_round_trip(s: &State) {
    use crate::cards::id;
    let (bot, human) = (s.to_act as usize, 4);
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
    let ranges = r.ranges.concat();
    let out: serde_json::Value = serde_json::from_str(&crate::solve_json(&mut Default::default(), &json, &ranges)).unwrap();
    let want = solve(&mut Live::default(), &r).unwrap();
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
