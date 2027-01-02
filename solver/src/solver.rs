//! What the two live solvers (`river_solver`, `turn_solver`) have in common:
//! how they are run, and the weights of discounted CFR (Brown & Sandholm
//! 2019): α = 1.5, β = 0 and γ = 3, with the players updated in turn. (γ is 2
//! on the box. With 3, there is less left to gain after as many iterations,
//! however many players there are.)

use crate::subgame::Subgame;

const ALPHA: f64 = 1.5;
const GAMMA: f64 = 3.0;
/// Regrets this small are dropped now and then: an unused action's halves
/// every iteration, and arithmetic on numbers near the smallest a float
/// holds is slow.
pub const TINY: f32 = 1e-20;

/// How often a player takes every option on top of its strategy, with all its
/// hands, while another one learns: a little in every tenth iteration (they
/// count from 1). Without these slips there would be no answer to a bet that no
/// hand ever has a reason to make.
pub fn slip(iteration: u32) -> f32 {
    if iteration % 10 == 0 {
        1e-5
    } else {
        0.0
    }
}

pub trait Solver {
    fn tree(&self) -> &Subgame;

    /// The iterations run so far.
    fn iterations(&self) -> u32;

    /// Run `iterations` more.
    fn run(&mut self, iterations: u32);

    /// The average strategy at a decision of the street (options × 1,326;
    /// uniform for hands that weren't solved).
    fn strategy(&self, node: u32) -> Vec<f32>;

    /// What a player could still gain by answering the others' average
    /// strategies perfectly, in chips a deal: the average over the players,
    /// with frozen decisions staying as they are. None if it can't be told.
    fn exploitability(&mut self) -> Option<f64>;

    /// Lets go of what only running takes. The strategies can still be read.
    fn finish(&mut self);
}

/// How much of the past an iteration keeps.
#[derive(Clone, Copy)]
pub struct Discount {
    /// Of a regret above 0, and of one below.
    pub gain: f32,
    pub loss: f32,
    /// Of the averages.
    pub avg: f32,
}

impl Discount {
    /// All of it.
    pub const NONE: Discount = Discount { gain: 1.0, loss: 1.0, avg: 1.0 };

    /// The `iteration`-th's (from 1).
    pub fn at(iteration: u32) -> Discount {
        let t = (iteration - 1) as f64; // iterations already accumulated
        let a = t.powf(ALPHA);
        Discount {
            gain: (a / (a + 1.0)) as f32,
            loss: 0.5, // β = 0
            avg: (t / (t + 1.0)).powf(GAMMA) as f32,
        }
    }
}
