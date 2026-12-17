// The match state machine. Pure: no network, no disk. Everything the server knows about one match lives in
// MatchState, so it can be saved after every call and resumed after a restart.
//
// What the server knows: the whole bot army, the player's 16 leaf hashes, and a player piece's rank only after
// the player revealed it (a clash, or any move that is not one orthogonal step). A reveal is {index, rank, salt}
// and must hash to the committed leaf, so the player cannot change a rank after the start.
import { randomBytes } from "node:crypto";
import { ec } from "starknet";
import {
  ARMY, COASTLINE, COLS, ENEMYCOMMAND, EXTRACTION, HQ, LAYOUTS, MARSHAL, NIGHTSTORM, PIECES, RAILYARD, TILES, apply, armyRoot, depotIndices, holdScore, legalMoves, missionEnd, onBackRow, pack, poseidon, raining, setup, startTile, vipIndex,
  type Army, type Board, type Move, type Side,
} from "../../reference/engine.js";
import { PROFILES, think, type Profile } from "./bot.js";
import { ApiError, type Cell, type Ctx, type Ev, type MatchState, type Outcome, type Reveal } from "./types.js";

/** 'CIPHER_ARMY' and 'CIPHER_GAME' as felts. Same as scripts/lib.ts. */
const ARMY_TAG = "0x4349504845525f41524d59";
const GAME_TAG = "0x4349504845525f47414d45";
export const MAX_MOVES = 1000;
/** Ranked is always played on the Coastline lakes. */
export const RANKED_LAYOUT = 1;
/** Bot id -> how it plays, in the contract's order. */
export const BOT_PROFILES = Object.keys(PROFILES) as Profile[];
/** The contract's `match_bot`: the bot closest to a rating. */
export const matchBot = (rating: number) => (rating <= 1000 ? 0 : rating <= 1200 ? 1 : rating <= 1400 ? 2 : 3);
/** Missions the chain can play so far, and the board each one is played on. */
export const MISSION_LAYOUT: Record<number, number> = { [COASTLINE]: 0, [RAILYARD]: 1, [ENEMYCOMMAND]: 1, [EXTRACTION]: 1, [NIGHTSTORM]: 1 };
/** A mission number the chain can play. */
export const isMission = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && Object.hasOwn(MISSION_LAYOUT, x);
export interface Terms { layout: number; ranked: boolean; botId: number; mission?: number; vip?: number }
const RANKS = new Set(ARMY);

export const hx = (x: string | number | bigint) => "0x" + BigInt(x).toString(16);
const isFelt = (x: unknown): x is string => {
  try { return typeof x === "string" && /^0x[0-9a-fA-F]+$/.test(x) && BigInt(x) < 2n ** 251n; } catch { return false; }
};
const isTile = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) < TILES;
const bad = (msg: string, extra?: Record<string, unknown>) => new ApiError(400, msg, extra);

// ---------- creating a match ----------

function makeBotArmy(rng: () => number): Army {
  const ranks = [...ARMY];
  for (let i = ranks.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [ranks[i], ranks[j]] = [ranks[j]!, ranks[i]!];
  }
  const hq = ranks.indexOf(HQ);
  const back = [...Array(PIECES).keys()].filter((i) => onBackRow(2, startTile(2, i)));
  const to = back[Math.floor(rng() * back.length)]!;
  if (!back.includes(hq)) [ranks[hq], ranks[to]] = [ranks[to]!, ranks[hq]!];
  // 248-bit salts: always below the field prime, and too wide to guess
  return { ranks, salts: ranks.map(() => hx("0x" + randomBytes(31).toString("hex"))) };
}

const leaf = (i: number, rank: number, salt: string) => hx(poseidon([i, rank, salt]));

