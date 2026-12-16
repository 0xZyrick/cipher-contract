// npm run build && npm run upgrade:sepolia
import fs from "node:fs";
import { DEPLOYMENT_FILE, open } from "./env.js";
import { artifact, send } from "./lib.js";

const { provider, account } = await open();
const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT_FILE, "utf8"));
const declared = await account.declareIfNot({
  contract: artifact("contract_class"),
  casm: artifact("compiled_contract_class"),
});
if (declared.transaction_hash) await provider.waitForTransaction(declared.transaction_hash);

await send(account, provider, deployment.address, "upgrade", [declared.class_hash]);
fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify({
  ...deployment,
  classHash: declared.class_hash,
}, null, 2) + "\n");
console.log(`CipherGame upgraded at ${deployment.address} to class ${declared.class_hash}`);
