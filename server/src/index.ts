// npm run server
import fs from "node:fs";
import http from "node:http";
import { ec, RpcProvider } from "starknet";
import { privyAuth } from "./auth.js";
import { rpcChain } from "./chain.js";
import { createHandler, sweepOnce } from "./http.js";
import { sweepDuels } from "./duel.js";
import { Store } from "./store.js";

const envFile = new URL("../../.env", import.meta.url);
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const need = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`${n} is missing from .env (see server/README.md)`); return v; };

const deployment = new URL("../../deployments/sepolia.json", import.meta.url);
const game = process.env.GAME_ADDRESS ?? (fs.existsSync(deployment) ? JSON.parse(fs.readFileSync(deployment, "utf8")).address : need("GAME_ADDRESS"));
const botKey = need("BOT_PRIVATE_KEY");
const gasAddress = process.env.SWEEPER_ADDRESS ?? process.env.DEPLOYER_ADDRESS;
const gasKey = process.env.SWEEPER_PRIVATE_KEY ?? process.env.DEPLOYER_PRIVATE_KEY;
const chain = rpcChain(need("RPC_URL"), game, gasAddress && gasKey ? { address: gasAddress, privateKey: gasKey } : undefined, Number(process.env.START_BLOCK ?? 0));
const chainId = await new RpcProvider({ nodeUrl: need("RPC_URL") }).getChainId();

// If the owner rotated the bot key onchain, this server must run with the new one.
const onchainKey = await chain.getBotKey!();
if (BigInt(onchainKey) !== BigInt(ec.starkCurve.getStarkKey(botKey))) {
  throw new Error("BOT_PRIVATE_KEY does not match the bot key set in the contract. Fix .env before starting.");
}

const privyId = process.env.PRIVY_APP_ID;
const privyKey = process.env.PRIVY_VERIFICATION_KEY;
if (!!privyId !== !!privyKey) throw new Error("Set both PRIVY_APP_ID and PRIVY_VERIFICATION_KEY in .env, or neither.");
const auth = privyId && privyKey ? privyAuth(privyId, privyKey) : undefined;
if (!auth) console.warn("WARNING: login check is OFF (no PRIVY_APP_ID). Anyone can create matches.");

const store = new Store(process.env.DB_PATH ?? "cipher-matches.db");
const handler = createHandler({
  store, chain,
  ctx: {
    chainId, game, botKey,
    rng: () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32,
    now: () => Math.floor(Date.now() / 1000),
    settleMargin: Number(process.env.SETTLE_MARGIN ?? 120),
  },
  auth,
  guestLimits: { perHour: Number(process.env.GUEST_PER_HOUR ?? 5), perDay: Number(process.env.GUEST_PER_DAY ?? 500) },
  trustProxy: process.env.TRUST_PROXY === "1",
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:5173").split(",").map((s) => s.trim()),
});
const port = Number(process.env.PORT ?? 8790);
http.createServer(handler).listen(port, () => console.log(`cipher match server on :${port}, game ${game}${chain.claimTimeout ? "" : " (no gas account: lapsed matches will not be recorded)"}`));
setInterval(() => sweepOnce(store, chain).then((n) => n && console.log(`recorded ${n} lapsed match(es)`)).catch(console.error), 60_000);
setInterval(() => sweepDuels(chain).then((n) => n && console.log(`settled ${n} stalled duel(s)`)).catch(console.error), 60_000);
