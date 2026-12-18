// Reads the CipherGame contract and, optionally, calls claim_timeout. Behind an interface so tests can fake it.
import { Account, RpcProvider, hash } from "starknet";

export interface OnchainMatch { player: string; playerRoot: string; botRoot: string; status: number; deadline: number }
export interface RatingEvent { player: string; matchId: number; rating: number; wins: number; losses: number; block: number }
export interface OnchainDuel {
  creator: string; joiner: string; creatorRoot: string; joinerRoot: string; creatorKey: string; joinerKey: string;
  status: number; layout: number; mission: number; ranked: boolean; ratingGap: number; creatorRating: number; invite: string;
  created: number; deadline: number; anchorN: number; anchorHash: string; waitingOn: number; clockEnd: number; demand: number;
}
export interface Chain {
  /** Duels. Absent on a chain whose contract has not been upgraded yet. */
  getDuel?(id: number): Promise<OnchainDuel>;
  duelCount?(): Promise<number>;
  expireDuel?(id: number): Promise<string>;
  claimDuelTimeout?(id: number): Promise<string>;
  /** RatingChanged events from this block on, oldest first. */
  ratingEvents(fromBlock: number): Promise<RatingEvent[]>;
  getMatch(id: number): Promise<OnchainMatch>;
  /** The latest block's timestamp. */
  now(): Promise<number>;
  /** Anyone may call it after the deadline. Absent when the server has no gas account. */
  claimTimeout?(id: number): Promise<string>;
  getBotKey?(): Promise<string>;
  /** The player's ranked rating, which decides which bot a ranked match is against. */
  getRating(player: string): Promise<number>;
}

export function rpcChain(rpcUrl: string, game: string, gas?: { address: string; privateKey: string }, startBlock = 0): Chain & { provider: RpcProvider } {
  const provider = new RpcProvider({ nodeUrl: rpcUrl });
  const account = gas ? new Account({ provider, address: gas.address, signer: gas.privateKey }) : null;
  return {
    provider,
    async getMatch(id) {
      const [player, playerRoot, botRoot, status, deadline] = await provider.callContract({ contractAddress: game, entrypoint: "get_match", calldata: [String(id)] });
      return { player: player!, playerRoot: playerRoot!, botRoot: botRoot!, status: Number(status), deadline: Number(deadline) };
    },
    async getRating(player) {
      return Number((await provider.callContract({ contractAddress: game, entrypoint: "get_rating", calldata: [player] }))[0]);
    },
    async ratingEvents(fromBlock) {
      const out: RatingEvent[] = [];
      let token: string | undefined;
      do {
        const page = await provider.getEvents({
          address: game, keys: [[hash.getSelectorFromName("RatingChanged")]], chunk_size: 100,
          from_block: { block_number: Math.max(fromBlock, startBlock) }, to_block: "latest",
          ...(token ? { continuation_token: token } : {}),
        });
        for (const e of page.events) {
          const [matchId, rating, wins, losses] = e.data.map(Number);
          out.push({ player: "0x" + BigInt(e.keys[1]!).toString(16), matchId: matchId!, rating: rating!, wins: wins!, losses: losses!, block: e.block_number ?? fromBlock });
        }
        token = page.continuation_token;
      } while (token);
      return out;
    },
    async getDuel(id) {
      const f = await provider.callContract({ contractAddress: game, entrypoint: "get_duel", calldata: [String(id)] });
      const n = (i: number) => Number(BigInt(f[i]!));
      return {
        creator: f[0]!, joiner: f[1]!, creatorRoot: f[2]!, joinerRoot: f[3]!, creatorKey: f[4]!, joinerKey: f[5]!, status: n(6), layout: n(7), mission: n(8),
        ranked: n(9) === 1, ratingGap: n(10), creatorRating: n(11), invite: f[12]!, created: n(13), deadline: n(14), anchorN: n(15), anchorHash: f[16]!,
        waitingOn: n(17), clockEnd: n(18), demand: n(19),
      };
    },
    async duelCount() { return Number((await provider.callContract({ contractAddress: game, entrypoint: "get_duel_count", calldata: [] }))[0]); },
    async now() { return (await provider.getBlock("latest")).timestamp; },
    async getBotKey() { return (await provider.callContract({ contractAddress: game, entrypoint: "get_bot_key", calldata: [] }))[0]!; },
    ...(account ? {
      async expireDuel(id: number) {
        const tx = await account.execute({ contractAddress: game, entrypoint: "expire_duel", calldata: [String(id)] });
        await provider.waitForTransaction(tx.transaction_hash);
        return tx.transaction_hash;
      },
      async claimDuelTimeout(id: number) {
        const tx = await account.execute({ contractAddress: game, entrypoint: "claim_duel_timeout", calldata: [String(id)] });
        await provider.waitForTransaction(tx.transaction_hash);
        return tx.transaction_hash;
      },
      async claimTimeout(id: number) {
        const tx = await account.execute({ contractAddress: game, entrypoint: "claim_timeout", calldata: [String(id)] });
        await provider.waitForTransaction(tx.transaction_hash);
        return tx.transaction_hash;
      },
    } : {}),
  };
}
