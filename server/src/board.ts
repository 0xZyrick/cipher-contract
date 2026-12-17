// The leaderboard, built from the contract's RatingChanged events. The chain is the source of truth: these tables are a
// cache that can be deleted and rebuilt. Display names are the one thing only this server holds.
import type { Chain, RatingEvent } from "./chain.js";
import type { Store } from "./store.js";

export async function syncBoard(store: Store, chain: Chain): Promise<void> {
  const events: RatingEvent[] = await chain.ratingEvents(store.boardCursor());
  for (const e of events) store.applyRating(e);
}

/** Syncs at most once per `everyMs`; concurrent requests share one run. A failed sync leaves the cached board. */
export function boardSyncer(store: Store, chain: Chain, everyMs = 5000) {
  let running: Promise<void> | null = null;
  let last = 0;
  return () => {
    if (running) return running;
    if (Date.now() - last < everyMs) return Promise.resolve();
    running = syncBoard(store, chain)
      .catch((e) => console.error("leaderboard sync:", e))
      .finally(() => { last = Date.now(); running = null; });
    return running;
  };
}
