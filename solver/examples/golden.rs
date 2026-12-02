//! Golden values for the browser engine's port of the 6-max engine's seeded
//! randomness (src/bot/rng.ts) and its equity fallback (src/bot/table.ts):
//! `cargo run --release --example golden > ../src/bot/golden.json`.
//! `hand_seed` and `equity_vs_random` are copied from the engine
//! (cfr/sixmax_cfr/src/engine.rs); the generator is rand 0.8.8's SmallRng,
//! the engine's.

use rand::rngs::SmallRng;
use rand::{Rng, RngCore, SeedableRng};
use river_solver::cards::{parse, Card};
use river_solver::hand_eval::eval7;
use serde_json::json;

fn fnv1a(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3))
}

fn hand_seed(seed: u64, i: usize) -> u64 {
    seed ^ (i as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15)
}

fn equity_vs_random(hole: [Card; 2], board: &[Card], opps: usize, seed: u64) -> f64 {
    let mut rng = SmallRng::seed_from_u64(seed);
    let mut dead = 0u64;
    for &c in hole.iter().chain(board) {
        dead |= 1 << c;
    }
    let mut cards = [0u8; 7];
    let n = 1500;
    let mut won = 0.0;
    for _ in 0..n {
        let mut used = dead;
        let mut draw = || loop {
            let c = rng.gen_range(0..52u8);
            if used & (1 << c) == 0 {
                used |= 1 << c;
                return c;
            }
        };
        let mut opp = [[0u8; 2]; 5];
        for o in opp.iter_mut().take(opps) {
            *o = [draw(), draw()];
        }
        let mut full = [0u8; 5];
        full[..board.len()].copy_from_slice(board);
        for slot in full[board.len()..].iter_mut() {
            *slot = draw();
        }
        cards[2..].copy_from_slice(&full);
        cards[0] = hole[0];
        cards[1] = hole[1];
        let me = eval7(&cards);
        let (mut best, mut ties) = (true, 1.0);
        for o in &opp[..opps] {
            cards[0] = o[0];
            cards[1] = o[1];
            let them = eval7(&cards);
            if them > me {
                best = false;
                break;
            }
            if them == me {
                ties += 1.0;
            }
        }
        if best {
            won += 1.0 / ties;
        }
    }
    won / n as f64
}

fn main() {
    let ids = ["", "a", "m1-1-1", "parity-42", "k3j9x-12-187"];
    let fnv: Vec<_> = ids.iter().map(|s| json!({ "id": s, "hash": fnv1a(s).to_string() })).collect();
    let seeds = [0u64, 1, 42, fnv1a("m1-1-1"), u64::MAX];
    let streams: Vec<_> = seeds
        .iter()
        .map(|&seed| {
            let mut r = SmallRng::seed_from_u64(seed);
            let u64s: Vec<String> = (0..6).map(|_| r.next_u64().to_string()).collect();
            let f64s: Vec<f64> = (0..6).map(|_| r.gen::<f64>()).collect();
            let u8s: Vec<u8> = (0..40).map(|_| r.gen_range(0..52u8)).collect();
            let hs: Vec<String> = [0usize, 1, 7, 1000].iter().map(|&i| hand_seed(seed, i).to_string()).collect();
            json!({ "seed": seed.to_string(), "u64": u64s, "f64": f64s, "rangeU8_52": u8s, "handSeed_0_1_7_1000": hs })
        })
        .collect();
    let c = |s: &str| parse(s).unwrap();
    let spots: [(&str, &str, &[&str], usize, u64); 6] = [
        ("As", "Ah", &[], 1, 7),
        ("7c", "2d", &[], 5, 8),
        ("Kh", "Qh", &["Jh", "10h", "2c"], 2, 9),
        ("9s", "9d", &["Ac", "Kd", "4h", "4s"], 3, 10),
        ("5c", "6c", &["7c", "8d", "Ks", "2h", "3c"], 1, 11),
        ("Ad", "Kd", &["Qd", "Jd", "10d"], 4, fnv1a("x")),
    ];
    let equity: Vec<_> = spots
        .iter()
        .map(|&(a, b, board, opps, seed)| {
            let bc: Vec<Card> = board.iter().map(|s| c(s)).collect();
            json!({ "hole": [a, b], "board": board, "opps": opps, "seed": seed.to_string(), "equity": equity_vs_random([c(a), c(b)], &bc, opps, seed) })
        })
        .collect();
    println!("{}", serde_json::to_string_pretty(&json!({ "fnv1a": fnv, "streams": streams, "equity": equity })).unwrap());
}
