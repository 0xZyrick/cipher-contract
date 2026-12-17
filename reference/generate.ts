// Seeded random finished games, for tests and measurements.
import { ARMY, COLS, ENEMYCOMMAND, EXTRACTION, EXT_BAND, HQ, PIECES, RAILYARD, TOWER, apply, holdScore, legalMoves, missionEnd, onBackRow, raining, setup, startTile, type Army, type Game, type Move, type Side } from "./engine.js";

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
export function generate(seed: number, length: number, layout = 0, mission = 0): Game {
  for (let attempt = 0; attempt < 5000; attempt++) {
    const r = rng(seed * 10007 + attempt);
    const home = randomArmy(r, 1), away = randomArmy(r, 2);
    const b = setup(home, away, mission);
    const moves: Move[] = [];
    const control = [0, 0, 0];
    const st = { wrecked: 0 };
    const manhattan = (x: number, y: number) => Math.abs(Math.floor(x / COLS) - Math.floor(y / COLS)) + Math.abs((x % COLS) - (y % COLS));
    let side: Side = 1;
    while (moves.length < length + 200) {
      let legal = legalMoves(b, side, layout, raining(mission, moves.length));
      if (legal.length === 0) break;
      const filling = moves.length < length - 12;
      const quiet = legal.filter(([, t]) => !b[t]);
      if (filling && quiet.length) legal = quiet;
      else if (!filling && mission === RAILYARD && r() < 0.85) {
        // Rail yard: both sides make for the tower, and it is held more often than the HQ is taken
        const dist = (t: number) => Math.min(...TOWER.map((w) => Math.abs(Math.floor(t / COLS) - Math.floor(w / COLS)) + Math.abs((t % COLS) - (w % COLS))));
        const onto = legal.filter(([, t]) => TOWER.includes(t) && !b[t]);
        const closer = legal.filter(([f, t]) => dist(t) < dist(f));
        legal = onto.length ? onto : closer.length ? closer : legal;
      } else if (!filling && r() < 0.8) {
        const hq = b.findIndex((p) => p?.side !== side && p?.rank === HQ);
        const dist = (t: number) => Math.abs(Math.floor(t / COLS) - Math.floor(hq / COLS)) + Math.abs((t % COLS) - (hq % COLS));
        const win = legal.filter(([, t]) => t === hq);
        const closer = legal.filter(([f, t]) => dist(t) < dist(f));
        legal = win.length ? win : closer.length ? closer : legal;
      }
      const mv = legal[Math.floor(r() * legal.length)]!;
      moves.push(mv);
      const a = b[mv[0]]!, d = b[mv[1]]!;
      const captured = apply(b, mv);
      const held = mission === RAILYARD && !captured ? holdScore(b, side, control) : 0;
      if (held === 2) {
        if (moves.length < length) break;
        return { home, away, moves, winner: side, layout, mission, ending: "control" };
      }
      const end = !captured ? missionEnd(mission, b, mv, a, d, st) : { winner: 0 as const };
      if (end.winner) {
        if (moves.length < length) break;
        const ending = end.why === "Depots wrecked" ? "depots" : end.why === "The General reached the line" ? "band" : "vip";
        return { home, away, moves, winner: end.winner, layout, mission, ending };
      }
      side = (3 - side) as Side;
      if (captured || legalMoves(b, side, layout, raining(mission, moves.length)).length === 0) {
        if (moves.length < length) break;
        return { home, away, moves, winner: (3 - side) as Side, layout, mission, ending: captured ? "hq" : "pinned" };
      }
    }
  }
  throw new Error(`no game of length ${length} for seed ${seed}`);
}
