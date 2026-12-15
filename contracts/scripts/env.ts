// Reads .env and opens the deployer account. Refuses any chain but Sepolia.
import fs from "node:fs";
import { Account, RpcProvider, constants, stark } from "starknet";

export const ENV_FILE = new URL("../.env", import.meta.url);
export const DEPLOYMENT_FILE = new URL("../deployments/sepolia.json", import.meta.url);

export async function open() {
  if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  const need = (name: string) => {
    const v = process.env[name];
    if (!v) throw new Error(`${name} is missing from .env (see .env.example)`);
    return v;
  };
  const provider = new RpcProvider({ nodeUrl: need("RPC_URL") });
  const chainId = await provider.getChainId();
  // devnet reports the Sepolia chain id, so it passes this check too
  if (chainId !== constants.StarknetChainId.SN_SEPOLIA) throw new Error(`RPC_URL is not Starknet Sepolia (chain id ${chainId})`);
  const account = new Account({ provider, address: need("DEPLOYER_ADDRESS"), signer: need("DEPLOYER_PRIVATE_KEY") });

  // The bot key signs armies and games. Made once and kept in .env; the match server needs it later.
  if (!process.env.BOT_PRIVATE_KEY) {
    process.env.BOT_PRIVATE_KEY = stark.randomAddress();
    fs.appendFileSync(ENV_FILE, `\nBOT_PRIVATE_KEY=${process.env.BOT_PRIVATE_KEY}\n`, { mode: 0o600 });
    console.log("Made a new bot key and saved it to .env");
  }
  return { provider, account, botKey: process.env.BOT_PRIVATE_KEY };
}
