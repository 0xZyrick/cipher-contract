// The bot: a port of the front end's enemy AI (src/game/ai.ts). It acts only on what it has seen:
// a player piece is only read when `seen` is true, and the server never holds the rest.
import { BOMB, GENERAL, HQ, MARSHAL, MINER, SCOUT, SPY, COLS, legalMoves, type Board, type Move } from "../../reference/engine.js";
import type { Cell } from "./types.js";

interface Weights { jitter: number; advance: number; knownGood: number; knownBad: number; scoutProbe: number; caution: number; unknown: number }
export const PROFILES = {
  garrison: { jitter: 3, advance: 1.5, knownGood: 20, knownBad: 20, scoutProbe: 6, caution: 5, unknown: 2 },
  fortress: { jitter: 1, advance: 0.8, knownGood: 20, knownBad: 24, scoutProbe: 4, caution: 9, unknown: 1 },
  blitz: { jitter: 2, advance: 2.4, knownGood: 22, knownBad: 14, scoutProbe: 8, caution: 2, unknown: 2.5 },
  shadow: { jitter: 2, advance: 1.2, knownGood: 20, knownBad: 18, scoutProbe: 7, caution: 3, unknown: 4 },
} satisfies Record<string, Weights>;
export type Profile = keyof typeof PROFILES;

const value = (r: number) => (r === HQ || r === BOMB ? 0 : r);
const row = (i: number) => Math.floor(i / COLS);

/** The bot is side 2. Returns its best move, or null if it has none. */
export function think(board: (Cell | null)[], rng: () => number, profile: Profile = "garrison", layout = 0, grounded = false): Move | null {
  const P = PROFILES[profile];
  let best: Move | null = null;
  let score = -Infinity;
  for (const [from, to] of legalMoves(board as Board, 2, layout, grounded)) {
    const p = board[from]!;
    const q = board[to];
    let sc = rng() * P.jitter + (row(to) - row(from)) * P.advance;
    if (q) {
      if (q.seen) {
        const wins =
          q.rank === HQ ||
          (q.rank === BOMB ? p.rank === MINER : p.rank === SPY && (q.rank === MARSHAL || q.rank === GENERAL)) ||
          value(p.rank) > value(q.rank);
        sc += wins ? P.knownGood : -P.knownBad;
      } else {
        sc += p.rank === SCOUT ? P.scoutProbe : p.rank === MARSHAL || p.rank === SPY ? -P.caution : P.unknown;
      }
    }
    if (sc > score) { score = sc; best = [from, to]; }
  }
  return best;
}
