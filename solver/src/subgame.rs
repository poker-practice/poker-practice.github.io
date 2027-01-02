//! The betting tree of a live solve: from the start of a street
//! with the real pot and stacks, through the street's real actions so far
//! (inserted at their real sizes when they aren't on the menu), to the end of
//! the hand. Copied from the 6-max engine (cfr/sixmax_cfr/src/live/
//! subgame.rs). A turn tree has one chance node per line that reaches the
//! river, shared by all 48 river cards (the betting doesn't depend on the
//! card; the solver keeps the river's regrets per card). A flop tree ends where
//! the turn card would come: those chance nodes have no children, and an
//! all-in before it is a showdown.
//!
//! The players left in the hand are `seats` (solver players 0, 1, …): two, or
//! on the river up to six. The others have folded or sit out, and the chips the
//! folded ones put in are dead money (`Subgame::dead`) that goes to whoever wins
//! the pot.
//!
//! Built by driving the rules port, like `crate::tree`, so every action is
//! legal under the app's rules and records exactly as the real hand does.

use crate::rules::{build_pots, Action, ActionType, Phase, State, Status, Street, SEATS};

use crate::replay::HistAction;
use crate::menu::{LiveMenu, MULTIWAY_ALL_IN};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The player to act (an index into `Subgame::seats`).
    Decision(u8),
    /// The next street's card.
    Chance,
    /// The player that wins the pot.
    Fold(u8),
    Showdown,
}

/// The main pot or a side pot at an end of the hand.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pot {
    pub chips: i32,
    /// The players who can win it, a bit each (`1 << player`).
    pub players: u8,
}

#[derive(Clone, Debug)]
pub struct Node {
    pub kind: Kind,
    /// After the chance node: one copy per river card.
    pub river: bool,
    /// Chips each player has put in over the whole hand.
    pub contrib: [i32; SEATS],
    /// At an end: the pots, as the rules make them of everyone's chips. (Chips
    /// no one matched are a pot that only the player who bet them can win.)
    pub pots: Vec<Pot>,
    /// Children are `kids[first..first + n]`.
    pub first: u32,
    pub n: u32,
}

pub struct Subgame {
    pub nodes: Vec<Node>,
    pub kids: Vec<u32>,
    /// The real action of each edge (parallel to `kids`; unused for chance).
    pub acts: Vec<Action>,
    /// How each edge records in the hand history: (kind, to).
    pub recs: Vec<(ActionType, i32)>,
    pub street: Street,
    /// `path[i]` is the node where the street's real action `i` was taken;
    /// the last entry is the node to act now (if the street is still on).
    pub path: Vec<u32>,
    /// The edge (0..n) each real action took at `path[i]`.
    pub path_edges: Vec<u32>,
    /// Whether real action `i` was off the menu (added to the tree).
    pub path_inserted: Vec<bool>,
    /// Pot at the root: the players' contributions plus the dead money.
    pub pot: i32,
    /// Chips put in by players who folded earlier in the hand.
    pub dead: i32,
    /// The real seats of solver players 0, 1, ….
    pub seats: Vec<usize>,
}

impl Subgame {
    #[inline]
    pub fn children(&self, nd: &Node) -> &[u32] {
        &self.kids[nd.first as usize..(nd.first + nd.n) as usize]
    }

    #[inline]
    pub fn actions(&self, nd: &Node) -> &[Action] {
        &self.acts[nd.first as usize..(nd.first + nd.n) as usize]
    }

    #[inline]
    pub fn records(&self, nd: &Node) -> &[(ActionType, i32)] {
        &self.recs[nd.first as usize..(nd.first + nd.n) as usize]
    }

    /// The node to act now (after all the street's real actions).
    pub fn current(&self) -> u32 {
        *self.path.last().expect("path")
    }

    pub fn decisions(&self) -> usize {
        self.nodes.iter().filter(|n| matches!(n.kind, Kind::Decision(_))).count()
    }

    /// The solver player of real seat `seat`.
    pub fn player_of(&self, seat: usize) -> Option<usize> {
        self.seats.iter().position(|&s| s == seat)
    }

    /// The option (0..n) that real action `a` is at `node`, and the node it
    /// leads to, if the tree has it.
    pub fn step(&self, node: u32, a: &HistAction) -> Option<(usize, u32)> {
        let nd = &self.nodes[node as usize];
        let Kind::Decision(q) = nd.kind else { return None };
        let e = self.records(nd).iter().position(|&rec| rec == (a.kind, a.to))?;
        (self.seats[q as usize] == a.seat).then(|| (e, self.children(nd)[e]))
    }

