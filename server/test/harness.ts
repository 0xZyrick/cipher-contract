import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHandler } from "../src/http.js";
import { Store } from "../src/store.js";
import type { Chain, OnchainMatch } from "../src/chain.js";
import type { Ctx } from "../src/types.js";

export function mulberry(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const BOT_KEY = "0x1234567";
export const GAME = "0x123abc";
export const CHAIN_ID = "0x534e5f5345504f4c4941";

/** A stand-in for the chain: tests write the "onchain" matches themselves. */
export class FakeChain implements Chain {
  matches = new Map<number, OnchainMatch>();
  clock = 1_000_000;
  claimed: number[] = [];
  ratings = new Map<string, number>();
  events: import("../src/chain.js").RatingEvent[] = [];
  async ratingEvents(fromBlock: number) { return this.events.filter((e) => e.block >= fromBlock); }
  async getRating(player: string) { return this.ratings.get(player) ?? 1000; }
  async getMatch(id: number) { return this.matches.get(id) ?? { player: "0x0", playerRoot: "0x0", botRoot: "0x0", status: 0, deadline: 0 }; }
  async now() { return this.clock; }
  async claimTimeout(id: number) { this.claimed.push(id); this.matches.get(id)!.status = 3; return "0xtx"; }
}

export async function startServer(dbPath = ":memory:", seed = 1, chain = new FakeChain()) {
  const store = new Store(dbPath);
  const ctx: Ctx = { chainId: CHAIN_ID, game: GAME, botKey: BOT_KEY, rng: mulberry(seed), now: () => chain.clock, settleMargin: 120 };
  const server = http.createServer(createHandler({ store, chain, ctx, corsOrigins: [] }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, store, chain, ctx, close: async () => { await new Promise((r) => server.close(r)); store.close(); } };
}
