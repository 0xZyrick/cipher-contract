// TypeScript mirror of contracts/src/rules.cairo, the rules for the app and the bot.
import { hash } from "starknet";

export const HQ = 0, SPY = 1, SCOUT = 2, MINER = 3, GENERAL = 8, MARSHAL = 10, BOMB = 11;
export const COLS = 8, ROWS = 6, TILES = COLS * ROWS, PIECES = 16;
/** Blocked tiles per board layout. Same as `hazard` in rules.cairo. */
export const LAYOUTS: ReadonlySet<number>[] = [
  new Set([16, 23, 24, 31]),         // 0 Flanks: the original board
  new Set([18, 29]),                 // 1 Coastline lakes
  new Set([19, 20, 27, 28]),         // 2 Centre
  new Set([17, 22, 25, 30]),         // 3 Narrows
  new Set([16, 18, 21, 26, 29, 31]), // 4 Gauntlet, the hardest
];
/** Missions played onchain, numbered as the front end's MissionId list. */
export const COASTLINE = 0, NIGHTSTORM = 4;
/** Night storm: it rains on rounds 2 and 3 of every 4 (a round is one move each), so on move n (from 0) when n % 8 >= 4. */
export const raining = (mission: number, moveIndex: number) => mission === NIGHTSTORM && moveIndex % 8 >= 4;
/** 1 HQ, 1 Spy, 4 Scouts, 3 Miners, 3 Generals, 1 Marshal, 3 Bombs. */
export const ARMY = [HQ, SPY, SCOUT, SCOUT, SCOUT, SCOUT, MINER, MINER, MINER, GENERAL, GENERAL, GENERAL, MARSHAL, BOMB, BOMB, BOMB];
/** Side 1 (the player) moves first. */
export type Side = 1 | 2;
/** Army piece i starts on this tile. */
export const startTile = (side: Side, i: number) => (side === 1 ? TILES - PIECES + i : i);
export const onBackRow = (side: Side, tile: number) => (side === 1 ? tile >= TILES - COLS : tile < COLS);

export interface Army { ranks: number[]; salts: string[] }
export type Move = [from: number, to: number];
export interface Game { home: Army; away: Army; moves: Move[]; winner: Side; layout: number; mission: number; ending?: "hq" | "control" | "pinned" | "depots" | "band" | "vip" }
/** `depot`: an Enemy command depot Scout, which never moves. `vip`: the Extraction General the player must bring to the line. */
export interface Piece { side: Side; rank: number; kills: number; depot?: boolean; vip?: boolean }
export type Board = (Piece | null)[];

export const poseidon = (xs: (string | number | bigint)[]) => hash.computePoseidonHashOnElements(xs);
export const armyRoot = (a: Army) => poseidon(a.ranks.map((r, i) => poseidon([i, r, a.salts[i]!])));

export function pack(moves: Move[]): string[] {
  const words: bigint[] = [];
  moves.forEach(([f, t], i) => {
    words[Math.floor(i / 10)] = (words[Math.floor(i / 10)] ?? 0n) | (BigInt(f * 64 + t) << BigInt((i % 10) * 12));
  });
  return words.map((w) => "0x" + w.toString(16));
}

/** A Spy that attacks a Marshal or a General wins. */
export const spyStrike = (attacker: number, defender: number) =>
  attacker === SPY && (defender === MARSHAL || defender === GENERAL);
export const movable = (r: number) => r !== HQ && r !== BOMB;

export function setup(home: Army, away: Army, mission = 0): Board {
  const b: Board = Array(TILES).fill(null);
  for (let i = 0; i < PIECES; i++) {
    b[startTile(1, i)] = { side: 1, rank: home.ranks[i]!, kills: 0 };
    b[startTile(2, i)] = { side: 2, rank: away.ranks[i]!, kills: 0 };
  }
  if (mission === ENEMYCOMMAND) for (const i of depotIndices(away.ranks)) b[startTile(2, i)]!.depot = true;
  if (mission === EXTRACTION) { const v = vipIndex(home.ranks); if (v >= 0) b[startTile(1, v)]!.vip = true; }
  return b;
}

const STRAIGHT = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const DIAGONAL = [[1, 1], [-1, 1], [1, -1], [-1, -1]] as const;