export function createMatch(ctx: Ctx, token: string, address: string, playerRoot: string, playerLeaves: string[], terms: Terms = { layout: 0, ranked: false, botId: 0 }) {
  const { layout, ranked, botId } = terms;
  const mission = terms.mission ?? COASTLINE;
  if (!isMission(mission)) throw bad("that mission is not played onchain yet");
  if (ranked && mission !== COASTLINE) throw bad("ranked is Coastline only");
  // Extraction: the player names the General to escort. The server cannot see ranks, so it takes the index on trust and
  // checks it against the revealed army before it signs anything.
  const vip = terms.vip;
  if (mission === EXTRACTION && !(Number.isInteger(vip) && vip! >= 0 && vip! < PIECES)) throw bad("vip must be the index 0..15 of your first General");
  if (!Number.isInteger(layout) || !LAYOUTS[layout]) throw bad(`layout must be 0..${LAYOUTS.length - 1}`);
  if (!Number.isInteger(botId) || !BOT_PROFILES[botId]) throw bad(`bot must be 0..${BOT_PROFILES.length - 1}`);
  if (!isFelt(address) || BigInt(address) === 0n) throw bad("address must be a hex felt");
  if (!isFelt(playerRoot)) throw bad("playerRoot must be a hex felt");
  if (!Array.isArray(playerLeaves) || playerLeaves.length !== PIECES || !playerLeaves.every(isFelt)) {
    throw bad(`playerLeaves must be ${PIECES} hex felts`);
  }
  const leaves = playerLeaves.map(hx);
  if (hx(poseidon(leaves)) !== hx(playerRoot)) throw bad("playerLeaves do not hash to playerRoot");

  const bot = makeBotArmy(ctx.rng);
  const botLeaves = bot.ranks.map((r, i) => leaf(i, r, bot.salts[i]!));
  const botRoot = armyRoot(bot);
  const board: (Cell | null)[] = Array(TILES).fill(null);
  for (let i = 0; i < PIECES; i++) {
    board[startTile(1, i)] = { side: 1, rank: -1, kills: 0, idx: i, seen: false };
    board[startTile(2, i)] = { side: 2, rank: bot.ranks[i]!, kills: 0, idx: i, seen: false };
  }
  // Enemy command: the bot's three lowest-numbered Scouts are dug in as depots and never move
  if (mission === ENEMYCOMMAND) for (const i of depotIndices(bot.ranks)) board[startTile(2, i)]!.depot = true;
  if (mission === EXTRACTION) board[startTile(1, vip!)]!.vip = true;
  // The bot signs its army root and the terms for this address, so the player can choose neither.
  const sig = ec.starkCurve.sign(poseidon([ARMY_TAG, ctx.chainId, ctx.game, address, botRoot, layout, mission, ranked ? 1 : 0, botId]), ctx.botKey);
  const state: MatchState = {
    token, address: hx(address), playerRoot: hx(playerRoot), playerLeaves: leaves, botRoot, bot, botLeaves,
    phase: "awaiting_start", matchId: null, deadline: null, board, moves: [], pending: null, winner: 0, playerArmy: null, layout, ranked, botId, mission,
    ...(mission === EXTRACTION ? { vip } : {}),
  };
  return { state, ...terms, mission, botRoot, botLeaves, signature: { r: sig.r.toString(), s: sig.s.toString() } };
}

/** The server plays only after start_match is confirmed onchain and matches what it signed. */
export function bindChain(m: MatchState, id: number, chain: { player: string; playerRoot: string; botRoot: string; status: number; deadline: number }) {
  if (m.phase !== "awaiting_start") throw new ApiError(409, "match already started");
  if (BigInt(chain.player) !== BigInt(m.address)) throw new ApiError(409, "that onchain match belongs to another player");
  if (BigInt(chain.playerRoot) !== BigInt(m.playerRoot) || BigInt(chain.botRoot) !== BigInt(m.botRoot)) {
    throw new ApiError(409, "that onchain match has different armies");
  }
  if (chain.status !== 0) throw new ApiError(409, "that onchain match is not open");
  m.matchId = id;
  m.deadline = chain.deadline;
  m.phase = "playing";
}

// ---------- the game ----------

const view = (m: MatchState, c: Cell) =>
  c.side === 2 ? { index: c.idx, rank: c.rank, salt: m.bot.salts[c.idx]! } : { index: c.idx, rank: c.rank };

function assertPlaying(m: MatchState, ctx: Ctx) {
  if (m.phase === "awaiting_start") throw new ApiError(409, "start_match has not been confirmed yet");
  if (m.phase === "over") throw new ApiError(409, "the game is over", { winner: m.winner });
  if (m.phase === "stalled") throw new ApiError(409, "the game reached the move limit; ask the owner to void it");
  if (m.deadline !== null && ctx.now() > m.deadline - ctx.settleMargin) {
    throw new ApiError(409, "too close to the deadline to play on");
  }
}

