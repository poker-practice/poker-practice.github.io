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
  // Where the table ends: the part of the stage above this line is what
  // stretch() spreads out to fill a taller window (below it in portrait is
  // the action dock, which stays the same size).
  tableBottom: number;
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
  bet: [
    { x: 670, y: 584 },
    { x: 345, y: 551 },
    { x: 365, y: 241 },
    { x: 670, y: 201 },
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
  potLabel: { x: 670, y: 256 },
  sidePots: { x: 670, y: 292 },
  // Five 92px cards + four 10px gaps = 500px, centered on x = 670.
  board: { x: 420, y: 390 },
  collectedPot: { x: 670, y: 508 },
  result: { x: 670, y: 568 },
  // The dock sits beside your seat, so the whole stage stretches.
  tableBottom: 896,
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
  // Seats 2 and 4 bet above the pot label, clear of the side-pots line.
  bet: [
    { x: 380, y: 680 },
    { x: 228, y: 658 },
    { x: 240, y: 318 },
    { x: 380, y: 248 },
    { x: 520, y: 318 },
    { x: 532, y: 658 },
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
  // Five 96px cards + four 8px gaps = 512px, centered on x = 380.
  board: { x: 124, y: 506 },
  collectedPot: { x: 380, y: 614 },
  // The bottom of the result box, just above the board (portrait anchors it
  // by its bottom edge, so extra lines grow up into the empty top of the
  // table). When the hand is over the pot label and bets there are gone;
  // below the board the result would cover the side seats.
  result: { x: 380, y: 428 },
  // The bottom of your name plate; the action dock is below.
  tableBottom: 952,
};

// The most a layout is stretched in either direction. Past this the oval
// gets lanky, so any remaining space is left empty.
export const MAX_STRETCH = 1.3;

// Where stretching pivots: the top seat's anchor and the leftmost seat's.
// Everything between those and the far side spreads out; the top seat's
// cards and the side seats' plates keep their distance from the stage edges,
// so the table still starts right at the top.
function pivot(base: Layout): Point {
  return { x: Math.min(...base.seat.map((s) => s.x)), y: base.seat[3].y };
}

// How far the stretchable span of `base` reaches, in design pixels: room
// added to the stage is shared out over these lengths.
export function stretchSpan(base: Layout): { w: number; h: number } {
  const o = pivot(base);
  return { w: base.width - 2 * o.x, h: base.tableBottom - o.y };
}

// A copy of `base` stretched to fill spare room: `fx` widens the table about
// its center line, `fy` lengthens it downward. Seats, bets and labels spread
// apart but keep their size, so nothing that was clear of something else can
// come to overlap it. The board keeps its size and stays centered.
export function stretch(base: Layout, fx: number, fy: number): Layout {
  if (fx === 1 && fy === 1) return base;
  const o = pivot(base);
  const span = stretchSpan(base);
  const x = (v: number) => o.x + (v - o.x) * fx;
  const y = (v: number) => o.y + (v - o.y) * fy;
  const p = (pt: Point): Point => ({ x: x(pt.x), y: y(pt.y) });
  const width = base.width + span.w * (fx - 1);
  const { rail } = base;
  return {
    ...base,
    width,
    height: base.height + span.h * (fy - 1),
    rail: {
      left: x(rail.left),
      top: y(rail.top),
      width: rail.width * fx,
      height: rail.height * fy,
    },
    seat: base.seat.map(p),
    bet: base.bet.map(p),
    dealer: base.dealer.map(p),
    potLabel: p(base.potLabel),
    sidePots: p(base.sidePots),
    // Its x is the first card's left edge, the same distance left of center.
    board: { x: base.board.x + (width - base.width) / 2, y: y(base.board.y) },
    collectedPot: p(base.collectedPot),
    result: p(base.result),
    tableBottom: y(base.tableBottom),
  };
}

export function at(p: Point): React.CSSProperties {
  return { left: p.x, top: p.y };
}
