//! The poker-practice bots' live solver for the flop, turn and river,
//! compiled to WebAssembly.
//!
//! A trimmed, independent copy of the 6-max engine's live solver
//! (~/Code/6-max-poker-ai-engine/cfr: poker_core's cards, hand evaluator and
//! rules; sixmax_cfr's hand index, menus, subgame, DCFR river solver and
//! showdowns, and its flop solver and net, file for file), with a turn solver
//! of its own (`turn_solver`) that is quick enough for a browser. The app's TypeScript engine computes the root
//! ranges from the table, has the decision solved and samples the answer.
//!
//! The interface is plain C (no wasm-bindgen). A decision takes two buffers
//! the caller allocates with `alloc` (and frees with `dealloc`): a JSON
//! request, and 2 × 1,326 f32 range weights, the bot's then the human's. The
//! answer is JSON at the returned pointer (`out_len` bytes).
//!
//! - `solve` solves the decision in one call.
//! - A flop or turn can take seconds, so it can also be run in parts:
//!   `start`, `run` until it has had its iterations, `finish`.
//! - `ranges_so_far` gives the ranges for the turn or river when the street
//!   before was solved live.
//! - Flops need a neural net (`nets/flop.bin`), handed over once with
//!   `set_net`.

pub mod cards;
pub mod flop_net;
pub mod flop_solver;
pub mod hand_eval;
pub mod index;
pub mod lanes;
pub mod live;
pub mod menu;
pub mod replay;
pub mod rules;
pub mod showdown;
pub mod solver;
pub mod subgame;
pub mod turn_solver;

#[cfg(test)]
mod tests;

use std::cell::RefCell;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::live::{Answer, Live, Request};
use crate::replay::{HistAction, View};
use crate::rules::{ActionType, SEATS};
use crate::showdown::H;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActJson {
    seat: usize,
    #[serde(rename = "type")]
    kind: String,
    to: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestJson {
    /// The hand's seed (FNV-1a of the hand id), as a decimal string.
    seed: String,
    iterations: u32,
    bot: usize,
    button: usize,
    stacks: [i32; SEATS],
    hole: [String; 2],
    board: Vec<String>,
    actions: Vec<ActJson>,
    human: Option<usize>,
}

#[derive(Serialize)]
struct OptionJson {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    amount: Option<i32>,
    prob: f64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct AnswerJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    options: Vec<OptionJson>,
    solves: u32,
    iterations: u32,
    decision_nodes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    exploitability_pct: Option<f64>,
    bot_range: f64,
    opp_range: f64,
    empty_guess: bool,
    dead: i32,
}

fn kind_of(s: &str) -> Result<ActionType, String> {
    Ok(match s {
        "fold" => ActionType::Fold,
        "check" => ActionType::Check,
        "call" => ActionType::Call,
        "bet" => ActionType::Bet,
        "raise" => ActionType::Raise,
        other => return Err(format!("unknown action type {other:?}")),
    })
}

fn card(id: &str) -> Result<cards::Card, String> {
    cards::parse(id).ok_or_else(|| format!("bad card {id:?}"))
}

fn kind_name(k: ActionType) -> &'static str {
    match k {
        ActionType::Fold => "fold",
        ActionType::Check => "check",
        ActionType::Call => "call",
        ActionType::Bet => "bet",
        ActionType::Raise => "raise",
        ActionType::AllIn => "allin",
    }
}

/// Parse a request (JSON plus the two ranges).
pub fn request(json: &str, ranges: &[f32]) -> Result<Request, String> {
    let r: RequestJson = serde_json::from_str(json).map_err(|e| format!("bad request: {e}"))?;
    if ranges.len() != 2 * H {
        return Err(format!("expected {} range weights", 2 * H));
    }
    let actions = r
        .actions
        .iter()
        .map(|a| Ok(HistAction { seat: a.seat, kind: kind_of(&a.kind)?, to: a.to }))
        .collect::<Result<Vec<_>, String>>()?;
    let view = View {
        bot: r.bot,
        button: r.button,
        stacks: r.stacks,
        hole: [card(&r.hole[0])?, card(&r.hole[1])?],
        board: r.board.iter().map(|c| card(c)).collect::<Result<_, _>>()?,
        actions,
        human: r.human,
    };
    Ok(Request {
        view,
        seed: r.seed.parse().map_err(|_| "bad seed".to_string())?,
        iterations: r.iterations,
        range_bot: ranges[..H].to_vec(),
        range_human: ranges[H..].to_vec(),
    })
}

/// An answer (or an error) in JSON.
fn answer_json(a: Result<Answer, String>) -> String {
    let a = match a {
        Ok(a) => AnswerJson {
            error: None,
            options: a
                .options
                .iter()
                .zip(&a.probs)
                .map(|(o, &p)| OptionJson {
                    kind: kind_name(o.kind),
                    amount: if o.kind == ActionType::AllIn { None } else { o.amount },
                    prob: p,
                })
                .collect(),
            solves: a.solves,
            iterations: a.iterations,
            decision_nodes: a.decision_nodes,
            exploitability_pct: a.exploitability_pct,
            bot_range: a.bot_range,
            opp_range: a.opp_range,
            empty_guess: a.empty_guess,
            dead: a.dead,
        },
        Err(e) => AnswerJson { error: Some(e), ..Default::default() },
    };
    serde_json::to_string(&a).expect("answer JSON")
}

