import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ec } from "starknet";
import { BOMB, MARSHAL, SCOUT, pack, poseidon, type Army } from "../../reference/engine.js";
import { MAX_MOVES, bindChain, createMatch, playerMove, playerPinned, replay } from "../src/match.js";
import type { Ctx } from "../src/types.js";
import { BOT_KEY, CHAIN_ID, GAME, FakeChain, mulberry, startServer } from "./harness.js";
import { Player, hx, randomHomeArmy } from "./player.js";

const PLAYER = "0xabc123";
const GAME_TAG = "0x4349504845525f47414d45";
const pub = ec.starkCurve.getPublicKey(BOT_KEY, false);

/** Registers the match "onchain" the way start_match would, then tells the server. */
async function start(p: Player, chain: FakeChain, id: number, deadline = chain.clock + 7200) {
  await p.create();
  chain.matches.set(id, { player: PLAYER, playerRoot: p.playerRoot(), botRoot: p.botRoot, status: 0, deadline });
  const r = await p.started(id);
  assert.equal(r.status, 200, JSON.stringify(r.json));
}

test("full games: hidden ranks stay hidden, the replay agrees, the signature verifies", async () => {
  const s = await startServer(":memory:", 7);
  const wins = [0, 0, 0];
  for (let g = 1; g <= 40; g++) {
    const p = new Player(s.base, PLAYER, mulberry(100 + g));
    await start(p, s.chain, g);
    const winner = await p.play();
    wins[winner]!++;

    // before the end: not a single unrevealed bot salt appeared in any response
    const m = s.store.get(p.token)!;
    const text = p.raw.join("\n");
    m.bot.salts.forEach((salt, i) => { if (!p.botSeen.has(i)) assert.ok(!text.includes(salt), `bot piece ${i} leaked its salt`); });
    // and the public view shows ranks only for pieces that were in a clash or made a long move
    const view = (await p.state()).json;
    for (const b of view.botPieces) assert.equal("rank" in b, p.botSeen.has(b.index), `bot piece ${b.index} view`);

    if (winner === 0) { assert.equal(m.phase, "stalled"); assert.ok(m.moves.length >= MAX_MOVES); continue; }
    const fin = await p.finish();
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
    const r = fin.json;
    assert.equal(r.winner, winner);
    // independent replay and signature check, as the contract will do them
    assert.equal(replay(p.army, r.botArmy as Army, m.moves), winner);
    const message = poseidon([GAME_TAG, CHAIN_ID, GAME, r.matchId, p.playerRoot(), p.botRoot, r.moveCount, poseidon(pack(m.moves))]);
    assert.ok(ec.starkCurve.verify(new ec.starkCurve.Signature(BigInt(r.signature.r), BigInt(r.signature.s)), message, pub));
    assert.deepEqual(p.moves, m.moves, "the player's own move list equals the server's");
    // the bot army is only revealed after the end
    assert.equal((await p.state()).json.phase, "over");
  }
  console.log(`  40 games: player won ${wins[1]}, bot won ${wins[2]}, stalled ${wins[0]}`);
  assert.ok(wins[1]! > 0 && wins[2]! > 0);
  await s.close();
});

