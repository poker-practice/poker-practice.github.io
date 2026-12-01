// Fixed-size "stage" geometry. The whole stage is laid out in these design
// pixels and then scaled to fit the window (see GameTable), so every position
// here is absolute. There are two stages: a wide one for landscape windows
// (modelled on the CoinPoker 6-max table) and a tall one for portrait windows
// (phones held upright). GameTable picks one by the window's shape.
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
  height: 940,
  rail: { left: 68, top: 90, width: 1204, height: 684 },
  seat: [
    { x: 670, y: 845 },
    { x: 160, y: 655 },
    { x: 185, y: 255 },
    { x: 670, y: 172 },
    { x: 1155, y: 255 },
    { x: 1180, y: 655 },
  ],
  bet: [
    { x: 670, y: 628 },
    { x: 345, y: 595 },
    { x: 365, y: 285 },
    { x: 670, y: 245 },
    { x: 975, y: 285 },
    { x: 995, y: 595 },
  ],
  dealer: [
    { x: 545, y: 700 },
    { x: 258, y: 528 },
    { x: 300, y: 338 },
    { x: 808, y: 236 },
    { x: 1040, y: 338 },
    { x: 1082, y: 528 },
  ],
  potLabel: { x: 670, y: 300 },
  sidePots: { x: 670, y: 336 },
  // Five 92px cards + four 10px gaps = 500px, centered on x = 670.
  board: { x: 420, y: 434 },
  collectedPot: { x: 670, y: 552 },
  result: { x: 670, y: 612 },
};

// Sized for a phone held upright: its aspect matches the part of an iPhone
// 11's screen that Safari leaves visible (414x715), so it scales to ~0.54x
// there. The bottom ~290px is left clear for the action dock.
export const PORTRAIT: Layout = {
  kind: "portrait",
  width: 760,
  height: 1320,
  rail: { left: 52, top: 196, width: 656, height: 760 },
  seat: [
    { x: 380, y: 952 },
    { x: 98, y: 742 },
    { x: 98, y: 410 },
    { x: 380, y: 166 },
    { x: 662, y: 410 },
    { x: 662, y: 742 },
  ],
  // Seats 2 and 4 bet above the pot label, clear of the side-pots line.
  bet: [
    { x: 380, y: 730 },
    { x: 228, y: 700 },
    { x: 240, y: 360 },
    { x: 380, y: 290 },
    { x: 520, y: 360 },
    { x: 532, y: 700 },
  ],
  dealer: [
    { x: 245, y: 925 },
    { x: 205, y: 800 },
    { x: 200, y: 290 },
    { x: 500, y: 225 },
    { x: 560, y: 290 },
    { x: 555, y: 800 },
  ],
  potLabel: { x: 380, y: 392 },
  // The top of the side-pots block (portrait anchors it by its top edge, so
  // extra rows grow down toward the board, not into the pot label).
  sidePots: { x: 380, y: 416 },
  // Five 96px cards + four 8px gaps = 512px, centered on x = 380.
  board: { x: 124, y: 548 },
  collectedPot: { x: 380, y: 656 },
  // The bottom of the result box, just above the board (portrait anchors it
  // by its bottom edge, so extra lines grow up into the empty top of the
  // table). When the hand is over the pot label and bets there are gone;
  // below the board the result would cover the side seats.
  result: { x: 380, y: 470 },
};

export function at(p: Point): React.CSSProperties {
  return { left: p.x, top: p.y };
}
