// Reads the CipherGame contract and, optionally, calls claim_timeout. Behind an interface so tests can fake it.
import { Account, RpcProvider } from "starknet";

export interface OnchainMatch { player: string; playerRoot: string; botRoot: string; status: number; deadline: number }
export interface Chain {
  getMatch(id: number): Promise<OnchainMatch>;
  /** The latest block's timestamp. */
  now(): Promise<number>;
  /** Anyone may call it after the deadline. Absent when the server has no gas account. */
  claimTimeout?(id: number): Promise<string>;
  getBotKey?(): Promise<string>;
}

export function rpcChain(rpcUrl: string, game: string, gas?: { address: string; privateKey: string }): Chain & { provider: RpcProvider } {
  const provider = new RpcProvider({ nodeUrl: rpcUrl });
  const account = gas ? new Account({ provider, address: gas.address, signer: gas.privateKey }) : null;
  return {
    provider,
    async getMatch(id) {
      const [player, playerRoot, botRoot, status, deadline] = await provider.callContract({ contractAddress: game, entrypoint: "get_match", calldata: [String(id)] });
      return { player: player!, playerRoot: playerRoot!, botRoot: botRoot!, status: Number(status), deadline: Number(deadline) };
    },
    async now() { return (await provider.getBlock("latest")).timestamp; },
    async getBotKey() { return (await provider.callContract({ contractAddress: game, entrypoint: "get_bot_key", calldata: [] }))[0]!; },
    ...(account ? {
      async claimTimeout(id: number) {
        const tx = await account.execute({ contractAddress: game, entrypoint: "claim_timeout", calldata: [String(id)] });
        await provider.waitForTransaction(tx.transaction_hash);
        return tx.transaction_hash;
      },
    } : {}),
  };
}
