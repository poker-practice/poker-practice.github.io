# Poker Practice

A single-table, 6-handed **No-Limit Texas Hold'em** game in the browser
(React 19 + TypeScript 7 + Vite 8). You take the bottom seat; the other five
are bots. Play it at **https://poker-practice.github.io/**.

The table UI and rules engine come from the `6-max-poker-ai-engine` project,
and so do the bots: they play that project's trained **6-max CFR strategy**
(release `strategy-v1`, card groups `g200`), entirely in the browser. On the
river, when the pot is just one bot and you, the bot solves its decision on
the spot (a WebAssembly solver). See [How the bots work](#how-the-bots-work).

- **Bet sizing** with chips: a row of $1/$5/$25/$100 chips that add to the bet
  over a row that take chips off. The bet starts at the minimum raise; the
  first chip that reaches a limit stops the bet there (all-in, or back to the
  minimum), and larger chips are dimmed.
- **Bots' moves show as they come in**. A bot that takes a moment gets a
  thinking bar under its seat (half empty at the time its moves usually take
  on this device; it slows down so it never runs out). Each seat's tab
  (CALL / RAISE / FOLD ...) shows what that player did this street.
- **No connection**: if the bots can't get their data, a red banner says why,
  with **Retry**.
- **Stacks survive a refresh**: the match (stacks, button, hand count) is saved
  in the browser between hands; a hand in progress is dealt again.
- **Show cards** (top-left toggle, remembered): every bot's hole cards face up,
  folded ones dimmed in place.

## Phones and tablets

- **Portrait table**: whenever the window is taller than it is wide (a phone or
  tablet held upright), the game uses a tall table laid out for it, with the
  action buttons along the bottom. Wider windows get the classic wide table.
- **Your folded cards** stay on the table, dimmed, on touch screens (on a
  desktop they reappear while you hover your seat).
- **Install it**: in Safari, Share → *Add to Home Screen* (Android Chrome:
  *Install app* / *Add to Home screen*). It then opens full-screen, without the
  browser's bars. iOS keeps the installed app's saved match separate from
  Safari's.

## Rules / setup

- **Table**: 6 seats (You, Amy, Brian, Carol, Dave, Emily), blinds **1 / 2**,
  everyone starts with **200** (100 bb).
- **Play**: standard NLHE — pre-flop, flop, turn, river, showdown. Fold, check,
  call, bet, raise, all-in; min-raise and side-pot rules enforced.
- **Showdown**: all-in hands are always shown. The others show in turn from the
  river's last bettor or raiser (or the first seat left of the button if the
  river was checked through); a hand beaten by one already shown is mucked
  (MUCK tab, cards face down).
- **Button** rotates each hand; blinds are posted by the next live seats (with
  the heads-up small-blind-on-the-button rule once the table shrinks).
- **Freeze-out**: a bot at 0 chips sits out. The game ends when **you** bust or
  when one player holds every chip — hit **New Game** to re-seat everyone.
- **Short all-ins**: an all-in raise smaller than a full raise doesn't reopen
  the betting to players who already acted (they may only call or fold), unless
  several short all-ins add up to a full raise.
- **Split pots**: odd chips go to the first winner left of the button.

## How the bots work

Each decision runs in a Web Worker (`src/bot/bot.worker.ts`), off the page's
thread:

1. **Replay** the hand from the bot's point of view (its own cards, the board,
   the betting) and map it onto the strategy's betting tree: the heads-up or
   6-max tree, at the stack depth nearest the effective stack, with off-tree
   bet sizes translated as the engine does (seeded per hand).
2. **Look up** the bot's hand group on this board and the strategy's
   probabilities for its options, and pick one. Spots off the tree fall back
   to the engine's equity rule.
3. **River solve**: when the bot and you are the only two players since the
   river began, the bot's ranges and yours (as the strategy would have played
   the hand) go to a 400-iteration DCFR solve of the river
   (`solver/`, Rust compiled to WebAssembly, about 1.2 s on an iPhone 11).

The strategy (34 GB) and card-group tables (7.7 GB) can't ship with the app.
They are cut into small zstd pieces, packed into content-named files in a
Cloudflare R2 bucket, and served by a small Cloudflare Worker (`worker/`). A
decision fetches just the few pieces it needs (and the browser keeps them).

The TypeScript engine is checked against the box's engine (`sixmax serve`)
on a corpus of 5,300 spots (`tools/parity/`): table decisions match exactly,
river solves within 1e-4.

### Offline play (installed iPhone app)

In the Home Screen app, **Enable Offline** (top-right) downloads every piece
into the app's private storage (OPFS), checking each 8 MB chunk's SHA-256.
A download resumes where it stopped; the app keeps working meanwhile, and a
service worker (`dist/sw.js`, registered only once offline play is on) keeps
the app itself available. If iOS removes the files, the button comes back.

### Data pipeline

