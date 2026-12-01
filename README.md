# Poker Practice

A single-table, 6-handed **No-Limit Texas Hold'em** game in the browser
(React 19 + TypeScript 7 + Vite 8). You take the bottom seat; the other five
are bots. Play it at **https://poker-practice.github.io/**.

The table UI and rules engine come from the `6-max-poker-ai-engine` project.
To start with, the bots play **uniformly random legal moves**
(`src/engine/random.ts`); the engine is one swappable module, so a stronger
bot can replace it without touching the UI.

- **Bet sizing** with chips: a row of $1/$5/$25/$100 chips that add to the bet
  over a row that take chips off. The bet starts at the minimum raise; the
  first chip that reaches a limit stops the bet there (all-in, or back to the
  minimum), and larger chips are dimmed.
- **Bots act instantly**: after you act, the table jumps to your next decision
  (or the hand's result). Each seat's tab (CALL / RAISE / FOLD ...) shows what
  that player did this street.
- **Stacks survive a refresh**: the match (stacks, button, hand count) is saved
  in the browser between hands; a hand in progress is dealt again.
- **Show cards** (top-left toggle, remembered): every bot's hole cards face up,
  folded ones dimmed in place.

## Phones and tablets

- **Portrait table**: whenever the window is taller than it is wide (a phone or
  tablet held upright), the game uses a tall table laid out for it, with the
  action buttons along the bottom. Wider windows get the classic wide table.
- **Fills the screen**: the table sits at the top of the window and stretches
  (up to 1.3×) into any spare room — longer on a tall phone, wider on a wide
  monitor — with the seats spreading out rather than getting bigger.
- **Your folded cards** stay on the table, dimmed, on touch screens (on a
  desktop they reappear while you hover your seat).
- **Install it**: in Safari, Share → *Add to Home Screen* (Android Chrome:
  *Install app* / *Add to Home screen*). It then opens full-screen, without the
  browser's bars. There's no offline mode: it loads the latest version each
  time it opens. iOS keeps the installed app's saved match separate from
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

## Running locally

```sh
npm install
npm run dev        # or: ./run-local.sh
```

- `npm run build` type-checks and builds into `dist/`.
- `npm run simulate [hands]` plays thousands of hands with every seat on the
  random bot, checking that no chips are made or lost, no stack goes negative
  and every hand finishes.
- `npm run icons` re-renders the app icons (`public/apple-touch-icon.png`,
  `public/icons/*.png`) from `scripts/icon.svg` with headless Chrome
  (`CHROME=/path/to/chrome` to use another binary). `public/favicon.svg` is the
  same art with rounded corners.

## Deployment

Every push to `main` runs `.github/workflows/deploy.yml`: install, simulate,
build, and publish `dist/` to GitHub Pages (the repo's Pages source is
"GitHub Actions"). It's an organization site served from the root, so Vite's
default `base` (`/`) is right. A new deploy can take a few minutes to show up.

## Project layout

```
index.html              page shell: viewport, install tags, fonts
public/                 manifest.webmanifest, favicon, app icons
scripts/
  simulate.ts           headless random-bot sanity check
  icon.svg              app icon art; render-icons.sh renders the PNGs
src/
  main.tsx              entry — mounts <App>
  App.tsx               wires the useGameState hook to <GameTable>
  App.css               global reset, fonts, touch behavior
  types.ts              UI-facing GameState/Player/Card/BetAction contract
  hooks/
    useGameState.ts     holds engine state; runs the bots (async) + streets
                        to the next human decision
  engine/
    cards.ts            52-card deck, shuffle, card formatting
    evaluator.ts        best-5-of-7 hand ranking + comparison
    game.ts             pure NLHE rules — no React, no side effects
    random.ts           the bots — bestMove(state): a uniform-random legal move
    saved.ts            the match saved in localStorage between hands
    adapt.ts            maps engine state <-> the UI's GameState / BetAction
  components/
    layout.ts           the two stages (landscape, portrait): size and every
                        seat/bet/dealer/pot/board position; stretch() fits
                        one to spare room
    LayoutContext.tsx   the stage in use, for the positioned components
    GameTable           picks the stage, scales and stretches it into the
                        safe area
    PokerTable          rail + felt
    PlayerSeat          plate, hole cards, action label
    ActionPanel         chip bet sizing + action buttons
    DebugPanel          the Show cards toggle
    Card, CommunityCards, PotDisplay, ChipStack, DealerButton,
    HandResult
```

Portrait sizes are CSS overrides under `.stage--portrait` in each component's
stylesheet.

## The engine contract

`hooks/useGameState.ts` imports `bestMove` from exactly one engine file. To plug
in a different engine, change that one line:

```ts
import { bestMove } from "../engine/random";
```

```ts
await bestMove(state)   // state: EngineState (see engine/game.ts)
                        // -> an Action { type, amount? } for state.toAct
```

The hook `await`s each move, so both synchronous engines (like `random.ts`)
and async ones work. Engine actions are
`{ type: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' }`, where
`amount` (for bet/raise) is the *raise-to* total. `legalActions(state)` returns
exactly what's permitted for the player to act, including the legal bet/raise
band — a bot need only choose among those.
