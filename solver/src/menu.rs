//! The live solves' betting menus (from the 6-max engine's `LiveMenu`,
//! cfr/sixmax_cfr/src/menu.rs). Sizes are fractions of the pot after calling.

#[derive(Clone, Debug)]
pub struct LiveMenu {
    /// The first bet of a street.
    pub bets: Vec<f64>,
    /// Every raise after it.
    pub raises: Vec<f64>,
    /// Bets and raises per street (all-in is always offered).
    pub max_raises: u32,
}

impl LiveMenu {
    /// A river solve: ¼ to 1½ pot, raises of a pot.
    pub fn river() -> LiveMenu {
        LiveMenu { bets: vec![0.25, 0.5, 0.75, 1.0, 1.5], raises: vec![1.0], max_raises: 3 }
    }

    /// A flop solve: the sizes the trained strategy has on the flop.
    pub fn flop() -> LiveMenu {
        LiveMenu { bets: vec![0.33, 0.75, 1.5], raises: vec![1.0], max_raises: 3 }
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