```sh
gh release download strategy-v1 …          # the engine's release, into ~/poker-data/raw
npx tsx tools/raw/extract.ts …             # unpack and check against SHA256SUMS
npx tsx tools/export/export.ts ~/poker-data/raw/files ~/poker-data/v1
npx tsx tools/export/verify.ts ~/poker-data/raw/files ~/poker-data/v1
npx tsx tools/parity/check.ts ~/poker-data/v1      # against the box's answers
npx tsx tools/export/upload.ts ~/poker-data/v1     # to R2 (owner's Wrangler login)
```

The export writes `src/bot/data-version.ts`, naming the manifest the app
reads; commit it with the upload. The Worker is deployed by hand
(`cd worker && npx wrangler deploy`). To develop without Cloudflare:

```sh
npx tsx tools/dev-files-server.ts ~/poker-data/v1 --latency 80
VITE_DATA_URL=http://localhost:8788/v1/ npm run dev
```

## Running locally

```sh
npm install
npm run dev        # or: ./run-local.sh
```

Building the river solver needs Rust (`solver/rust-toolchain.toml` pins the
version and the `wasm32-unknown-unknown` target; `npm run dev` and
`npm run build` build it first).

- `npm run build` type-checks and builds into `dist/`.
- `npm test` runs the unit tests (vitest); `npm run test:solver` the solver's
  Rust tests.
- `npm run simulate [hands]` plays thousands of hands with every seat on the
  random bot, checking that no chips are made or lost, no stack goes negative
  and every hand finishes.
- `npm run icons` re-renders the app icons (`public/apple-touch-icon.png`,
  `public/icons/*.png`) from `scripts/icon.svg` with headless Chrome
  (`CHROME=/path/to/chrome` to use another binary). `public/favicon.svg` is the
  same art with rounded corners.

## Deployment

Every push to `main` runs `.github/workflows/deploy.yml`: install, the
solver's tests and WebAssembly build, the unit tests, simulate, build, and
publish `dist/` to GitHub Pages (the repo's Pages source is
"GitHub Actions"). It's an organization site served from the root, so Vite's
default `base` (`/`) is right. A new deploy can take a few minutes to show up.

## Project layout

```
index.html              page shell: viewport, install tags
public/                 manifest.webmanifest, favicon, app icons
scripts/
  simulate.ts           headless random-bot sanity check
  icon.svg              app icon art; render-icons.sh renders the PNGs
  build-solver.mjs      builds solver/ into src/bot/generated/
solver/                 the river solver (Rust → WebAssembly)
worker/                 the Cloudflare Worker serving the bots' data
tools/
  raw/, export/         unpack, export, verify and upload the data
  parity/               the box's answers, and the check against them
  dev-files-server.ts   the Worker's protocol from a local export
  service-worker.js     template for dist/sw.js (see vite.config.ts)
src/
  main.tsx              entry — mounts <App>
  App.tsx               wires the useGameState hook to <GameTable>
  App.css               global reset, fonts, touch behavior
  types.ts              UI-facing GameState/Player/Card/BetAction contract
  hooks/
    useGameState.ts     holds engine state; runs the bots, the thinking bar
                        and the error banner
    advance.ts          plays the bots' moves and streets to your next turn
  bot/                  the CFR bots (see How the bots work)
    client.ts           the page's side: bestMove, timing, offline calls
    bot.worker.ts       the worker: engine, solver, data, offline download
    tree, replay, translate, table, live, engine
                        the engine, ported from the box
    data, format, network, offline
                        reading the data: pieces, layout, R2, OPFS
  engine/
    cards.ts            52-card deck, shuffle, card formatting
    evaluator.ts        best-5-of-7 hand ranking + comparison
    game.ts             pure NLHE rules — no React, no side effects
    random.ts           a random bot (used by simulate)
    saved.ts            the match saved in localStorage between hands
    adapt.ts            maps engine state <-> the UI's GameState / BetAction
  components/
    layout.ts           the two stages (landscape, portrait): size and every
                        seat/bet/dealer/pot/board position
    LayoutContext.tsx   the stage in use, for the positioned components
    GameTable           picks the stage, scales it into the safe area
    PokerTable          rail + felt
    PlayerSeat          plate, hole cards, action label
    ActionPanel         chip bet sizing + action buttons
    DebugPanel          the Show cards toggle
    OfflineButton       Enable Offline (installed iPhone app)
    Card, CommunityCards, PotDisplay, ChipStack, DealerButton,
    HandResult
```

Portrait sizes are CSS overrides under `.stage--portrait` in each component's
stylesheet.

## The engine contract

`hooks/advance.ts` drives any bot with this shape (`bot/client.ts` in the
app; tests use a fake):

```ts
await bestMove(state)   // state: EngineState (see engine/game.ts)
                        // -> an Action { type, amount? } for state.toAct
isLiveSolve(state)      // the thinking bar shows at once
expectedMs(state)       // paces the thinking bar
warm(state)             // a street was dealt: prefetch
```

Engine actions are
`{ type: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' }`, where
`amount` (for bet/raise) is the *raise-to* total. `legalActions(state)` returns
exactly what's permitted for the player to act, including the legal bet/raise
band.
