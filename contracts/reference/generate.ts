// Seeded random finished games, for tests and measurements.
import { ARMY, COLS, HQ, PIECES, apply, legalMoves, onBackRow, setup, startTile, type Army, type Game, type Move, type Side } from "./engine.js";

/** Seeded PRNG (mulberry32). */
export function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomArmy(r: () => number, side: Side): Army {
  const ranks = [...ARMY];
  const swap = (i: number, j: number) => ([ranks[i], ranks[j]] = [ranks[j]!, ranks[i]!]);
  for (let i = ranks.length - 1; i > 0; i--) swap(i, Math.floor(r() * (i + 1)));
  const back = [...Array(PIECES).keys()].filter((i) => onBackRow(side, startTile(side, i)));
  swap(ranks.indexOf(HQ), back[Math.floor(r() * back.length)]!);
  return { ranks, salts: ranks.map(() => "0x" + Math.floor(r() * 2 ** 48).toString(16)) };
}

/**
 * A legal finished game of roughly `length` moves: quiet random moves first, then each side drives at the
 * enemy HQ. Retries with a new seed if it ends early or stalls.
 */
export function generate(seed: number, length: number): Game {
  for (let attempt = 0; attempt < 5000; attempt++) {
    const r = rng(seed * 10007 + attempt);
    const home = randomArmy(r, 1), away = randomArmy(r, 2);
    const b = setup(home, away);
    const moves: Move[] = [];
    let side: Side = 1;
    while (moves.length < length + 200) {
      let legal = legalMoves(b, side);
      if (legal.length === 0) break;
      const filling = moves.length < length - 12;
      const quiet = legal.filter(([, t]) => !b[t]);
      if (filling && quiet.length) legal = quiet;
      else if (!filling && r() < 0.8) {
        const hq = b.findIndex((p) => p?.side !== side && p?.rank === HQ);
        const dist = (t: number) => Math.abs(Math.floor(t / COLS) - Math.floor(hq / COLS)) + Math.abs((t % COLS) - (hq % COLS));
        const win = legal.filter(([, t]) => t === hq);
        const closer = legal.filter(([f, t]) => dist(t) < dist(f));
        legal = win.length ? win : closer.length ? closer : legal;
      }
      const mv = legal[Math.floor(r() * legal.length)]!;
      moves.push(mv);
      const captured = apply(b, mv);
      side = (3 - side) as Side;
      if (captured || legalMoves(b, side).length === 0) {
        if (moves.length < length) break;
        return { home, away, moves, winner: (3 - side) as Side };
      }
    }
  }
  throw new Error(`no game of length ${length} for seed ${seed}`);
}
