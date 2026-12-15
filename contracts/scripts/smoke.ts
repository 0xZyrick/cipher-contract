// npm run smoke:sepolia  (after deploy). Settles one match, quits one and voids one.
import assert from "node:assert/strict";
import fs from "node:fs";
import { generate } from "../reference/generate.js";
import { DEPLOYMENT_FILE, open } from "./env.js";
import { getMatch, send, settleMatch, startMatch } from "./lib.js";

const { provider, account, botKey } = await open();
const { address: game } = JSON.parse(fs.readFileSync(DEPLOYMENT_FILE, "utf8"));
// a new seed every run: the contract accepts each bot army only once
const seed = Date.now() % 100000;
const strk = (r: any) => (Number(BigInt(r.actual_fee.amount)) / 1e18).toFixed(4) + " STRK";

const played = generate(seed, 120);
const first = await startMatch(account, provider, game, botKey, played);
console.log(`1. start_match   match ${first.id}  fee ${strk(first.receipt)}  ${first.receipt.transaction_hash}`);
const settled = await settleMatch(account, provider, game, botKey, first.id, played);
assert.equal((await getMatch(provider, game, first.id)).status, played.winner);
console.log(`2. settle_match  ${played.moves.length} moves  fee ${strk(settled.receipt)}  ${settled.receipt.transaction_hash}`);

const second = await startMatch(account, provider, game, botKey, generate(seed + 1, 20));
await send(account, provider, game, "abandon_match", [second.id]);
assert.equal((await getMatch(provider, game, second.id)).status, 3);
console.log(`3. abandon_match match ${second.id} recorded as a loss`);

await send(account, provider, game, "void_match", [second.id]);
assert.equal((await getMatch(provider, game, second.id)).status, 4);
console.log(`4. void_match    match ${second.id} voided by the owner\n\nALL STEPS PASSED`);
