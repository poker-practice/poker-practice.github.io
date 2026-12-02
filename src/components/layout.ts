// Fixed-size "stage" geometry. The whole stage is laid out in these design
// pixels and then scaled to fit the window (see GameTable), so every position
// here is absolute. There are two stages: a wide one for landscape windows
// (modelled on the CoinPoker 6-max table) and a tall one for portrait windows
// (phones held upright). GameTable picks one by the window's shape.
//
// Each stage starts at its highest content, seat 3's hole cards (y = 0), and
// GameTable pins it to the top of the window, level with the Show cards
// button, so there's no empty band above the table.
//
// Seats run clockwise from the human at bottom-center in both, matching the
// engine's seat order (action passes to seat i+1):
//
//            3
//      2           4
//
//      1           5
//            0

export interface Point {
  x: number;
  y: number;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Layout {
  kind: "landscape" | "portrait";
  width: number;
  height: number;
  // The table's rail (the felt is inset inside it).
  rail: Box;
  // Center of each seat's name/stack plate.
  seat: Point[];
  // Where each seat's current-street bet sits on the felt.
  bet: Point[];
  // Where the dealer button sits when that seat has the button.
  dealer: Point[];
  potLabel: Point;
  sidePots: Point;
  // The board's vertical center and the left edge of its first card, so the
  // flop doesn't shift when the turn and river arrive.
  board: Point;
  collectedPot: Point;
  result: Point;
}

export const LANDSCAPE: Layout = {
  kind: "landscape",
  width: 1340,
  height: 896,
  rail: { left: 68, top: 46, width: 1204, height: 684 },
  seat: [
    { x: 670, y: 801 },
    { x: 160, y: 611 },
    { x: 185, y: 211 },
    { x: 670, y: 128 },
    { x: 1155, y: 211 },
    { x: 1180, y: 611 },
  ],
  // Seat 3's bet sits low enough to clear the thinking bar under its plate
  // (bar 172-179, chip from 187). The pot label and side pots sit below it,
  // just above the board.
  bet: [
    { x: 670, y: 584 },
    { x: 345, y: 551 },
    { x: 365, y: 241 },
    { x: 670, y: 217 },
    { x: 975, y: 241 },
    { x: 995, y: 551 },
  ],
  dealer: [
    { x: 545, y: 656 },
    { x: 258, y: 484 },
    { x: 300, y: 294 },
    { x: 808, y: 192 },
    { x: 1040, y: 294 },
    { x: 1082, y: 484 },
  ],
  potLabel: { x: 670, y: 272 },
  sidePots: { x: 670, y: 308 },
  // Five 92px cards + four 10px gaps = 500px, centered on x = 670.
  board: { x: 420, y: 390 },
  collectedPot: { x: 670, y: 508 },
  result: { x: 670, y: 568 },
};

// Sized for a phone held upright: at the width of an iPhone 11 (414px) it
// scales to ~0.54x and fits the part of the screen Safari leaves visible
// (414x715). The bottom ~290px is left clear for the action dock.
export const PORTRAIT: Layout = {
  kind: "portrait",
  width: 760,
  height: 1278,
  rail: { left: 52, top: 154, width: 656, height: 760 },
  seat: [
    { x: 380, y: 910 },
    { x: 98, y: 700 },
    { x: 98, y: 368 },
    { x: 380, y: 124 },
    { x: 662, y: 368 },
    { x: 662, y: 700 },
  ],
  // Your bet sits just above your cards, clear of the pot's chips under the
  // board. Seats 1 and 5 bet far enough in that even a $1,200 stack (105px
  // wide) clears their plates. Seats 2 and 4 bet above the pot label, clear of
  // the side-pots line.
  bet: [
    { x: 380, y: 700 },
    { x: 250, y: 658 },
    { x: 240, y: 318 },
    { x: 380, y: 248 },
    { x: 520, y: 318 },
    { x: 510, y: 658 },
  ],
  dealer: [
    { x: 245, y: 883 },
    { x: 205, y: 758 },
    { x: 200, y: 248 },
    { x: 500, y: 183 },
    { x: 560, y: 248 },
    { x: 555, y: 758 },
  ],
  potLabel: { x: 380, y: 350 },
  // The top of the side-pots block (portrait anchors it by its top edge, so
  // extra rows grow down toward the board, not into the pot label).
  sidePots: { x: 380, y: 374 },
  // Five 84px cards + four 8px gaps = 452px, centered on x = 380.
  board: { x: 154, y: 506 },
  collectedPot: { x: 380, y: 614 },
  // The bottom of the result box, just above the board (portrait anchors it
  // by its bottom edge, so extra lines grow up into the empty top of the
  // table). When the hand is over the pot label and bets there are gone;
  // below the board the result would cover the side seats.
  result: { x: 380, y: 428 },
};

export function at(p: Point): React.CSSProperties {
  return { left: p.x, top: p.y };
}