/// Solve a request and answer in JSON (errors included).
pub fn solve_json(live: &mut Live, json: &str, ranges: &[f32]) -> String {
    answer_json(request(json, ranges).and_then(|r| {
        if r.view.board.len() == 5 {
            live.river(&r)
        } else {
            live.start(&r)?;
            live.run(r.iterations);
            live.finish()
        }
    }))
}

thread_local! {
    static LIVE: RefCell<Live> = RefCell::new(Live::default());
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static RANGES: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
}

/// Keep an answer for the caller to read; returns where it is.
fn out(answer: String) -> *const u8 {
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        *o = answer.into_bytes();
        o.as_ptr()
    })
}

/// The caller's buffers.
///
/// # Safety
/// The pointers must point at a request's buffers: `json_len` bytes, and
/// 2 × 1,326 f32 (4-byte aligned).
unsafe fn buffers<'a>(json: *const u8, json_len: usize, ranges: *const f32) -> (&'a str, &'a [f32]) {
    (std::str::from_utf8(std::slice::from_raw_parts(json, json_len)).unwrap_or(""), std::slice::from_raw_parts(ranges, 2 * H))
}

/// A buffer of `len` bytes for the caller to fill (free it with `dealloc`).
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// Free a buffer from `alloc` (same `len`). Not named `free`: natively
/// that is the C runtime's symbol.
///
/// # Safety
/// `ptr` must come from `alloc(len)` and not be freed twice.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

/// Solve the JSON request at `json` (`json_len` bytes) with the range
/// weights at `ranges` (2 × 1,326 f32, 4-byte aligned). Returns the JSON
/// answer's address; its length is `out_len()`. Valid until the next call.
///
/// # Safety
/// The pointers must point at buffers of the given sizes in this module's
/// memory.
#[no_mangle]
pub unsafe extern "C" fn solve(json: *const u8, json_len: usize, ranges: *const f32) -> *const u8 {
    let (json, ranges) = buffers(json, json_len, ranges);
    out(LIVE.with(|l| solve_json(&mut l.borrow_mut(), json, ranges)))
}

/// Hand over the flop net: the file's `len` bytes at `file`. Returns an
/// answer like `start`'s.
///
/// # Safety
/// `file` must point at `len` bytes in this module's memory.
#[no_mangle]
pub unsafe extern "C" fn set_net(file: *const u8, len: usize) -> *const u8 {
    let net = flop_net::Net::read(std::slice::from_raw_parts(file, len));
    let set = net.map(|n| LIVE.with(|l| l.borrow_mut().net = Some(Arc::new(n))));
    out(answer_json(set.map(|()| Answer::default())))
}

/// Start solving a flop or turn request (as `solve`'s; its `iterations`
/// aren't used), in place of any other still being run. The answer has no
/// options, only the error if it can't be solved.
///
/// # Safety
/// As for `solve`.
#[no_mangle]
pub unsafe extern "C" fn start(json: *const u8, json_len: usize, ranges: *const f32) -> *const u8 {
    let (json, ranges) = buffers(json, json_len, ranges);
    let started = request(json, ranges).and_then(|r| LIVE.with(|l| l.borrow_mut().start(&r)));
    out(answer_json(started.map(|()| Answer::default())))
}

/// Run the solve `iterations` more; returns how many it has had.
#[no_mangle]
pub extern "C" fn run(iterations: u32) -> u32 {
    LIVE.with(|l| l.borrow_mut().run(iterations))
}

/// End the solve and return its answer, like `solve`'s.
#[no_mangle]
pub extern "C" fn finish() -> *const u8 {
    out(answer_json(LIVE.with(|l| l.borrow_mut().finish())))
}

/// The ranges for the turn or river of the JSON request at `json`, when the
/// street before was solved live (`Live::so_far`): 2 × 1,326 f32, the bot's then the
/// human's, valid until the next call; null when there are none.
///
/// # Safety
/// `json` must point at `json_len` bytes in this module's memory.
#[no_mangle]
pub unsafe extern "C" fn ranges_so_far(json: *const u8, json_len: usize) -> *const f32 {
    let json = std::str::from_utf8(std::slice::from_raw_parts(json, json_len)).unwrap_or("");
    let Ok(r) = request(json, &[0.0; 2 * H]) else { return std::ptr::null() };
    let Some(ranges) = LIVE.with(|l| l.borrow().so_far(&r.view, r.seed)) else { return std::ptr::null() };
    RANGES.with(|x| {
        let mut x = x.borrow_mut();
        *x = ranges.concat();
        x.as_ptr()
    })
}

/// Length of the last answer.
#[no_mangle]
pub extern "C" fn out_len() -> usize {
    OUT.with(|o| o.borrow().len())
}