/** `grounded`: rain is falling, so a Scout moves one step like everyone else. */
export function legalMoves(b: Board, side: Side, layout = 0, grounded = false): Move[] {
  const blocked = LAYOUTS[layout]!;
  const out: Move[] = [];
  b.forEach((p, from) => {
    if (!p || p.side !== side || !movable(p.rank) || p.depot) return;
    const directions = p.rank === SCOUT && p.kills >= 2 ? [...STRAIGHT, ...DIAGONAL] : STRAIGHT;
    for (const [dr, dc] of directions) {
      let r = Math.floor(from / COLS), c = from % COLS;
      for (;;) {
        r += dr; c += dc;
        const to = r * COLS + c;
        if (r < 0 || r >= ROWS || c < 0 || c >= COLS || blocked.has(to)) break;
        if (b[to]?.side === side) break;
        out.push([from, to]);
        if (b[to] || p.rank !== SCOUT || grounded) break;
      }
    }
  });
  return out;
}

/** Applies a legal move to the board in place; returns true if it captured the HQ. */
export function apply(b: Board, [from, to]: Move): boolean {
  const a = b[from]!, d = b[to];
  b[from] = null;
  if (!d) { b[to] = a; return false; }
  let result: "attacker" | "defender" | "both" = "attacker";
  if (d.rank === BOMB) result = a.rank === MINER ? "attacker" : "defender";
  else if (d.rank !== HQ && !spyStrike(a.rank, d.rank)) {
    // a chevron (one kill or more) is worth +0.5
    const x = a.rank * 2 + (a.kills ? 1 : 0), y = d.rank * 2 + (d.kills ? 1 : 0);
    result = x > y ? "attacker" : x < y ? "defender" : "both";
  }
  if (result === "attacker") { a.kills++; b[to] = a; }
  else if (result === "defender") d.kills++;
  else b[to] = null;
  return d.rank === HQ;
}

/** Rail yard: the 2x2 radio tower, and the Control a side needs. Same as `tower_count` in rules.cairo. */
export const RAILYARD = 1;
export const TOWER = [19, 20, 27, 28];
export const CONTROL_TARGET = 5;
/**
 * Rail yard scoring, run after `side` moved and no HQ fell: holding more of the tower than the other side scores a point of
 * Control (`control` is indexed by side). Returns 0 for nothing, 1 for a point, 2 if that point wins the mission.
 */
export function holdScore(b: Board, side: Side, control: number[]): 0 | 1 | 2 {
  const count = (who: number) => TOWER.filter((t) => b[t]?.side === who).length;
  if (count(side) <= count(3 - side)) return 0;
  control[side] = (control[side] ?? 0) + 1;
  return control[side]! >= CONTROL_TARGET ? 2 : 1;
}

/** Enemy command: the three lowest-numbered Scouts of the away army are dug in as depots and never move. Same as `depot_mask` in rules.cairo. */
export const ENEMYCOMMAND = 2;
export const DEPOTS_TARGET = 2;
export const depotIndices = (awayRanks: number[]): number[] =>
  awayRanks.flatMap((r, i) => (r === SCOUT ? [i] : [])).slice(0, 3);

/** Extraction: the player's lowest-numbered General is the one to escort. -1 if there is none. Same as `vip_id` in rules.cairo. */
export const EXTRACTION = 3;
export const EXT_BAND = [17, 19, 20, 21, 22];
export const vipIndex = (homeRanks: number[]): number => homeRanks.indexOf(GENERAL);

/** What the server and the contract keep between moves for the missions that count something. */
export interface MissionState { wrecked: number }

/**
 * Enemy command and Extraction, run after `side` moved [from, to] and no HQ fell. `a` and `d` are the pieces on `from` and `to`
 * before the move. Returns the winning side, or 0 if the game goes on, with the reason in `why`.
 *  - Enemy command: a depot that does not survive its clash is wrecked; the second one wins for its attacker.
 *  - Extraction: the General falling in any clash loses for the player; the General ending its own move on the line wins.
 */
export function missionEnd(mission: number, b: Board, mv: Move, a: Piece, d: Piece | null, st: MissionState): { winner: 0 | Side; why?: string } {
  const [, to] = mv;
  if (mission === ENEMYCOMMAND && d?.depot && b[to] !== d) {
    st.wrecked += 1;
    if (st.wrecked >= DEPOTS_TARGET) return { winner: a.side, why: "Depots wrecked" };
  }
  if (mission === EXTRACTION) {
    const lost = (a.vip && b[to] !== a) || (d?.vip && b[to] !== d);
    if (lost) return { winner: 2, why: "The General was lost" };
    if (a.vip && b[to] === a && EXT_BAND.includes(to)) return { winner: 1, why: "The General reached the line" };
  }
  return { winner: 0 };
}