function verifyReveal(m: MatchState, rv: Reveal) {
  if (!rv || !Number.isInteger(rv.index) || rv.index < 0 || rv.index >= PIECES) throw bad("reveal.index must be 0..15");
  if (!RANKS.has(rv.rank)) throw bad("reveal.rank is not a rank");
  if (!isFelt(rv.salt)) throw bad("reveal.salt must be a hex felt");
  if (leaf(rv.index, rv.rank, rv.salt) !== m.playerLeaves[rv.index]) throw bad("reveal does not match your army commitment");
}

function revealPiece(m: MatchState, p: Cell, rv: Reveal) {
  if (rv?.index !== p.idx) throw bad("that reveal is for a different piece", { need: "reveal", index: p.idx });
  verifyReveal(m, rv);
  p.rank = rv.rank;
  p.seen = true;
}

const oneStep = (from: number, to: number) =>
  Math.abs(Math.floor(to / COLS) - Math.floor(from / COLS)) + Math.abs((to % COLS) - (from % COLS)) === 1;

/** How a move ended the game, if it did: an HQ capture, or the mission's own win or loss. */
interface Ending { winner: Side; reason?: string }

/** Plays from -> to for `by`, both ranks already known. Returns how the move ended the game, or null. */
function resolve(m: MatchState, from: number, to: number, by: Side, ev: Ev[]): Ending | null {
  const a = m.board[from]!, d = m.board[to];
  if (d) { a.seen = true; d.seen = true; }
  const hq = apply(m.board as Board, [from, to]);
  if (!d) ev.push({ type: "move", by, from, to, ...(by === 2 && a.seen ? { piece: view(m, a) } : {}) });
  else {
    const survivor = m.board[to];
    ev.push({ type: "clash", by, from, to, attacker: view(m, a), defender: view(m, d), result: survivor === a ? "a" : survivor === d ? "d" : "both" });
  }
  if (hq) return { winner: by };
  // Enemy command and Extraction: depots wrecked, the General on the line or lost
  const st = { wrecked: m.wrecked ?? 0 };
  const end = missionEnd(m.mission ?? 0, m.board as Board, [from, to], a, d, st);
  if (st.wrecked !== (m.wrecked ?? 0)) {
    m.wrecked = st.wrecked;
    ev.push({ type: "wreck", by, wrecked: st.wrecked });
  }
  return end.winner ? { winner: end.winner, ...(end.why ? { reason: end.why } : {}) } : null;
}

function finishGame(m: MatchState, winner: Side, ev: Ev[], reason?: string): Outcome {
  m.winner = winner;
  m.phase = "over";
  m.pending = null;
  ev.push({ type: "over", winner, ...(reason ? { reason } : {}) });
  return { events: ev, pending: null, over: { winner, ...(reason ? { reason } : {}) } };
}

/** Rail yard: after a move that did not take the HQ, holding more of the tower scores Control. True if that wins the match. */
function hold(m: MatchState, by: Side, ev: Ev[]): boolean {
  if ((m.mission ?? 0) !== RAILYARD) return false;
  const control = (m.control ??= [0, 0, 0]);
  const scored = holdScore(m.board as Board, by, control);
  if (scored) ev.push({ type: "hold", by, control: control[by] });
  return scored === 2;
}

function afterMove(m: MatchState, ev: Ev[]): Outcome | null {
  if (m.moves.length >= MAX_MOVES) {
    m.phase = "stalled";
    ev.push({ type: "stalled" });
    return { events: ev, pending: null, over: null, stalled: true };
  }
  return null;
}

function botTurn(m: MatchState, ctx: Ctx, ev: Ev[]): Outcome {
  const mv = think(m.board, ctx.rng, BOT_PROFILES[m.botId ?? 0], m.layout ?? 0, raining(m.mission ?? 0, m.moves.length));
  if (!mv) return finishGame(m, 1, ev); // cannot happen: checked by the caller
  const [from, to] = mv;
  const a = m.board[from]!, d = m.board[to];
  if (d && !d.seen) {
    // The bot attacks a hidden piece: it needs the player's reveal before anything is decided or shown.
    m.pending = { from, to };
    return { events: ev, pending: m.pending, over: null };
  }
  if (!d && !oneStep(from, to)) a.seen = true; // a long move shows the mover, as in the app
  m.moves.push([from, to]);
  const end = resolve(m, from, to, 2, ev);
  if (end) return finishGame(m, end.winner, ev, end.reason);
  if (hold(m, 2, ev)) return finishGame(m, 2, ev, "Tower control");
  return afterMove(m, ev) ?? { events: ev, pending: null, over: null };
}

