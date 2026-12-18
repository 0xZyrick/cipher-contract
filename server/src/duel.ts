// Duels: the server's part is small on purpose. The contract decides everything; this only
//   1. carries messages between the two players (a mailbox per duel), and
//   2. lists the duels that are open to join, read straight from the chain.
// It cannot forge a move or a result: moves are signed with keys the contract holds, every revealed piece is checked
// against an army root on-chain, and the contract replays the game itself. A relay that goes down or lies can only
// stop a game, and then the turn clock on-chain decides it.
import { ApiError } from "./types.js";
import type { Chain, OnchainDuel } from "./chain.js";
import type { Store } from "./store.js";

const MAX_MSG = 24 * 1024;
const MAX_PER_DUEL = 4000;
const KINDS = new Set(["hello", "move", "defend", "army"]);

export interface Posted { seq: number; side: 1 | 2; body: unknown }

export function duelRelay(store: Store, chain: Chain, now: () => number) {
  const waiters = new Map<number, Set<() => void>>();
  const seen = new Map<number, { at: number; duel: OnchainDuel }>();
  const onchain = async (id: number): Promise<OnchainDuel> => {
    const hit = seen.get(id);
    if (hit && now() - hit.at < 15) return hit.duel;
    if (!chain.getDuel) throw new ApiError(503, "duels are not available on this server");
    const duel = await chain.getDuel(id);
    seen.set(id, { at: now(), duel });
    return duel;
  };
  const wake = (id: number) => { for (const w of waiters.get(id) ?? []) w(); };

  return {
    async post(id: number, side: unknown, body: any) {
      if (!Number.isInteger(id) || id < 1) throw new ApiError(400, "bad duel id");
      if (side !== 1 && side !== 2) throw new ApiError(400, "side must be 1 or 2");
      if (!body || typeof body.t !== "string" || !KINDS.has(body.t)) throw new ApiError(400, "unknown message");
      if (JSON.stringify(body).length > MAX_MSG) throw new ApiError(413, "message too large");
      // only duels that exist and are not over have a mailbox
      const d = await onchain(id);
      if (!d.creator || BigInt(d.creator) === 0n) throw new ApiError(404, "no such duel");
      if (d.status > 2) throw new ApiError(409, "that duel is over");
      if (store.duelCount(id) >= MAX_PER_DUEL) throw new ApiError(429, "too many messages in this duel");
      const seq = store.duelPost(id, side, JSON.stringify(body));
      wake(id);
      return { seq };
    },
    async poll(id: number, after: number, waitSec: number): Promise<Posted[]> {
      let rows = store.duelMessages(id, after);
      if (rows.length || waitSec <= 0) return rows;
      await new Promise<void>((resolve) => {
        const set = waiters.get(id) ?? new Set();
        waiters.set(id, set);
        const done = () => { clearTimeout(t); set.delete(done); resolve(); };
        const t = setTimeout(done, Math.min(waitSec, 25) * 1000);
        set.add(done);
      });
      return store.duelMessages(id, after);
    },
    /** Open, public duels, newest first. Scans the last few ids; the chain is the only source. */
    async open(limit = 30, window = 60) {
      if (!chain.duelCount || !chain.getDuel) return [];
      const count = await chain.duelCount();
      const t = await chain.now();
      const out: (OnchainDuel & { id: number })[] = [];
      for (let id = count; id >= 1 && id > count - window && out.length < limit; id--) {
        const d = await chain.getDuel(id);
        if (d.status === 0 && d.deadline > t && BigInt(d.invite) === 0n) out.push({ ...d, id });
      }
      return out;
    },
  };
}

/** Records the outcome of duels nobody finished: open ones nobody joined, and clocks that ran out. */
export async function sweepDuels(chain: Chain, window = 200): Promise<number> {
  if (!chain.duelCount || !chain.getDuel) return 0;
  const count = await chain.duelCount();
  const t = await chain.now();
  let done = 0;
  for (let id = count; id >= 1 && id > count - window; id--) {
    try {
      const d = await chain.getDuel(id);
      if (d.status === 0 && t > d.deadline && chain.expireDuel) { await chain.expireDuel(id); done++; }
      else if ((d.status === 1 || d.status === 2) && d.waitingOn !== 0 && t > d.clockEnd && chain.claimDuelTimeout) { await chain.claimDuelTimeout(id); done++; }
      else if (d.status === 1 && d.waitingOn === 0 && t > d.deadline && chain.expireDuel) { await chain.expireDuel(id); done++; }
    } catch (e) { console.error(`duel sweep ${id}:`, e); }
  }
  return done;
}
