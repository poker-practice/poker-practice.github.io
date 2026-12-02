//! The poker-practice bots' live river solver, compiled to WebAssembly.
//!
//! A trimmed, independent copy of the 6-max engine's live solver
//! (~/Code/6-max-poker-ai-engine/cfr: poker_core's cards, hand evaluator and
//! rules; sixmax_cfr's hand index, river menu, subgame, DCFR solver and
//! showdowns), river solves only. The app's TypeScript engine computes the
//! root ranges from the table, calls `solve` and samples the answer.
//!
//! The interface is plain C (no wasm-bindgen): the caller allocates two
//! buffers with `alloc` (freed with `dealloc`): a JSON request, and 2 × 1,326 f32 range weights:
//! the bot's, then the human's), calls `solve`, and reads the JSON answer at
//! the returned pointer (`out_len` bytes).

pub mod cards;
pub mod hand_eval;
pub mod index;
pub mod menu;
pub mod replay;
pub mod river;
pub mod rules;
pub mod showdown;
pub mod solver;
pub mod subgame;

#[cfg(test)]
mod tests;

use std::cell::RefCell;

use serde::{Deserialize, Serialize};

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AnswerJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    options: Vec<OptionJson>,
    solves: u32,
    iterations: u32,
    decision_nodes: usize,
    exploitability_pct: f64,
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
pub fn request(json: &str, ranges: &[f32]) -> Result<river::Request, String> {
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
    Ok(river::Request {
        view,
        seed: r.seed.parse().map_err(|_| "bad seed".to_string())?,
        iterations: r.iterations,
        range_bot: ranges[..H].to_vec(),
        range_human: ranges[H..].to_vec(),
    })
}

/// Solve a request and answer in JSON (errors included).
pub fn solve_json(cache: &mut river::Cache, json: &str, ranges: &[f32]) -> String {
    let result = request(json, ranges).and_then(|r| river::decide(cache, &r));
    let a = match result {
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
        Err(e) => AnswerJson {
            error: Some(e),
            options: Vec::new(),
            solves: 0,
            iterations: 0,
            decision_nodes: 0,
            exploitability_pct: 0.0,
            bot_range: 0.0,
            opp_range: 0.0,
            empty_guess: false,
            dead: 0,
        },
    };
    serde_json::to_string(&a).expect("answer JSON")
}

thread_local! {
    static CACHE: RefCell<river::Cache> = RefCell::new(river::Cache::default());
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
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
    let json = std::str::from_utf8(std::slice::from_raw_parts(json, json_len)).unwrap_or("");
    let ranges = std::slice::from_raw_parts(ranges, 2 * H);
    let answer = CACHE.with(|c| solve_json(&mut c.borrow_mut(), json, ranges));
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        *o = answer.into_bytes();
        o.as_ptr()
    })
}

/// Length of the last answer.
#[no_mangle]
pub extern "C" fn out_len() -> usize {
    OUT.with(|o| o.borrow().len())
}
