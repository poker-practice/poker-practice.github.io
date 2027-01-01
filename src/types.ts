// The UI-facing game-state contract. The
// components render off these types; the adapter (engine/adapt.ts) maps the
// engine's internal state into this shape.

export interface Card {
  rank: number; // 2-14 (2=Two, ..., 14=Ace)
  suit: "h" | "d" | "c" | "s";
  label: string; // e.g. "As", "Td", "2c"
}

export type PlayerStatus = "active" | "all_in" | "folded" | "eliminated";

export interface Player {
  seat: number;
  name: string;
  chips: number;
  isHuman: boolean;
  status: PlayerStatus;
  holeCards: Card[];
  currentBet: number;
  totalBetThisHand: number;
  isDealer: boolean;
  handDescription?: string;
  // Seat label: the player's last action this street, if any.
  lastAction: SeatAction | null;
  // Lost at showdown without having to show, so the hand went into the muck.
  mucked: boolean;
  // Blind posted this hand, shown as a badge until the player acts.
  blind: "SB" | "BB" | null;
}

export type SeatAction = "fold" | "check" | "call" | "bet" | "raise" | "allin";

export interface SidePot {
  amount: number;
  eligibleSeats: number[];
}

export type Phase =
  | "waiting"
  | "preflop"
  | "flop"
  | "turn"
  | "river"
  | "showdown"
  | "hand_complete";

export type BetAction =
  | { type: "fold" }
  | { type: "check" }
  | { type: "call" }
  | { type: "raise"; amount: number };

export interface Winner {
  seat: number;
  // What the player gained in the hand: chips won, less chips put in.
  amountWon: number;
  // How: their hand ("Two Pair"), "opponents folded", or "54% equity" when the
  // human's fold ended the hand.
  handDescription: string;
}

export interface GameState {
  handNumber: number;
  phase: Phase;
  communityCards: Card[];
  players: Player[];
  pots: SidePot[];
  totalPot: number;
  dealerSeat: number;
  humanSeat: number;
  // True when the hands still in are shown: at a showdown, or when the human
  // folded with the others already all-in. On a fold-win (everyone else folded)
  // it's false, so the winner's hole cards stay concealed.
  showdown: boolean;
  // The players who came out of the hand ahead.
  winners: Winner[];
  // A showdown that left no one ahead: tied hands got back what they put in.
  splitPot: boolean;
  // The human's fold left no pot to win: every bet went back.
  betsReturned: boolean;
  actionOnSeat: number;
  humanCanAct: boolean;
  minRaiseAmount: number;
  maxRaiseAmount: number;
  canCheck: boolean;
  callAmount: number;
  // Set once the match is over: who won, or that the human busted.
  gameOverMessage: string | null;
}
