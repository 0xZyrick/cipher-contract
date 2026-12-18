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
  duels = new Map<number, import("../src/chain.js").OnchainDuel>();
  async getDuel(id: number) { return this.duels.get(id) ?? fakeDuel({ creator: "0x0", status: 0 }); }
  async duelCount() { return this.duels.size; }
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

/** Duels on the fake chain: tests write the "onchain" duel themselves. */
export function fakeDuel(over: Partial<import("../src/chain.js").OnchainDuel> = {}): import("../src/chain.js").OnchainDuel {
  return {
    creator: "0x99", joiner: "0x98", creatorRoot: "0x1", joinerRoot: "0x2", creatorKey: "0x3", joinerKey: "0x4", status: 1, layout: 1, mission: 0,
    ranked: false, ratingGap: 0, creatorRating: 1000, invite: "0x0", created: 0, deadline: 2_000_000, anchorN: 0, anchorHash: "0x0", waitingOn: 0, clockEnd: 0, demand: 255,
    ...over,
  };
}