test("refusals: no reveal, wrong reveal, wrong piece, before start, own piece, bad bodies", async () => {
  const s = await startServer(":memory:", 3);
  const p = new Player(s.base, PLAYER, mulberry(5));
  await p.create();
  // before start_match is confirmed nothing is played
  let r = await p.call("POST", `/v1/matches/${p.token}/move`, { from: 40, to: 32 });
  assert.equal(r.status, 409);
  s.chain.matches.set(1, { player: PLAYER, playerRoot: p.playerRoot(), botRoot: p.botRoot, status: 0, deadline: s.chain.clock + 7200 });
  assert.equal((await p.started(1)).status, 200);
  assert.equal((await p.started(1)).status, 409, "cannot start twice");

  // a quiet one-step move needs nothing: move a front-row piece forward
  const front = [33, 34, 35, 36, 37, 38];
  const t = front[0]!;
  r = await p.call("POST", `/v1/matches/${p.token}/move`, { from: t, to: t - 8 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  p.absorb(r.json.events);
  if (r.json.pending) {
    const target = p.mirror[r.json.pending.to]!;
    const rr = await p.call("POST", `/v1/matches/${p.token}/reveal`, { index: target.idx, rank: (target as any).rank === 3 ? 2 : 3, salt: p.army.salts[target.idx] });
    assert.equal(rr.status, 400, "a reveal that does not match the commitment is refused");
  }
  // own piece, empty square, blocked tile, bad numbers
  assert.equal((await p.call("POST", `/v1/matches/${p.token}/move`, { from: 41, to: 42 })).status, r.json.pending ? 409 : 400);
  assert.equal((await p.call("POST", `/v1/matches/${p.token}/move`, { from: 1000, to: 2 })).status, r.json.pending ? 409 : 400);
  assert.equal((await p.call("POST", `/v1/matches/nothex`, {})).status, 404);
  assert.equal((await p.call("POST", `/v1/matches`, { address: PLAYER, playerRoot: "0x1", playerLeaves: [] })).status, 400);
  await s.close();
});

test("a move that shows a piece must come with its reveal, and the reveal must be true", async () => {
  const s = await startServer(":memory:", 11);
  const p = new Player(s.base, PLAYER, mulberry(9));
  await start(p, s.chain, 1);
  // find a Scout in the front row (tiles 32..39) with a free column ahead: it slides two tiles
  const idx = p.army.ranks.findIndex((x, i) => x === SCOUT && i < 8 && 32 + i !== 32 && 32 + i !== 39);
  if (idx < 0) return; // this seed has no usable front-row scout
  const from = 32 + idx, to = from - 16; // two tiles up: row 4 is empty at the start
  let r = await p.call("POST", `/v1/matches/${p.token}/move`, { from, to });
  assert.equal(r.status, 428, "no reveal");
  assert.equal(r.json.index, idx);
  r = await p.call("POST", `/v1/matches/${p.token}/move`, { from, to, reveal: { ...p.reveal(idx), rank: MARSHAL } });
  assert.equal(r.status, 400, "false rank");
  r = await p.call("POST", `/v1/matches/${p.token}/move`, { from, to, reveal: p.reveal((idx + 1) % 8) });
  assert.equal(r.status, 400, "reveal for another piece");
  r = await p.call("POST", `/v1/matches/${p.token}/move`, { from, to, reveal: p.reveal(idx) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await s.close();
});

test("a cheater that moves a Bomb gets no signature", async () => {
  const s = await startServer(":memory:", 21);
  for (let g = 1; g <= 30; g++) {
    const p = new Player(s.base, PLAYER, mulberry(500 + g));
    await start(p, s.chain, g);
    const idx = p.army.ranks.findIndex((x, i) => x === BOMB && i >= 1 && i <= 6);
    if (idx < 0) continue;
    const from = 32 + idx;
    const r = await p.step([from, from - 8]); // the server cannot see it is a Bomb: one quiet step
    assert.ok(r.state.phase);
    const winner = await p.play();
    if (!winner) continue;
    const fin = await p.finish();
    assert.equal(fin.status, 409);
    assert.match(fin.json.error, /illegal move|disagrees/);
    assert.ok(!("signature" in fin.json) && !("botArmy" in fin.json), "nothing revealed, nothing signed");
    await s.close();
    return;
  }
  assert.fail("no seed produced a finished cheating game");
});

test("an illegal or false army is refused at the end", async () => {
  const s = await startServer(":memory:", 31);
  const p = new Player(s.base, PLAYER, mulberry(77));
  await start(p, s.chain, 1);
  const winner = await p.play();
  assert.ok(winner > 0);
  const lie: Army = { ranks: [...p.army.ranks], salts: [...p.army.salts] };
  [lie.ranks[0], lie.ranks[1]] = [lie.ranks[1]!, lie.ranks[0]!];
  const swapped = lie.ranks[0] === lie.ranks[1];
  let r = await p.call("POST", `/v1/matches/${p.token}/finish`, { army: lie });
  assert.equal(r.status, swapped ? 200 : 400);
  r = await p.call("POST", `/v1/matches/${p.token}/finish`, { army: { ranks: Array(16).fill(10), salts: p.army.salts } });
  assert.equal(r.status, 400);
  r = await p.call("POST", `/v1/matches/${p.token}/move`, { from: 40, to: 32 });
  assert.equal(r.status, 409, "no moves after the game is over");
  assert.equal((await p.finish()).status, 200);
  await s.close();
});

test("start is only accepted for the same player, armies and an open match", async () => {
  const s = await startServer(":memory:", 41);
  const mk = async () => { const p = new Player(s.base, PLAYER, mulberry(1)); await p.create(); return p; };
  let p = await mk();
  const base = { player: PLAYER, playerRoot: p.playerRoot(), botRoot: p.botRoot, status: 0, deadline: s.chain.clock + 7200 };
  s.chain.matches.set(1, { ...base, player: "0x999" });
  assert.equal((await p.started(1)).status, 409);
  s.chain.matches.set(1, { ...base, botRoot: "0x5" });
  assert.equal((await p.started(1)).status, 409);
  s.chain.matches.set(1, { ...base, status: 3 });
  assert.equal((await p.started(1)).status, 409);
  s.chain.matches.set(1, base);
  assert.equal((await p.started(1)).status, 200);
  p = await mk();
  s.chain.matches.set(2, { ...base, playerRoot: p.playerRoot(), botRoot: p.botRoot });
  assert.equal((await p.started(1)).status, 409, "match 1 is already linked to another game");
  assert.equal((await p.started(2)).status, 200);
  await s.close();
});

test("a restart in the middle of a game loses nothing", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cipher-")), "m.db");
  let s = await startServer(file, 51);
  const p = new Player(s.base, PLAYER, mulberry(88));
  await start(p, s.chain, 1);
  for (let i = 0; i < 12; i++) { const mv = p.choose()!; const r = await p.step(mv); if (r.over) break; }
  const chain = s.chain;
  await s.close();
  s = await startServer(file, 52, chain);
  p.base = s.base;
  const winner = await p.play();
  assert.ok(winner > 0);
  const fin = await p.finish();
  assert.equal(fin.status, 200);
  assert.equal(replay(p.army, fin.json.botArmy, s.store.get(p.token)!.moves), winner);
  await s.close();
});

test("too close to the deadline, play stops; lapsed matches are claimed", async () => {
  const { sweepOnce } = await import("../src/http.js");
  const s = await startServer(":memory:", 61);
  const p = new Player(s.base, PLAYER, mulberry(3));
  await start(p, s.chain, 1);
  s.chain.clock += 7200 - 60;
  assert.equal((await p.call("POST", `/v1/matches/${p.token}/move`, { from: 33, to: 25 })).status, 409);
  s.chain.clock += 3600;
  assert.equal(await sweepOnce(s.store, s.chain), 1);
  assert.deepEqual(s.chain.claimed, [1]);
  assert.equal(await sweepOnce(s.store, s.chain), 0, "claimed once");
  await s.close();
});

test("pinned: only true when the player really has no move; the 1000-move limit stops the game", () => {
  const ctx: Ctx = { chainId: CHAIN_ID, game: GAME, botKey: BOT_KEY, rng: mulberry(1), now: () => 0, settleMargin: 0 };
  const army = randomHomeArmy(mulberry(2));
  const { state: m } = createMatch(ctx, "t", PLAYER, hx(poseidon(army.ranks.map((r, i) => poseidon([i, r, army.salts[i]!])))), army.ranks.map((r, i) => hx(poseidon([i, r, army.salts[i]!]))));
  bindChain(m, 1, { player: PLAYER, playerRoot: m.playerRoot, botRoot: m.botRoot, status: 0, deadline: 10 ** 9 });
  assert.throws(() => playerPinned(m, ctx, army), /legal move/);
  // keep only immobile pieces (HQ and Bombs): now the player is stuck and loses
  army.ranks.forEach((r, i) => { if (r !== 0 && r !== BOMB) m.board[32 + i] = null; });
  const out = playerPinned(m, ctx, army);
  assert.equal(out.over?.winner, 2);

  // the move limit
  const m2 = createMatch(ctx, "t2", PLAYER, m.playerRoot, m.playerLeaves).state;
  bindChain(m2, 2, { player: PLAYER, playerRoot: m2.playerRoot, botRoot: m2.botRoot, status: 0, deadline: 10 ** 9 });
  for (let i = 0; i < MAX_MOVES - 1; i++) m2.moves.push([0, 1]);
  const t = m2.board.findIndex((c, i) => c?.side === 1 && i >= 33 && i <= 38 && !m2.board[i - 8]);
  const res = playerMove(m2, ctx, t, t - 8);
  assert.ok(res.stalled || res.over || res.pending);
  assert.ok(m2.phase === "stalled" || m2.phase === "over" || m2.pending);
});
