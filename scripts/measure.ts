// Deploys on a local devnet, settles games of several lengths and prints the receipts.
// Start the devnet first:  starknet-devnet --seed 0
//   npm run build && npm run measure
import { Account, RpcProvider } from "starknet";
import { generate } from "../reference/generate.js";
import { declareAndDeploy, getMatch, settleMatch, startMatch } from "./lib.js";

const RPC = process.env.DEVNET_URL ?? "http://127.0.0.1:5050";
/** Starknet 0.14.4 mainnet limits (docs.starknet.io, chain information). */
const MAX_L2_GAS = 1_110_000_000, MAX_CALLDATA = 5000;

const provider = new RpcProvider({ nodeUrl: RPC });
const rpc = async (method: string) =>
  (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) })).json() as any).result;
const [funded] = await rpc("devnet_getPredeployedAccounts");
const account = new Account({ provider, address: funded.address, signer: funded.private_key });

const botKey = "0x1234567";
const { address: game } = await declareAndDeploy(account, provider, account.address, botKey, 7200);

console.log("| moves | settle calldata (felts) | settle L2 gas | share of tx limit | start_match L2 gas |");
console.log("|---|---|---|---|---|");
for (const [seed, length] of [[21, 20], [22, 50], [23, 100], [24, 300], [25, 500], [26, 1000]]) {
  // the contract caps a game at 1000 moves, so the last case aims a little under it
  const g = generate(seed!, Math.min(length!, 960));
  const started = await startMatch(account, provider, game, botKey, g);
  const { receipt, felts } = await settleMatch(account, provider, game, botKey, started.id, g);
  if ((await getMatch(provider, game, started.id)).status !== g.winner) throw new Error("chain and engine disagree on the winner");
  const gas = receipt.execution_resources.l2_gas;
  if (felts > MAX_CALLDATA || gas > MAX_L2_GAS) throw new Error("over the network limit");
  console.log(`| ${g.moves.length} | ${felts} | ${gas.toLocaleString("en-US")} | ${((100 * gas) / MAX_L2_GAS).toFixed(1)}% | ${started.receipt.execution_resources.l2_gas.toLocaleString("en-US")} |`);
}
