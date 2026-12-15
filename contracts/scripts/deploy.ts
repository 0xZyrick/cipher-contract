// npm run build && npm run deploy:sepolia
import fs from "node:fs";
import { declareAndDeploy } from "./lib.js";
import { DEPLOYMENT_FILE, open } from "./env.js";

const { provider, account, botKey } = await open();
const matchSeconds = Number(process.env.MATCH_SECONDS ?? 7200);
const { classHash, address } = await declareAndDeploy(account, provider, account.address, botKey, matchSeconds);
fs.mkdirSync(new URL(".", DEPLOYMENT_FILE), { recursive: true });
fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify({ classHash, address, owner: account.address, matchSeconds }, null, 2) + "\n");
console.log(`CipherGame deployed at ${address}\nSaved to deployments/sepolia.json`);