    /// The node that the street's first real actions lead to, if the tree has
    /// them all.
    pub fn follow(&self, actions: &[HistAction]) -> Option<u32> {
        actions.iter().try_fold(0, |node, a| Some(self.step(node, a)?.1))
    }
}

/// The seats still in the hand at `s` (active or all-in).
pub fn in_hand(s: &State) -> Vec<usize> {
    (0..s.players.len()).filter(|&i| matches!(s.players[i].status, Status::Active | Status::AllIn)).collect()
}

struct Builder<'a> {
    g: Subgame,
    forced: &'a [HistAction],
    menu: &'a LiveMenu,
    multiway_menu: LiveMenu,
    river_menu: LiveMenu,
    err: Option<String>,
}

/// The tree from `start` (a state at the start of a street after the flop,
/// betting open; before the river, exactly two players in the hand) with the
/// street's real actions `forced` taken so far. `menu` is the street's while two
/// players are in; with more it is `LiveMenu::multiway`, and the river of a turn
/// tree has `LiveMenu::river_in_turn`. (All-in comes on top, within
/// `MULTIWAY_ALL_IN`.)
pub fn build(start: &State, forced: &[HistAction], menu: &LiveMenu) -> Result<Subgame, String> {
    if start.phase != Phase::Betting || start.street == Street::Preflop {
        return Err(format!("live solves start after the flop comes, with betting open, not {:?} {:?}", start.street, start.phase));
    }
    let seats = in_hand(start);
    if start.street != Street::River && seats.len() != 2 {
        return Err(format!("live solves before the river need exactly two players in the hand, not {}", seats.len()));
    }
    let pot: i32 = start.players.iter().map(|p| p.commit).sum();
    let dead = pot - seats.iter().map(|&i| start.players[i].commit).sum::<i32>();
    let mut b = Builder {
        g: Subgame {
            nodes: Vec::new(),
            kids: Vec::new(),
            acts: Vec::new(),
            recs: Vec::new(),
            street: start.street,
            path: vec![u32::MAX; forced.len() + 1],
            path_edges: vec![u32::MAX; forced.len()],
            path_inserted: vec![false; forced.len()],
            pot,
            dead,
            seats,
        },
        forced,
        menu,
        multiway_menu: LiveMenu::multiway(),
        river_menu: LiveMenu::river_in_turn(),
        err: None,
    };
    let root = b.decision(start.clone(), 0, Some(0), false);
    debug_assert_eq!(root, 0);
    if let Some(e) = b.err {
        return Err(e);
    }
    // The street may have ended with the last real action (then there is no
    // node to act on this street); otherwise every path entry is set.
    if b.g.path[..forced.len()].contains(&u32::MAX) {
        return Err("the real actions left the tree".into());
    }
    if b.g.path[forced.len()] == u32::MAX {
        b.g.path.pop();
    }
    Ok(b.g)
}

