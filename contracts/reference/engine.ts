// TypeScript mirror of contracts/cipher_game/src/rules.cairo, the rules for the app and the bot.
import { hash } from "starknet";

export const HQ = 0, SPY = 1, SCOUT = 2, MINER = 3, GENERAL = 8, MARSHAL = 10, BOMB = 11;
export const COLS = 8, ROWS = 6, TILES = COLS * ROWS, PIECES = 16;
export const HAZARDS = new Set([16, 23, 24, 31]);
/** 1 HQ, 1 Spy, 4 Scouts, 3 Miners, 3 Generals, 1 Marshal, 3 Bombs. */
export const ARMY = [HQ, SPY, SCOUT, SCOUT, SCOUT, SCOUT, MINER, MINER, MINER, GENERAL, GENERAL, GENERAL, MARSHAL, BOMB, BOMB, BOMB];
/** Side 1 (the player) moves first. */
export type Side = 1 | 2;
/** Army piece i starts on this tile. */
export const startTile = (side: Side, i: number) => (side === 1 ? TILES - PIECES + i : i);
export const onBackRow = (side: Side, tile: number) => (side === 1 ? tile >= TILES - COLS : tile < COLS);

export interface Army { ranks: number[]; salts: string[] }
export type Move = [from: number, to: number];
export interface Game { home: Army; away: Army; moves: Move[]; winner: Side }
export interface Piece { side: Side; rank: number; kills: number }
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

export function setup(home: Army, away: Army): Board {
  const b: Board = Array(TILES).fill(null);
  for (let i = 0; i < PIECES; i++) {
    b[startTile(1, i)] = { side: 1, rank: home.ranks[i]!, kills: 0 };
    b[startTile(2, i)] = { side: 2, rank: away.ranks[i]!, kills: 0 };
  }
  return b;
}

const STRAIGHT = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const DIAGONAL = [[1, 1], [-1, 1], [1, -1], [-1, -1]] as const;

export function legalMoves(b: Board, side: Side): Move[] {
  const out: Move[] = [];
  b.forEach((p, from) => {
    if (!p || p.side !== side || !movable(p.rank)) return;
    const directions = p.rank === SCOUT && p.kills >= 2 ? [...STRAIGHT, ...DIAGONAL] : STRAIGHT;
    for (const [dr, dc] of directions) {
      let r = Math.floor(from / COLS), c = from % COLS;
      for (;;) {
        r += dr; c += dc;
        const to = r * COLS + c;
        if (r < 0 || r >= ROWS || c < 0 || c >= COLS || HAZARDS.has(to)) break;
        if (b[to]?.side === side) break;
        out.push([from, to]);
        if (b[to] || p.rank !== SCOUT) break;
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
