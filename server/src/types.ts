// Shared types for the match server.
import type { Army, Move, Piece, Side } from "../../reference/engine.js";

/** One piece on the server's board. `rank` is -1 for a player piece the server has not seen yet. */
export interface Cell extends Piece {
  /** Position in its army (0..15): the index the army commitment is built on. */
  idx: number;
  /** Revealed to the other side by a clash or a long move. For the player this means the server knows the rank. */
  seen: boolean;
}

export type Phase = "awaiting_start" | "playing" | "over" | "stalled";

export interface MatchState {
  token: string;
  address: string;
  playerRoot: string;
  playerLeaves: string[];
  botRoot: string;
  /** SECRET until the game is over. */
  bot: Army;
  botLeaves: string[];
  phase: Phase;
  matchId: number | null;
  deadline: number | null;
  board: (Cell | null)[];
  moves: Move[];
  /** A bot attack on a hidden player piece, waiting for the player's reveal. */
  pending: { from: number; to: number } | null;
  winner: 0 | Side;
  playerArmy: Army | null;
}

export interface Ev { type: string; [k: string]: unknown }
export interface Reveal { index: number; rank: number; salt: string }
export interface Outcome { events: Ev[]; pending: { from: number; to: number } | null; over: { winner: Side } | null; stalled?: boolean }

export interface Ctx {
  chainId: string;
  game: string;
  botKey: string;
  rng: () => number;
  /** Seconds since epoch. */
  now: () => number;
  /** Moves are refused this many seconds before the deadline, so the player can still settle. */
  settleMargin: number;
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}