impl Builder<'_> {
    fn push(&mut self, kind: Kind, river: bool, s: &State) -> u32 {
        let seats = &self.g.seats;
        let contrib = std::array::from_fn(|q| seats.get(q).map_or(0, |&i| s.players[i].commit));
        let pots = match kind {
            Kind::Fold(_) | Kind::Showdown => build_pots(&s.players)
                .iter()
                .map(|x| Pot { chips: x.amount, players: seats.iter().enumerate().map(|(q, i)| u8::from(x.eligible.contains(i)) << q).sum() })
                .collect(),
            _ => Vec::new(),
        };
        self.g.nodes.push(Node { kind, river, contrib, pots, first: 0, n: 0 });
        (self.g.nodes.len() - 1) as u32
    }

    fn set_children(&mut self, id: u32, items: Vec<(Action, (ActionType, i32), u32)>) {
        let nd = &mut self.g.nodes[id as usize];
        nd.first = self.g.kids.len() as u32;
        nd.n = items.len() as u32;
        for (a, r, k) in items {
            self.g.acts.push(a);
            self.g.recs.push(r);
            self.g.kids.push(k);
        }
    }

    fn decision(&mut self, s: State, raises: u32, depth: Option<usize>, river: bool) -> u32 {
        let legal = s.legal().expect("a decision");
        let seat = s.to_act as usize;
        let q = self.g.player_of(seat).expect("one of the players acts");
        let id = self.push(Kind::Decision(q as u8), river, &s);
        let menu = match river {
            true => &self.river_menu,
            false if in_hand(&s).len() > 2 => &self.multiway_menu,
            false => self.menu,
        };
        // No raise if no one is left to answer it. (Two-player trees offer the
        // all-in then too, as on the box: it comes to the same as a call.)
        let answered = self.g.seats.len() == 2 || (0..SEATS).any(|i| i != seat && s.players[i].status == Status::Active);

        let mut opts: Vec<Action> = Vec::new();
        if legal.can_fold {
            opts.push(Action::new(ActionType::Fold));
        }
        opts.push(Action::new(if legal.can_check { ActionType::Check } else { ActionType::Call }));
        if legal.can_raise && answered {
            let pot_total = s.pot + s.players.iter().map(|p| p.bet).sum::<i32>();
            let pac = pot_total + (s.current_bet - s.players[seat].bet);
            if raises < menu.max_raises {
                let sizes = if raises == 0 { &menu.bets } else { &menu.raises };
                let mut seen: Vec<i32> = Vec::new();
                for &f in sizes {
                    let to = ((s.current_bet as f64 + f * pac as f64).round() as i32).max(legal.min_raise_to);
                    if to >= legal.max_raise_to || seen.contains(&to) {
                        continue;
                    }
                    seen.push(to);
                    opts.push(Action::to(if legal.opening { ActionType::Bet } else { ActionType::Raise }, to));
                }
            }
            if self.g.seats.len() == 2 || (legal.max_raise_to - s.current_bet) as f64 <= MULTIWAY_ALL_IN * pac as f64 {
                opts.push(Action::new(ActionType::AllIn));
            }
        }
        // Each option applied: how it records, and the state after it.
        let mut items: Vec<(Action, (ActionType, i32), State)> = opts
            .into_iter()
            .map(|a| {
                let mut s2 = s.clone();
                s2.apply(a);
                let r = s2.actions.last().expect("recorded");
                (a, (r.kind, r.to), s2)
            })
            .collect();

        // The real action taken here, if this node is on the real path.
        let mut path_edge = None;
        if let Some(d) = depth {
            self.g.path[d] = id;
            if let Some(f) = self.forced.get(d) {
                if f.seat != seat {
                    self.err.get_or_insert(format!("real action {d}: seat {} acted, the rules say seat {seat}", f.seat));
                } else if let Some(k) = items.iter().position(|it| it.1 == (f.kind, f.to)) {
                    path_edge = Some(k);
                } else {
                    let a = match f.kind {
                        ActionType::Bet | ActionType::Raise => Action::to(f.kind, f.to),
                        k => Action::new(k),
                    };
                    let mut s2 = s.clone();
                    s2.apply(a);
                    let r = s2.actions.last().expect("recorded");
                    if (r.kind, r.to) != (f.kind, f.to) {
                        self.err.get_or_insert(format!("real action {d} ({:?} to {}) is not legal here", f.kind, f.to));
                    } else {
                        items.push((a, (f.kind, f.to), s2));
                        path_edge = Some(items.len() - 1);
                        self.g.path_inserted[d] = true;
                    }
                }
                if let Some(k) = path_edge {
                    self.g.path_edges[d] = k as u32;
                }
            }
        }

        let mut kids = Vec::with_capacity(items.len());
        for (k, (a, r, s2)) in items.into_iter().enumerate() {
            let aggressive = matches!(r.0, ActionType::Bet | ActionType::Raise);
            let next_depth = depth.filter(|_| path_edge == Some(k)).map(|d| d + 1);
            let child = self.after(s2, raises + u32::from(aggressive), next_depth, river);
            kids.push((a, r, child));
        }
        self.set_children(id, kids);
        id
    }

    /// The node reached after an action.
    fn after(&mut self, mut s: State, raises: u32, depth: Option<usize>, river: bool) -> u32 {
        match s.phase {
            Phase::Betting => self.decision(s, raises, depth, river),
            Phase::StreetComplete => {
                let live = in_hand(&s);
                if let [last] = live[..] {
                    let q = self.g.player_of(last).expect("one of the players is left");
                    return self.push(Kind::Fold(q as u8), river, &s);
                }
                if s.street == Street::River {
                    return self.push(Kind::Showdown, river, &s);
                }
                let allin = live.iter().any(|&i| s.players[i].status == Status::AllIn);
                if s.street == Street::Flop {
                    return self.push(if allin { Kind::Showdown } else { Kind::Chance }, false, &s);
                }
                // The turn is over: deal the river. Unless someone is all-in,
                // the betting goes on there.
                let id = self.push(Kind::Chance, false, &s);
                let child = if allin {
                    self.push(Kind::Showdown, true, &s)
                } else {
                    s.advance_street();
                    self.decision(s, 0, None, true)
                };
                self.set_children(id, vec![(Action::new(ActionType::Check), (ActionType::Check, 0), child)]);
                id
            }
            other => unreachable!("unexpected phase {other:?}"),
        }
    }
}
