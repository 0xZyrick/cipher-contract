import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ec } from "starknet";
import { BOMB, ENEMYCOMMAND, EXTRACTION, MARSHAL, NIGHTSTORM, RAILYARD, SCOUT, legalMoves, pack, poseidon, raining, type Army, type Board } from "../../reference/engine.js";
import { MAX_MOVES, bindChain, createMatch, playerMove, playerPinned, replay } from "../src/match.js";
import type { Ctx } from "../src/types.js";
import { createHandler } from "../src/http.js";
import { Store } from "../src/store.js";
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

test("every layout and bot plays through, and ranked terms come from the chain rating", async () => {
  const s = await startServer(":memory:", 71);
  let id = 0;
  for (let layout = 0; layout < 5; layout++) {
    const p = new Player(s.base, PLAYER, mulberry(900 + layout));
    p.terms = { layout, bot: layout % 4 };
    await start(p, s.chain, ++id);
    const winner = await p.play();
    if (!winner) continue;
    const fin = await p.finish();
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
    assert.equal(replay(p.army, fin.json.botArmy, s.store.get(p.token)!.moves, layout), winner);
  }
  s.chain.ratings.set(PLAYER, 1300);
  const p = new Player(s.base, PLAYER, mulberry(1));
  p.terms = { ranked: true, layout: 4, bot: 0 }; // asked for, and ignored
  const c = await p.create();
  assert.deepEqual([c.layout, c.ranked, c.bot], [1, true, 2]);
  await s.close();
});

