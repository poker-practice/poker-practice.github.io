//! The live solves' betting menus (from the 6-max engine's `LiveMenu`,
//! cfr/sixmax_cfr/src/menu.rs). Sizes are fractions of the pot after calling.

#[derive(Clone, Debug)]
pub struct LiveMenu {
    /// The first bet of a street.
    pub bets: Vec<f64>,
    /// Every raise after it.
    pub raises: Vec<f64>,
    /// Bets and raises per street (all-in is offered besides).
    pub max_raises: u32,
}

/// On a river with three or more players, all-in is offered up to this many
/// times the pot after calling. (With two it always is, as on the box.) In a
/// small pot with deep stacks, a bigger one is seldom worth much, but it
/// makes the solve take twice the iterations to get as close to the best play.
pub const MULTIWAY_ALL_IN: f64 = 10.0;

impl LiveMenu {
    /// A river solve: ¼ to 1½ pot, raises of a pot.
    pub fn river() -> LiveMenu {
        LiveMenu { bets: vec![0.25, 0.5, 0.75, 1.0, 1.5], raises: vec![1.0], max_raises: 3 }
    }

    /// A flop solve: the sizes the trained strategy has on the flop.
    pub fn flop() -> LiveMenu {
        LiveMenu { bets: vec![0.33, 0.75, 1.5], raises: vec![1.0], max_raises: 3 }
    }

    /// A river while three or more players are in the hand: the sizes the
    /// trained strategy has there. (Once they're down to two, someone has bet,
    /// and a raise is of a pot all the same.)
    pub fn multiway() -> LiveMenu {
        LiveMenu { bets: vec![0.5], raises: vec![1.0], max_raises: 2 }
    }

    /// A turn solve: the sizes the trained strategy has on the turn. (The
    /// engine's own turn solves leave out the 1½ pot bet.)
    pub fn turn() -> LiveMenu {
        LiveMenu { bets: vec![0.33, 0.75, 1.5], raises: vec![1.0], max_raises: 2 }
    }

    /// The river inside a turn solve: there are 48 of them, so few sizes,
    /// and all-in for the only raise.
    pub fn river_in_turn() -> LiveMenu {
        LiveMenu { bets: vec![0.5, 1.0], raises: vec![], max_raises: 2 }
    }
}
