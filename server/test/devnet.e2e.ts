// End to end on a local devnet: the real CipherGame contract, the real server, a test player.
// Every match is started with start_match, played through the server, and settled with the server's signature.
//   starknet-devnet --seed 0      (another terminal)
//   npm run build && npm run e2e:server
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Account, RpcProvider } from "starknet";
import { declareAndDeploy, getMatch, send, startedId } from "../../scripts/lib.js";
import { createHandler, sweepOnce } from "../src/http.js";
import { rpcChain } from "../src/chain.js";
import { Store } from "../src/store.js";
import { mulberry } from "./harness.js";
import { Player } from "./player.js";

const RPC = process.env.DEVNET_URL ?? "http://127.0.0.1:5050";
const devnet = async (method: string, params: unknown = {}) =>
  ((await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any).result;

const provider = new RpcProvider({ nodeUrl: RPC });
const [owner, player, sweeper] = (await devnet("devnet_getPredeployedAccounts")) as { address: string; private_key: string }[];
const acct = (a: { address: string; private_key: string }) => new Account({ provider, address: a.address, signer: a.private_key });
const ownerAcct = acct(owner!), playerAcct = acct(player!);

const botKey = "0x1234567";
const { address: game } = await declareAndDeploy(ownerAcct, provider, owner!.address, botKey, 7200);
const chain = rpcChain(RPC, game, { address: sweeper!.address, privateKey: sweeper!.private_key });
const store = new Store(":memory:");
const ctx = { chainId: await provider.getChainId(), game, botKey, rng: mulberry(42), now: () => Math.floor(Date.now() / 1000), settleMargin: 120 };
const server = http.createServer(createHandler({ store, chain, ctx, corsOrigins: [] }));
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const startOnchain = async (p: Player) => {
  const c = await p.create();
  const receipt = await send(playerAcct, provider, game, "start_match", [p.playerRoot(), c.botRoot, c.layout, c.mission ?? 0, c.ranked ? 1 : 0, c.bot, c.signature.r, c.signature.s]);
  const id = startedId(receipt, game);
  assert.equal((await p.started(id)).status, 200);
  return id;
};

const results = { player: 0, bot: 0 };
for (let g = 1; g <= 8; g++) {
  const p = new Player(base, playerAcct.address, mulberry(1000 + g));
  const id = await startOnchain(p);
  const winner = await p.play();
  assert.ok(winner > 0, "game stalled");
  const fin = await p.finish();
  assert.equal(fin.status, 200, JSON.stringify(fin.json));
  const receipt = await send(playerAcct, provider, game, "settle_match", fin.json.calldata);
  const onchain = await getMatch(provider, game, id);
  assert.equal(onchain.status, winner, "the contract and the server disagree on the winner");
  results[winner === 1 ? "player" : "bot"]++;
  console.log(`game ${g}: match ${id}, ${fin.json.moveCount} moves, ${winner === 1 ? "player" : "bot"} won, settled onchain (L2 gas ${Number(receipt.execution_resources.l2_gas).toLocaleString("en-US")})`);
}
assert.ok(results.player > 0 && results.bot > 0, "expected both outcomes");

// Night storm: Scouts are grounded in the rain, and the contract must agree with the server on every move
for (let g = 1; g <= 6; g++) {
  const p = new Player(base, playerAcct.address, mulberry(3000 + g));
  p.terms = { mission: 4, bot: g % 4 };
  const id = await startOnchain(p);
  const onchainMatch = await getMatch(provider, game, id);
  assert.deepEqual([onchainMatch.layout, onchainMatch.mission], [1, 4]);
  const winner = await p.play();
  assert.ok(winner > 0, "game stalled");
  const fin = await p.finish();
  assert.equal(fin.status, 200, JSON.stringify(fin.json));
  await send(playerAcct, provider, game, "settle_match", fin.json.calldata);
  assert.equal((await getMatch(provider, game, id)).status, winner, "the contract and the server disagree on a Night storm game");
  console.log(`night storm ${g}: match ${id}, ${fin.json.moveCount} moves, ${winner === 1 ? "player" : "bot"} won, settled onchain`);
}

// Rail yard: Control from the tower decides most games, and the contract must score it exactly as the server does
let control = 0;
for (let g = 1; g <= 8; g++) {
  const p = new Player(base, playerAcct.address, mulberry(4000 + g));
  p.terms = { mission: 1, bot: g % 4 };
  const id = await startOnchain(p);
  const onchainMatch = await getMatch(provider, game, id);
  assert.deepEqual([onchainMatch.layout, onchainMatch.mission], [1, 1]);
  const winner = await p.play();
  assert.ok(winner > 0, "game stalled");
  if (p.reason === "Tower control") control++;
  const fin = await p.finish();
  assert.equal(fin.status, 200, JSON.stringify(fin.json));
  await send(playerAcct, provider, game, "settle_match", fin.json.calldata);
  assert.equal((await getMatch(provider, game, id)).status, winner, "the contract and the server disagree on a Rail yard game");
  console.log(`rail yard ${g}: match ${id}, ${fin.json.moveCount} moves, ${winner === 1 ? "player" : "bot"} won${p.reason ? ` (${p.reason})` : ""}, settled onchain`);
}
assert.ok(control > 0, "no Rail yard game ended on Control");

// a game that is never finished: after the deadline the server records the loss
const lapsed = new Player(base, playerAcct.address, mulberry(9999));
const lapsedId = await startOnchain(lapsed);
await devnet("devnet_increaseTime", { time: 7300 });
await devnet("devnet_createBlock");
assert.equal(await sweepOnce(store, chain), 1);
assert.equal((await getMatch(provider, game, lapsedId)).status, 3);
console.log(`match ${lapsedId} lapsed: the server called claim_timeout, recorded as a loss`);

// the contract refuses a signature for a game the server did not play (a made-up move list)
const cheat = new Player(base, playerAcct.address, mulberry(4242));
const cheatId = await startOnchain(cheat);
const winner = await cheat.play();
const fin = (await cheat.finish()).json;
const tampered = [...fin.calldata];
tampered[1] = String(Number(tampered[1]) - 1); // claim one move fewer
await assert.rejects(send(playerAcct, provider, game, "settle_match", tampered), /./);
assert.equal((await getMatch(provider, game, cheatId)).status, 0, "a tampered settle changed nothing");
await send(playerAcct, provider, game, "settle_match", fin.calldata);
assert.equal((await getMatch(provider, game, cheatId)).status, winner);
console.log("a tampered move list was rejected by the contract; the real one settled");

console.log(`\nALL STEPS PASSED (player won ${results.player}, bot won ${results.bot})`);
server.close(); store.close();
process.exit(0);