test("guests: unranked only, without a login, and rate limited", async () => {
  const chain = new FakeChain();
  const store = new Store(":memory:");
  const ctx: Ctx = { chainId: CHAIN_ID, game: GAME, botKey: BOT_KEY, rng: mulberry(2), now: () => chain.clock, settleMargin: 120 };
  const auth = { verify: async () => "did:privy:x" };
  const server = http.createServer(createHandler({ store, chain, ctx, corsOrigins: [], auth, guestLimits: { perHour: 2, perDay: 3 } }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const p = new Player(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, PLAYER, mulberry(4));
  const ask = (extra: object) => p.call("POST", "/v1/matches", { address: PLAYER, playerRoot: p.playerRoot(), playerLeaves: p.playerLeaves(), ...extra });
  assert.equal((await ask({})).status, 401);
  assert.equal((await ask({ guest: true, ranked: true })).status, 401);
  assert.equal((await ask({ guest: true })).status, 201);
  assert.equal((await ask({ guest: true })).status, 201);
  assert.equal((await ask({ guest: true })).status, 429, "per hour");
  chain.clock += 3600;
  assert.equal((await ask({ guest: true })).status, 201);
  assert.equal((await ask({ guest: true })).status, 429, "per day");
  await new Promise((r) => server.close(r));
  store.close();
});

test("CORS allows a configured wildcard origin", async () => {
  const chain = new FakeChain();
  const store = new Store(":memory:");
  const ctx: Ctx = { chainId: CHAIN_ID, game: GAME, botKey: BOT_KEY, rng: mulberry(73), now: () => chain.clock, settleMargin: 120 };
  const server = http.createServer(createHandler({
    store,
    chain,
    ctx,
    corsOrigins: ["*"],
  }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = "https://game.example";
  const port = (server.address() as AddressInfo).port;

  const preflight = await fetch(`http://127.0.0.1:${port}/v1/matches`, {
    method: "OPTIONS",
    headers: { origin, "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");

  await new Promise<void>((r) => server.close(() => r()));
  store.close();
});

test("leaderboard and profile come from the contract's rating events", async () => {
  const s = await startServer(":memory:", 81);
  const p = new Player(s.base, PLAYER, mulberry(6));
  await p.call("POST", "/v1/matches", { address: PLAYER, playerRoot: p.playerRoot(), playerLeaves: p.playerLeaves(), name: "Ada<b>" });
  s.chain.events.push(
    { player: PLAYER, matchId: 1, rating: 1012, wins: 1, losses: 0, block: 5 },
    { player: "0xdef", matchId: 2, rating: 980, wins: 0, losses: 1, block: 6 },
    { player: PLAYER, matchId: 3, rating: 992, wins: 1, losses: 1, block: 7 },
  );
  s.chain.ratings.set(PLAYER, 992);
  const board = (await p.call("GET", "/v1/leaderboard")).json.top;
  assert.deepEqual(board.map((r: any) => [r.address, r.rating, r.name]), [[PLAYER, 992, "Adab"], ["0xdef", 980, null]]);
  const me = (await p.call("GET", `/v1/players/${PLAYER}`)).json;
  assert.deepEqual([me.rating, me.wins, me.losses, me.position], [992, 1, 1, 1]);
  assert.deepEqual(me.history.map((h: any) => h.delta), [-20, 12]);
  // reading the same events again changes nothing
  for (const e of s.chain.events) s.store.applyRating(e);
  assert.equal(s.store.history(PLAYER, 8).length, 2);
  await s.close();
});

test("Night storm: the server picks the board, grounds Scouts in the rain, and signs a game the contract rules accept", async () => {
  const s = await startServer(":memory:", 91);
  let id = 100;
  for (let g = 0; g < 12; g++) {
    const p = new Player(s.base, PLAYER, mulberry(5000 + g));
    p.terms = { mission: NIGHTSTORM, layout: 3, bot: g % 4 }; // the board asked for is ignored
    await start(p, s.chain, ++id);
    assert.equal(p.layout, 1, "Night storm is played on the Coastline lakes");
    assert.equal(p.mission, NIGHTSTORM);
    const winner = await p.play();
    if (!winner) continue;
    const m = s.store.get(p.token)!;
    // not one move in the whole game was a slide on a rainy turn
    m.moves.forEach(([f, t], n) => {
      if (!raining(NIGHTSTORM, n)) return;
      const far = Math.max(Math.abs(Math.floor(f / 8) - Math.floor(t / 8)), Math.abs((f % 8) - (t % 8)));
      assert.equal(far, 1, `move ${n} (${f}-${t}) slid in the rain`);
    });
    const fin = await p.finish();
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
    assert.equal(replay(p.army, fin.json.botArmy, m.moves, 1, NIGHTSTORM), winner);
    assert.equal((await p.state()).json.mission, NIGHTSTORM);
  }
  await s.close();
});

test("Night storm: a Scout slide is refused in the rain and allowed while it is dry", () => {
  const ctx: Ctx = { chainId: CHAIN_ID, game: GAME, botKey: BOT_KEY, rng: mulberry(3), now: () => 1_000_000, settleMargin: 120 };
  const p = new Player("http://unused", PLAYER, mulberry(8));
  const make = (token: string) => {
    const m = createMatch(ctx, token, PLAYER, p.playerRoot(), p.playerLeaves(), { layout: 1, ranked: false, botId: 0, mission: NIGHTSTORM }).state;
    bindChain(m, 1, { player: PLAYER, playerRoot: m.playerRoot, botRoot: m.botRoot, status: 0, deadline: 10 ** 9 });
    return m;
  };
  // put one of the player's Scouts on an empty row so that a slide of 2 tiles exists
  const slideFor = (m: ReturnType<typeof make>) => {
    const scout = m.board.findIndex((c) => c?.side === 1 && p.army.ranks[c.idx] === SCOUT);
    m.board[scout]!.rank = SCOUT; m.board[scout]!.seen = true;
    const tile = 26; // an empty tile in the middle rows, away from both armies
    m.board[tile] = m.board[scout]; m.board[scout] = null;
    return [tile, tile + 2] as [number, number]; // 26 -> 28, two steps along the row
  };
  const dry = make("dry");
  const [f, t] = slideFor(dry);
  assert.doesNotThrow(() => playerMove(dry, ctx, f, t), "a slide is fine while it is dry");

  const wet = make("wet");
  for (let i = 0; i < 4; i++) wet.moves.push([0, 1]); // four moves played: the rain has started
  const [wf, wt] = slideFor(wet);
  assert.throws(() => playerMove(wet, ctx, wf, wt), /illegal move/);
  assert.doesNotThrow(() => playerMove(wet, ctx, wf, wf + 1), "one step is fine in the rain");
});

test("missions the chain cannot play yet are refused", async () => {
  const s = await startServer(":memory:", 92);
  const p = new Player(s.base, PLAYER, mulberry(9));
  for (const mission of [5, 7, -1, "constructor", "1", 1.5]) {
    const r = await p.call("POST", "/v1/matches", { address: PLAYER, playerRoot: p.playerRoot(), playerLeaves: p.playerLeaves(), mission });
    assert.equal(r.status, 400, `mission ${mission}`);
  }
  // a ranked match is always Coastline, whatever is asked
  const r = await p.call("POST", "/v1/matches", { address: PLAYER, playerRoot: p.playerRoot(), playerLeaves: p.playerLeaves(), ranked: true, mission: NIGHTSTORM });
  assert.equal(r.status, 201);
  assert.equal(r.json.mission, 0);
  await s.close();
});

test("Rail yard: the server scores the tower like the contract and signs a game it accepts", async () => {
  const s = await startServer(":memory:", 95);
  let id = 200, byControl = 0, byHq = 0;
  for (let g = 0; g < 16; g++) {
    const p = new Player(s.base, PLAYER, mulberry(7000 + g));
    p.terms = { mission: RAILYARD, layout: 3, bot: g % 4 }; // the board asked for is ignored
    await start(p, s.chain, ++id);
    assert.equal(p.layout, 1, "Rail yard is played on the Coastline lakes");
    assert.equal(p.mission, RAILYARD);
    const winner = await p.play();
    if (!winner) continue;
    const m = s.store.get(p.token)!;
    if (p.reason === "Tower control") {
      byControl++;
      assert.equal(p.holds[winner], 5, "the winner has exactly 5 Control");
      assert.ok(p.holds[3 - winner]! < 5, "the loser has fewer");
      assert.deepEqual(m.control, p.holds);
    } else byHq++;
    const fin = await p.finish();
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
    assert.equal(replay(p.army, fin.json.botArmy, m.moves, 1, RAILYARD), winner);
    // the same game is not over under Coastline rules, unless the HQ fell
    if (p.reason === "Tower control") assert.throws(() => replay(p.army, fin.json.botArmy, m.moves, 1, 0), /game not finished/);
  }
  assert.ok(byControl > 0, `no game ended on Control (HQ: ${byHq})`);
  await s.close();
});

test("Rail yard: nothing scores outside the Rail yard", async () => {
  const s = await startServer(":memory:", 96);
  for (const mission of [0, NIGHTSTORM]) {
    const p = new Player(s.base, PLAYER, mulberry(77));
    p.terms = { mission };
    await start(p, s.chain, 300 + mission);
    await p.play();
    assert.deepEqual(p.holds, [0, 0, 0]);
    assert.notEqual(p.reason, "Tower control");
  }
  await s.close();
});

test("Enemy command: depots never move, two wrecked wins, and the contract rules agree", async () => {
  const s = await startServer(":memory:", 97);
  let id = 400, byDepots = 0;
  for (let g = 0; g < 16; g++) {
    const p = new Player(s.base, PLAYER, mulberry(9000 + g));
    p.terms = { mission: ENEMYCOMMAND, layout: 3, bot: g % 4 }; // the board asked for is ignored
    await start(p, s.chain, ++id);
    assert.equal(p.layout, 1, "Enemy command is played on the Coastline lakes");
    assert.equal(p.mission, ENEMYCOMMAND);
    const depotTiles = () => s.store.get(p.token)!.board.flatMap((c, t) => (c?.depot ? [t] : []));
    assert.equal(depotTiles().length, 3, "three depots at the start");
    p.aim = depotTiles;
    const winner = await p.play();
    if (!winner) continue;
    const m = s.store.get(p.token)!;
    // which pieces were depots, by army index: none of them ever moved, and the player was never told
    const depots = new Set(m.board.flatMap((c) => (c?.depot ? [c.idx] : [])));
    assert.ok(!p.raw.join("\n").includes("depot"), "the server never says which Scouts are depots");
    const fin = await p.finish();
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
    const bot: Army = fin.json.botArmy;
    assert.equal(replay(p.army, bot, m.moves, 1, ENEMYCOMMAND), winner);
    // the depots are the bot's first three Scouts, by index
    const firstThree = bot.ranks.flatMap((r, i) => (r === SCOUT ? [i] : [])).slice(0, 3);
    if (depots.size === 3) assert.deepEqual([...depots].sort((a, b) => a - b), firstThree);
    if (p.reason === "Depots wrecked") {
      byDepots++;
      assert.equal(winner, 1);
      assert.equal(m.wrecked, 2);
      assert.equal(p.wrecked, 2);
      // the same game is not over under Coastline rules
      assert.throws(() => replay(p.army, bot, m.moves, 1, 0), /game not finished/);
    }
  }
  assert.ok(byDepots > 0, "no game ended on the depots");
  await s.close();
});

test("Enemy command: a depot has no legal moves, any other Scout does", () => {
  const b: Board = Array(48).fill(null);
  b[20] = { side: 2, rank: SCOUT, kills: 0, depot: true };
  b[21] = { side: 2, rank: SCOUT, kills: 0 };
  const from = (t: number) => legalMoves(b, 2, 1).filter(([f]) => f === t).length;
  assert.equal(from(20), 0, "the depot stays put");
  assert.ok(from(21) > 0, "another Scout moves");
  assert.equal(legalMoves(b, 1, 1).length, 0);
});

test("Extraction: the General on the line wins, the General lost loses, and the contract rules agree", async () => {
  const s = await startServer(":memory:", 98);
  let id = 500, line = 0, lost = 0;
  for (let g = 0; g < 20; g++) {
    const p = new Player(s.base, PLAYER, mulberry(11000 + g));
    p.terms = { mission: EXTRACTION, layout: 3, bot: g % 4 }; // the board asked for is ignored
    p.escort = g % 2 === 0; // the others leave the General to fend for himself
    await start(p, s.chain, ++id);
    assert.equal(p.layout, 1, "Extraction is played on the Coastline lakes");
    assert.equal(p.mission, EXTRACTION);
    const winner = await p.play();
    if (!winner) continue;
    const m = s.store.get(p.token)!;
    const fin = await p.finish();
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
    assert.equal(replay(p.army, fin.json.botArmy, m.moves, 1, EXTRACTION), winner);
    if (p.reason === "The General reached the line") {
      line++;
      assert.equal(winner, 1);
      assert.throws(() => replay(p.army, fin.json.botArmy, m.moves, 1, 0), /game not finished/);
    } else if (p.reason === "The General was lost") {
      lost++;
      assert.equal(winner, 2);
    }
  }
  assert.ok(line > 0, "no game ended with the General on the line");
  assert.ok(lost > 0, "no game ended with the General lost");
  await s.close();
});

test("Extraction: a General that is not the first one is never signed", async () => {
  const s = await startServer(":memory:", 99);
  const p = new Player(s.base, PLAYER, mulberry(12));
  // name a Scout instead of the first General
  p.terms = { mission: EXTRACTION, vip: p.army.ranks.indexOf(SCOUT) };
  await start(p, s.chain, 600);
  const winner = await p.play();
  assert.ok(winner, "the game ended");
  const fin = await p.finish();
  assert.equal(fin.status, 409);
  assert.match(fin.json.error, /first General/);
  await s.close();
});

test("Extraction needs the General named, and only a real index", async () => {
  const s = await startServer(":memory:", 100);
  const p = new Player(s.base, PLAYER, mulberry(13));
  const body = { address: PLAYER, playerRoot: p.playerRoot(), playerLeaves: p.playerLeaves(), mission: EXTRACTION };
  for (const vip of [undefined, 16, -1, 1.5, "3"]) {
    const r = await p.call("POST", "/v1/matches", { ...body, ...(vip === undefined ? {} : { vip }) });
    assert.equal(r.status, 400, `vip ${String(vip)}`);
  }
  const ok = await p.call("POST", "/v1/matches", { ...body, vip: p.army.ranks.indexOf(8) });
  assert.equal(ok.status, 201);
  await s.close();
});
