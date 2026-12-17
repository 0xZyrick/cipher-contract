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
  /** Signed with the bot army. Absent on matches saved before layouts: all zero / false. */
  layout?: number;
  ranked?: boolean;
  botId?: number;
  /** Which mission's rules apply (0 Coastline, 1 Rail yard, 2 Enemy command, 3 Extraction, 4 Night storm). Absent on older matches: Coastline. */
  mission?: number;
  /** Extraction: the index of the player's first General, claimed at the start and checked when the army is revealed. */
  vip?: number;
  /** Enemy command: depots wrecked so far. */
  wrecked?: number;
  /** Rail yard Control points, indexed by side (index 0 unused). */
  control?: number[];
}

export interface Ev { type: string; [k: string]: unknown }
export interface Reveal { index: number; rank: number; salt: string }
export interface Outcome { events: Ev[]; pending: { from: number; to: number } | null; over: { winner: Side; reason?: string } | null; stalled?: boolean }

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
