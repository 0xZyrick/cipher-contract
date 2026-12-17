// Shared by the deploy, smoke and measure scripts.
import fs from "node:fs";
import { CallData, ec, json, type Account, type RpcProvider } from "starknet";
import { armyRoot, pack, poseidon, type Army, type Game } from "../reference/engine.js";

const span = (xs: (string | number)[]) => [xs.length, ...xs];
const armyCalldata = (a: Army) => [...span(a.ranks), ...span(a.salts)];
/** 'CIPHER_ARMY' and 'CIPHER_GAME' as felts. */
const ARMY_TAG = "0x4349504845525f41524d59";
const GAME_TAG = "0x4349504845525f47414d45";

export const artifact = (kind: "contract_class" | "compiled_contract_class") =>
  json.parse(fs.readFileSync(new URL(`../contracts/target/dev/cipher_game_CipherGame.${kind}.json`, import.meta.url), "utf8"));

export async function declareAndDeploy(account: Account, provider: RpcProvider, owner: string, botKey: string, matchSeconds: number) {
  const declared = await account.declareIfNot({ contract: artifact("contract_class"), casm: artifact("compiled_contract_class") });
  if (declared.transaction_hash) await provider.waitForTransaction(declared.transaction_hash);
  const deployed = await account.deployContract({
    classHash: declared.class_hash,
    constructorCalldata: [owner, ec.starkCurve.getStarkKey(botKey), matchSeconds],
  });
  await provider.waitForTransaction(deployed.transaction_hash);
  return { classHash: declared.class_hash, address: deployed.contract_address };
}

/** Sends one call to the game and returns its receipt, or throws with the revert reason. */
export async function send(account: Account, provider: RpcProvider, game: string, entrypoint: string, calldata: (string | number)[]) {
  const tx = await account.execute({ contractAddress: game, entrypoint, calldata: CallData.toCalldata(calldata) });
  const receipt: any = await provider.waitForTransaction(tx.transaction_hash);
  if (receipt.execution_status !== "SUCCEEDED") throw new Error(`${entrypoint}: ${receipt.revert_reason}`);
  return { ...receipt, transaction_hash: tx.transaction_hash };
}

export async function getMatch(provider: RpcProvider, game: string, id: number) {
  const [player, playerRoot, botRoot, status, deadline, layout, ranked, bot, mission] = await provider.callContract({
    contractAddress: game, entrypoint: "get_match", calldata: [String(id)],
  });
  return { player: player!, playerRoot: playerRoot!, botRoot: botRoot!, status: Number(status), deadline: Number(deadline), layout: Number(layout), ranked: Number(ranked) === 1, bot: Number(bot), mission: Number(mission) };
}

/** The match id from the MatchStarted event: its first key after the selector. */
export function startedId(receipt: any, game: string): number {
  const ev = receipt.events.find((e: any) => BigInt(e.from_address) === BigInt(game));
  return Number(ev.keys[1]);
}

/** Plays the bot server's part: sign the bot army, then send start_match. */
export async function startMatch(account: Account, provider: RpcProvider, game: string, botKey: string, g: Game) {
  const botRoot = armyRoot(g.away);
  const chainId = await provider.getChainId();
  const s = ec.starkCurve.sign(poseidon([ARMY_TAG, chainId, game, account.address, botRoot, g.layout, g.mission ?? 0, 0, 0]), botKey);
  const receipt = await send(account, provider, game, "start_match", [armyRoot(g.home), botRoot, g.layout, g.mission ?? 0, 0, 0, s.r.toString(), s.s.toString()]);
  return { id: startedId(receipt, game), receipt };
}

/** Signs the finished move list as the bot and settles. */
export async function settleMatch(account: Account, provider: RpcProvider, game: string, botKey: string, id: number, g: Game) {
  const moves = pack(g.moves);
  const chainId = await provider.getChainId();
  const message = poseidon([GAME_TAG, chainId, game, id, armyRoot(g.home), armyRoot(g.away), g.moves.length, poseidon(moves)]);
  const s = ec.starkCurve.sign(message, botKey);
  const calldata = [id, g.moves.length, ...span(moves), ...armyCalldata(g.home), ...armyCalldata(g.away), s.r.toString(), s.s.toString()];
  return { receipt: await send(account, provider, game, "settle_match", calldata), felts: calldata.length };
}
