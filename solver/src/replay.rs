//! Replaying a hand from what the bot knows (copied from the 6-max engine's
//! cfr/sixmax_cfr/src/engine.rs: `View`, `HistAction`, `deck_for`, `start`,
//! `state_at_street`, `step`, `replay`).

use crate::cards::Card;
use crate::rules::{Action, ActionType, HandAction, Phase, State, Street, SEATS};

/// One betting action of the hand so far.
#[derive(Clone, Copy, Debug)]
pub struct HistAction {
    pub seat: usize,
    /// fold / check / call / bet / raise (an all-in is the call, bet or
    /// raise it amounts to).
    pub kind: ActionType,
    /// The actor's street bet after the action (the raise-to for bet/raise).
    pub to: i32,
}

/// What the bot knows when it must act.
#[derive(Clone, Debug)]
pub struct View {
    pub bot: usize,
    pub button: usize,
    /// Every seat's stack at the start of the hand, before the blinds
    /// (0 = sitting out).
    pub stacks: [i32; SEATS],
    pub hole: [Card; 2],
    pub board: Vec<Card>,
    pub actions: Vec<HistAction>,
    /// The human's seat (live solving is only against the human).
    pub human: Option<usize>,
}

/// A full deck ordered so `start_hand` deals the bot its cards and the
/// streets deal the known board (the others' cards and the rest are filler).
fn deck_for(v: &View) -> Result<Vec<Card>, String> {
    let mut used = [false; 52];
    for &c in v.hole.iter().chain(&v.board) {
        if c >= 52 || used[c as usize] {
            return Err(format!("bad or repeated card {c}"));
        }
        used[c as usize] = true;
    }
    let mut spare = (0..52u8).filter(|&c| !used[c as usize]);
    let mut order: Vec<Card> = Vec::with_capacity(52);
    for seat in 0..SEATS {
        if v.stacks[seat] <= 0 {
            continue;
        }
        if seat == v.bot {
            order.extend_from_slice(&v.hole);
        } else {
            order.push(spare.next().unwrap());
            order.push(spare.next().unwrap());
        }
    }
    order.extend_from_slice(&v.board);
    order.extend(spare);
    order.reverse(); // the rules pop cards off the end
    Ok(order)
}

/// A fresh hand dealt per the view: the button where the app had it.
fn start(v: &View) -> Result<State, String> {
    if v.bot >= SEATS || v.button >= SEATS {
        return Err("bad seat".into());
    }
    if v.stacks.iter().any(|&s| s < 0) || v.stacks[v.bot] <= 0 || v.stacks[v.button] <= 0 {
        return Err(format!("bad stacks {:?}", v.stacks));
    }
    let mut s = State::new_table(v.stacks, None);
    s.button = ((v.button + SEATS - 1) % SEATS) as i32; // start_hand moves it on one live seat
    s.start_hand(deck_for(v)?);
    if s.phase != Phase::Betting || s.button as usize != v.button {
        return Err("couldn't deal the hand as the app did".into());
    }
    Ok(s)
}

/// The state at the start of `street` (betting open), whose history is the
/// hand's first `n` actions.
pub fn state_at_street(v: &View, n: usize, street: Street) -> Result<State, String> {
    let mut s = start(v)?;
    for (i, a) in v.actions[..n].iter().enumerate() {
        step(&mut s, a, i)?;
    }
    while s.phase == Phase::StreetComplete && s.street < street {
        s.advance_street();
    }
    if s.street != street || s.phase != Phase::Betting {
        return Err(format!("no betting at the start of the {street:?}"));
    }
    Ok(s)
}

/// Apply real action `a` (the `i`-th of the hand), checking it replays as recorded.
fn step(s: &mut State, a: &HistAction, i: usize) -> Result<(), String> {
    while s.phase == Phase::StreetComplete {
        s.advance_street();
    }
    if s.phase != Phase::Betting || s.to_act < 0 || s.to_act as usize != a.seat {
        return Err(format!("action {i}: seat {} is not to act", a.seat));
    }
    let act = match a.kind {
        ActionType::Bet | ActionType::Raise => Action::to(a.kind, a.to),
        k => Action::new(k),
    };
    s.apply(act);
    let rec = s.actions.last().unwrap();
    if rec.kind != a.kind || rec.to != a.to {
        return Err(format!("action {i}: replayed as {:?} to {} (sent {:?} to {})", rec.kind, rec.to, a.kind, a.to));
    }
    Ok(())
}

/// The real state at the bot's decision.
pub fn replay(v: &View) -> Result<State, String> {
    let mut s = start(v)?;
    for (i, a) in v.actions.iter().enumerate() {
        step(&mut s, a, i)?;
    }
    while s.phase == Phase::StreetComplete && s.community.len() < v.board.len() {
        s.advance_street();
    }
    if s.phase != Phase::Betting || s.to_act < 0 || s.to_act as usize != v.bot {
        return Err("it is not the bot's turn".into());
    }
    if s.community != v.board {
        return Err("board mismatch".into());
    }
    Ok(s)
}

/// Index of the street's first action in the hand history.
pub fn street_start(actions: &[HandAction], street: Street) -> usize {
    actions.iter().position(|a| a.street == street).unwrap_or(actions.len())
}
