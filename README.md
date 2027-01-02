# Poker Practice

A single-table, 6-handed **No-Limit Texas Hold'em** game in the browser
(React 19 + TypeScript 7 + Vite 8). You take the bottom seat; the other five
are bots. Play it at **https://poker-practice.github.io/**.

The table UI and rules engine come from the `6-max-poker-ai-engine` project,
and so do the bots: they play that project's trained **6-max CFR strategy**
(release `strategy-v1`, card groups `g200`), entirely in the browser. On the
river, with up to four players in the pot, the bots solve their decisions on
the spot (a WebAssembly solver), and on the turn too when it's just one bot and
you. See [How the bots work](#how-the-bots-work).

- **Bet sizing** with chips: a row of $1/$5/$25/$100 chips that add to the bet
  over a row that take chips off. The bet starts at the minimum raise; the
  first chip that reaches a limit stops the bet there (all-in, or back to the
  minimum), and larger chips are dimmed.
- **Bots' moves show as they come in**. A bot that takes a moment gets a
  thinking bar under its seat (half empty after 5 seconds; it halves its speed
  at every halfway point, so it never runs out). Each seat's tab
  (CALL / RAISE / FOLD ...) shows what that player did this street.
- **No connection**: if the bots can't get their data, a red banner says why,
  with **Retry**. With [offline mode](#offline-mode) on, they don't need it.
- **Minimum thinking time** (in Settings, 0 seconds unless you change it):
  each bot takes at least that long to act, and the table holds for a second
  before each new card and before a showdown, so you can follow the hand.
- **Folding ends the hand**: the bots don't play it out without you. The
  players still in take back that street's bets and split the rest of the pot by
  their equity, and you can deal the next hand. When the split takes a moment to
  work out (before the flop), the table says so. See [Rules](#rules--setup).
- **Live solving**: on the river, with up to four players in the pot, the bots
  work out their decisions on the spot; on the flop and turn too, when it's just
  you and one bot. A turn decision takes a few seconds, and so can a river with
  four players.
- **Auto-rebuy** (in Settings, off unless you turn it on): anyone who busts,
  you included, rebuys for a full $200 before the next hand, and the first
  player to reach $1,200 wins. Off, the match is a freezeout. See
  [Rules](#rules--setup).
- **Settings** (the gear, top-right): offline mode, the bots' minimum
  thinking time, auto-rebuy and the daily streak.
  Next to the gear, offline mode shows the download's progress, then a green
  circle once the data is saved.
- **One tab at a time**: the tab you opened last plays. The one it took over
  from says *Poker is open in another tab*, with **Play here**, and takes over
  by itself when the playing tab closes.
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
- **When you fold** with two or more players still in, the hand ends there. They
  get back what they bet on that street, called or not (before the flop, the
  blinds too). The rest of the pot is the chips from the earlier streets and
  everything that folded players put in. They split it by their **equity**, in
  whole dollars: how often each hand would win, over every way the rest of the
  board could come. As in any equity calculator, folded cards count as unknown.
  As ever, a player who was all-in for less can win only as much from each of the
  others as they put in. No one shows their cards, unless they were all-in with
  nothing left to decide. If your fold ends the betting on the river, the rest of
  the pot goes to showdown. If it leaves one player, they take the pot, as ever.
- **Button** rotates each hand; blinds are posted by the next live seats (with
  the heads-up small-blind-on-the-button rule once the table shrinks).
- **Freezeout** (the default): a bot that busts is out. The game ends when
  **you** bust or when one player holds every chip — hit **New Game** to
  re-seat everyone.
- **Rebuys** (Settings → Auto-rebuy): a player who busts, you included, rebuys
  for a full 200 before the next hand, so busting doesn't end the game and the
  chips in play grow. The first player to reach **1,200** wins; if two get
  there in the same hand, the one with more does (level, they play on). The
  setting counts at each deal and as each hand ends, so it can change during a
  match: turned on, players already out rebuy for the next hand; turned off,
  the chips added stay in play and 1,200 still wins.
- **Short all-ins**: an all-in raise smaller than a full raise doesn't reopen
  the betting to players who already acted (they may only call or fold), unless
  several short all-ins add up to a full raise.
- **Split pots**: odd chips go to the first winner left of the button.
- **Chips no one matched** go back to the player who bet them when the betting
  ends, as a dealer hands back an uncalled bet. The side pots shown are only
  the chips already gathered into the middle.
- **Results** list each player who came out of the hand ahead, with what they
  gained (chips won, less chips put in) and how: their hand, or their equity if
  your fold ended it (their part of the whole pot, side pots included). A
  showdown that leaves no one ahead says **Split pot**, and a fold that leaves no
  pot to split says **Bets returned**.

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
3. **River solve**: when up to four players saw the river, you among them,
   everyone's range (as the strategy would have played the hand) goes to a DCFR
   solve of the river (`solver/`, Rust compiled to WebAssembly). On a laptop it
   takes about 0.05 s with two players (400 iterations), 0.3 s with three and 2 to
   5 s with four (200 iterations). With three or more, the bots in the pot share
   one solve, in which the players can bet half the pot, raise by the pot, or go
   all-in for up to ten times the pot; if you bet something else, that is added
   and solved anew. The solver takes up to six players, but five take it most of a
   minute, so with more than four the bots play the river from the strategy.
4. **Turn solve**, when the bot and you are the only two players since the turn
   began: the same from the turn on, 150 iterations over the rest of the hand
   with every river card. The bot can bet 33%, 75% or 150% of the pot or go
   all-in, the sizes its strategy has on the turn; what you bet is solved as you
   bet it, whatever the size. On a laptop a decision takes about 3 s with a full
   table and 8 s with two players left, who play far more hands. The river is
   then solved from the ranges the turn's solve leads to.
5. **Flop solve**, when the bot and you are the only two players since the flop:
   the same on the flop, 240 iterations over the flop's betting
   (33%, 75% or 150% of the pot, raises of a pot, all-in). Instead of playing
   out the turn and river, the solver asks a small neural net
   (`solver/nets/flop.bin`, 4.7 MB) what every hand is worth when the turn card
   comes. It learned that from
   [GTOpen's leaf values](https://huggingface.co/datasets/GTOpen/gtopen-leaf-values)
   (CC BY 4.0). A decision takes about a second. With more than 45 times the pot
   left to bet, more than the net has seen, the strategy plays the flop.

The strategy (34 GB) and card-group tables (7.7 GB) can't ship with the app.
They are cut into small zstd pieces, packed into content-named files in a
Cloudflare R2 bucket, and served by a small Cloudflare Worker (`worker/`). A
decision fetches just the few pieces it needs (and the browser keeps them).

The TypeScript engine is checked against the box's engine (`sixmax serve`)
on a corpus of 5,300 spots (`tools/parity/`): table decisions match exactly.
River solves (a faster solver than the box's) have the same bets and ranges,
play all but 0.4% of the moves the same way, and are as close to the best play.
The solver's own tests check what each line is worth against the rules engine,
with up to six players on the river, and how little a perfect opponent could win
from a turn or river solve.

### Offline mode

**Settings → Offline mode** downloads every piece (1.9 GB) into the browser's
private storage (OPFS), checking each 8 MB chunk's SHA-256, so the bots play
without the internet and without waiting on the network. Any browser that
can keep the files offers it (Chrome and Safari, the installed iPhone app
too; a private window can't). A download resumes where it stopped (by itself
after a dropped connection); the app keeps working meanwhile. While offline
mode is on, a service worker (`dist/sw.js`) keeps the app itself available.
Turning it off (it asks first) deletes the files and the service worker. If
the browser removes the files, offline mode shows as off.

**One tab at a time** (`src/tabLock.ts`): a browser lets one tab at a time
open the files, and two tabs would overwrite each other's saved match. The
playing tab holds a Web Lock, and a tab takes it as it opens: the newest tab
plays. (Chrome on iOS loads the app in a hidden page while you type its
address, and that copy can end up holding the lock out of sight; a tab that
waited for it could wait forever.) The tab it was taken from waits for it
(taking over when the playing tab closes) or takes it back with **Play
here**. The bot worker that has the files open holds a second lock, so the
next tab's worker opens them as soon as the old one lets go (meanwhile it
plays from the network).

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

A trial export of some tables (table keys after the output folder) leaves
`data-version.ts` alone and prints the manifest's name; build with
`VITE_MANIFEST=<that name>` to use it. Every table but `6p-s140` and
`6p-s200` comes to 0.6 GB, under the ~0.9 GB that Playwright's WebKit
allows, for testing offline mode with the Safari engine
(`npx playwright install --with-deps webkit`). Those two are the depths of
a 100bb match, so test from a shorter one.

## Running locally

```sh
npm install
npm run dev        # or: ./run-local.sh
```

Building the live solver needs Rust (`solver/rust-toolchain.toml` pins the
version and the `wasm32-unknown-unknown` target; `npm run dev`,
`npm run build` and `npm test` build it first).

- `npm run build` type-checks and builds into `dist/`.
- `npm test` runs the unit tests (vitest); `npm run test:solver` the solver's
  Rust tests.
- `npm run simulate [hands]` plays thousands of hands of each format
  (freezeout and rebuys) with every seat on the random bot, checking that no
  chips are made or lost, no stack goes negative, every hand finishes, no chips
  no one matched are left in the pot, each hand's winners are exactly the
  players who came out ahead, no one wins more than they matched, a fold that
  ends the hand gives the others that street's bets back, and a match ends just
  when it should. Some of the hands the first seat folds end there, as yours do;
  the rest are played out.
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
solver/                 the live solver (Rust → WebAssembly) and its flop net
worker/                 the Cloudflare Worker serving the bots' data
tools/
  raw/, export/         unpack, export, verify and upload the data
  parity/               the box's answers, and the check against them
  dev-files-server.ts   the Worker's protocol from a local export
  service-worker.js     template for dist/sw.js (see vite.config.ts)
src/
  main.tsx              entry — claims the tab, mounts <App>
  App.tsx               the game, or "open in another tab"
  Game.tsx              wires the useGameState hook to <GameTable> and Settings
  tabLock.ts            one tab at a time (Web Locks)
  serviceWorker.ts      the service worker, on while offline mode is
  App.css               global reset, fonts, touch behavior
  types.ts              UI-facing GameState/Player/Card/BetAction contract
  hooks/
    useGameState.ts     holds engine state; runs the bots, the thinking bar
                        and the error banner
    advance.ts          plays the bots' moves and streets to your next turn,
                        and ends the hand once you fold
  bot/                  the CFR bots (see How the bots work)
    client.ts           the page's side: bestMove, offline calls,
                        shutdown (another tab took over)
    bot.worker.ts       the worker: engine, solver, data, offline download
    tree, replay, translate, table, live, engine
                        the engine, ported from the box
    data, format, network, offline
                        reading the data: pieces, layout, R2, OPFS
  settings/
    store.ts            the player's settings (localStorage)
    sections.ts         the Settings page's sections
    SettingsPage        the page (#settings), over the table
    OfflineSection      offline mode: the switch, progress, turning it off
    BotsSection         the bots' minimum thinking time
    MatchSection        auto-rebuy, or a freezeout
    StreakSection       your streak; the longest one; showing it during
                        the game
    useOffline.tsx      offline mode's state (shared), wake lock, service worker
    eta.ts              the download's time left
  streak/
    streak.ts           the daily streak's rules: a finished hand counts the
                        day, two missed days are forgiven, the 16 flames
    store.ts            the streak and the longest one, saved in localStorage
                        (`streak`: {count, last, longest}), one record per
                        device and browser
    useStreak.ts        the streak today (changing at local midnight), and
                        the flame and message after the day's first hand
  engine/
    cards.ts            52-card deck, shuffle, card formatting
    evaluator.ts        best-5-of-7 hand ranking + comparison
    equity.ts           each hand's exact share of the pots, for a hand that
                        ends when you fold
    game.ts             pure NLHE rules — no React, no side effects
    endHandClient.ts    ending a hand in a worker (endHand.worker.ts), when
                        its split would hold up the page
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
    SettingsCorner      the gear and offline mode's indicator (top-right)
    Streak              after the day's first hand, from day 3: the streak's
                        flame (bottom-left) and "N Day Streak!", a few seconds
    OtherTab            "Poker is open in another tab", Play here
    ConfirmDialog, icons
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
warm(state)             // a street was dealt: prefetch
```

Engine actions are
`{ type: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' }`, where
`amount` (for bet/raise) is the *raise-to* total. `legalActions(state)` returns
exactly what's permitted for the player to act, including the legal bet/raise
band.