export function playerMove(m: MatchState, ctx: Ctx, from: number, to: number, reveal?: Reveal): Outcome {
  assertPlaying(m, ctx);
  if (m.pending) throw new ApiError(409, "answer the bot's attack first (POST /reveal)", { pending: m.pending });
  if (!isTile(from) || !isTile(to) || from === to) throw bad("from and to must be different tiles 0..47");
  const p = m.board[from];
  if (!p || p.side !== 1) throw bad("you have no piece there");
  if (m.board[to]?.side === 1) throw bad("your own piece is there");
  if (LAYOUTS[m.layout ?? 0]!.has(to)) throw bad("that tile is blocked");

  // A clash, or any move other than one orthogonal step, shows the piece: the server must see its rank.
  if (!p.seen && (m.board[to] || !oneStep(from, to))) {
    if (!reveal) throw new ApiError(428, "reveal this piece to make that move", { need: "reveal", index: p.idx });
    revealPiece(m, p, reveal);
  }
  if (!legalMoves(m.board as Board, 1, m.layout ?? 0, raining(m.mission ?? 0, m.moves.length)).some(([f, t]) => f === from && t === to)) throw bad("illegal move");

  const ev: Ev[] = [];
  m.moves.push([from, to]);
  const clash = !!m.board[to];
  const end = resolve(m, from, to, 1, ev);
  if (end) return finishGame(m, end.winner, ev, end.reason);
  if (hold(m, 1, ev)) return finishGame(m, 1, ev, "Tower control");

  // A Marshal with 2+ chevrons sees the enemy cards next to it after a quiet move (display only, as in the app).
  const moved = m.board[to];
  if (!clash && moved && moved.rank === MARSHAL && moved.kills >= 2) {
    const around = [to - COLS, to + COLS, to % COLS ? to - 1 : -1, to % COLS < COLS - 1 ? to + 1 : -1];
    const spotted = around.filter((n) => n >= 0 && n < TILES && m.board[n]?.side === 2)
      .map((n) => ({ tile: n, index: m.board[n]!.idx, rank: m.board[n]!.rank }));
    if (spotted.length) ev.push({ type: "spot", pieces: spotted });
  }
  const stop = afterMove(m, ev);
  if (stop) return stop;
  if (legalMoves(m.board as Board, 2, m.layout ?? 0).length === 0) return finishGame(m, 1, ev); // the enemy is pinned
  return botTurn(m, ctx, ev);
}

/** The player answers the bot's attack by revealing the attacked piece. */
export function playerReveal(m: MatchState, ctx: Ctx, rv: Reveal): Outcome {
  assertPlaying(m, ctx);
  if (!m.pending) throw new ApiError(409, "nothing to reveal right now");
  const { from, to } = m.pending;
  const target = m.board[to]!;
  revealPiece(m, target, rv);
  m.pending = null;
  m.moves.push([from, to]);
  const ev: Ev[] = [];
  const end = resolve(m, from, to, 2, ev);
  if (end) return finishGame(m, end.winner, ev, end.reason);
  if (hold(m, 2, ev)) return finishGame(m, 2, ev, "Tower control");
  return afterMove(m, ev) ?? { events: ev, pending: null, over: null };
}

// ---------- the end ----------

function checkArmy(m: MatchState, army: Army): Army {
  const ok = army && Array.isArray(army.ranks) && Array.isArray(army.salts) && army.ranks.length === PIECES && army.salts.length === PIECES;
  if (!ok || !army.salts.every(isFelt)) throw bad("army must have 16 ranks and 16 hex salts");
  if ([...army.ranks].sort((a, b) => a - b).join() !== [...ARMY].sort((a, b) => a - b).join()) throw bad("that is not a legal army");
  if (!onBackRow(1, startTile(1, army.ranks.indexOf(HQ)))) throw bad("the HQ must start on the back row");
  const a = { ranks: army.ranks, salts: army.salts.map(hx) };
  if (hx(armyRoot(a)) !== m.playerRoot) throw bad("army does not match your commitment");
  return a;
}

