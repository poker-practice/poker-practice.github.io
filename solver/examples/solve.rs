//! Native reference for the WebAssembly check (`tests-wasm/check.mjs`):
//! solves the JSON request on stdin with ranges read from the file named by
//! the first argument (1,326 little-endian f32 per player) and prints the
//! answer.

use std::io::Read;

use live_solver::flop_net::Net;
use live_solver::live::Live;

fn main() {
    let mut json = String::new();
    std::io::stdin().read_to_string(&mut json).unwrap();
    let bytes = std::fs::read(std::env::args().nth(1).expect("ranges file")).unwrap();
    let ranges: Vec<f32> = bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    let net = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/nets/flop.bin")).unwrap();
    let mut live = Live::with_net(Net::read(&net).unwrap());
    println!("{}", live_solver::solve_json(&mut live, &json, &ranges));
}
