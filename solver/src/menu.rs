//! The river solve's betting menu (copied from the 6-max engine's
//! `LiveMenu::river`, cfr/sixmax_cfr/src/menu.rs). Sizes are fractions of
//! the pot after calling.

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
}