/** The contract's replay, in TypeScript. Throws on an illegal or unfinished game. */
export function replay(home: Army, away: Army, moves: Move[], layout = 0, mission = 0): Side {
  if (moves.length === 0 || moves.length > MAX_MOVES) throw new Error("bad move count");
  const b = setup(home, away, mission);
  let side: Side = 1, winner: 0 | Side = 0;
  const control = [0, 0, 0];
  const st = { wrecked: 0 };
  for (const [n, mv] of moves.entries()) {
    if (winner) throw new Error("move after game end");
    if (!legalMoves(b, side, layout, raining(mission, n)).some(([f, t]) => f === mv[0] && t === mv[1])) throw new Error(`illegal move ${mv[0]}-${mv[1]}`);
    const a = b[mv[0]]!, d = b[mv[1]] ?? null;
    if (apply(b, mv)) winner = side;
    else if (mission === RAILYARD && holdScore(b, side, control) === 2) winner = side;
    else winner = missionEnd(mission, b, mv, a, d, st).winner;
    side = (3 - side) as Side;
  }
  if (winner) return winner;
  if (legalMoves(b, side, layout).length) throw new Error("game not finished");
  return (3 - side) as Side;
}

/** "I have no legal move": the player reveals the whole army and the server checks it. */
export function playerPinned(m: MatchState, ctx: Ctx, army: Army): Outcome {
  assertPlaying(m, ctx);
  if (m.pending) throw new ApiError(409, "answer the bot's attack first", { pending: m.pending });
  m.playerArmy = checkArmy(m, army);
  const b = m.board.map((c) => (c ? { ...c, rank: c.side === 1 ? m.playerArmy!.ranks[c.idx]! : c.rank } : null));
  if (legalMoves(b as Board, 1, m.layout ?? 0).length > 0) throw new ApiError(409, "you still have a legal move");
  return finishGame(m, 2, []);
}

const span = (xs: (string | number)[]) => [xs.length, ...xs];

/**
 * After the game: the player reveals the whole army, the server replays the game with the contract's rules and,
 * only if the result is what it played, signs it and reveals the bot army. Returns the settle_match calldata.
 */
export function finish(m: MatchState, ctx: Ctx, army: Army) {
  if (m.phase !== "over" || m.matchId === null) throw new ApiError(409, "the game is not over");
  const home = (m.playerArmy = checkArmy(m, army));
  if ((m.mission ?? 0) === EXTRACTION && vipIndex(home.ranks) !== m.vip) {
    throw new ApiError(409, "the General you named is not your first General. No signature was given.");
  }
  let winner: Side;
  try { winner = replay(home, m.bot, m.moves, m.layout ?? 0, m.mission ?? 0); } catch (e: any) {
    throw new ApiError(409, `the game cannot be settled: ${e.message}. No signature was given.`);
  }
  if (winner !== m.winner) throw new ApiError(409, "the replay disagrees with the game played. No signature was given.");

  const moves = pack(m.moves);
  const message = poseidon([GAME_TAG, ctx.chainId, ctx.game, m.matchId, m.playerRoot, m.botRoot, m.moves.length, poseidon(moves)]);
  const s = ec.starkCurve.sign(message, ctx.botKey);
  const calldata = [
    m.matchId, m.moves.length, ...span(moves), ...span(home.ranks), ...span(home.salts), ...span(m.bot.ranks), ...span(m.bot.salts),
    s.r.toString(), s.s.toString(),
  ].map(String);
  return { matchId: m.matchId, winner, moveCount: m.moves.length, moves, botArmy: m.bot, signature: { r: s.r.toString(), s: s.s.toString() }, calldata };
}

/** What a client may see at any time. Hidden bot ranks are never included. */
export function publicView(m: MatchState) {
  const pieces = (side: Side) => m.board.flatMap((c, tile) => (c && c.side === side ? [{ index: c.idx, tile, ...(c.seen ? { rank: c.rank, ...(side === 2 ? { salt: m.bot.salts[c.idx]! } : {}) } : {}) }] : []));
  return {
    phase: m.phase, layout: m.layout ?? 0, mission: m.mission ?? 0, ranked: !!m.ranked, matchId: m.matchId, deadline: m.deadline, moveCount: m.moves.length, pending: m.pending,
    winner: m.winner || null, botRoot: m.botRoot, botLeaves: m.botLeaves, botPieces: pieces(2), playerPieces: pieces(1),
  };
}
