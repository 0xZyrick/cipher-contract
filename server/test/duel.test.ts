import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeChain, fakeDuel, startServer } from "./harness.js";
import { sweepDuels } from "../src/duel.js";

const post = (base: string, id: number, side: number, body: unknown) =>
  fetch(`${base}/v1/duels/${id}/msg`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ side, body }) });

test("the relay carries messages in order and only for live duels", async () => {
  const chain = new FakeChain();
  chain.duels.set(1, fakeDuel());
  chain.duels.set(2, fakeDuel({ status: 3 })); // over
  const s = await startServer(":memory:", 1, chain);
  try {
    assert.equal((await post(s.base, 1, 1, { t: "hello", leaves: [] })).status, 201);
    assert.equal((await post(s.base, 1, 2, { t: "move", n: 1 })).status, 201);
    assert.equal((await post(s.base, 1, 2, { t: "nonsense" })).status, 400);
    assert.equal((await post(s.base, 2, 1, { t: "hello" })).status, 409);
    assert.equal((await post(s.base, 9, 1, { t: "hello" })).status, 404);
    const all = await (await fetch(`${s.base}/v1/duels/1/msgs?after=0`)).json() as { messages: { seq: number; side: number }[] };
    assert.deepEqual(all.messages.map((m) => [m.seq, m.side]), [[1, 1], [2, 2]]);
    const rest = await (await fetch(`${s.base}/v1/duels/1/msgs?after=1`)).json() as { messages: unknown[] };
    assert.equal(rest.messages.length, 1);
  } finally { await s.close(); }
});

test("a long poll returns as soon as a message arrives", async () => {
  const chain = new FakeChain();
  chain.duels.set(1, fakeDuel());
  const s = await startServer(":memory:", 1, chain);
  try {
    const waiting = fetch(`${s.base}/v1/duels/1/msgs?after=0&wait=10`).then((r) => r.json()) as Promise<{ messages: unknown[] }>;
    await new Promise((r) => setTimeout(r, 50));
    await post(s.base, 1, 1, { t: "hello", leaves: [] });
    assert.equal((await waiting).messages.length, 1);
  } finally { await s.close(); }
});

test("the lobby lists public open duels only", async () => {
  const chain = new FakeChain();
  chain.duels.set(1, fakeDuel({ status: 0 }));
  chain.duels.set(2, fakeDuel({ status: 0, invite: "0xabc" })); // private
  chain.duels.set(3, fakeDuel({ status: 0, deadline: 5 }));     // lapsed
  chain.duels.set(4, fakeDuel({ status: 1 }));                  // being played
  const s = await startServer(":memory:", 1, chain);
  try {
    const r = await (await fetch(`${s.base}/v1/duels/open`)).json() as { duels: { id: number }[] };
    assert.deepEqual(r.duels.map((d) => d.id), [1]);
  } finally { await s.close(); }
});

test("the sweeper times out a stalled clock and voids an unjoined duel", async () => {
  const chain = new FakeChain() as FakeChain & { expireDuel: (id: number) => Promise<string>; claimDuelTimeout: (id: number) => Promise<string> };
  const calls: string[] = [];
  chain.expireDuel = async (id) => { calls.push(`expire ${id}`); return "0x"; };
  chain.claimDuelTimeout = async (id) => { calls.push(`claim ${id}`); return "0x"; };
  chain.duels.set(1, fakeDuel({ status: 0, deadline: 10 }));
  chain.duels.set(2, fakeDuel({ status: 1, waitingOn: 1, clockEnd: 10 }));
  chain.duels.set(3, fakeDuel({ status: 1, waitingOn: 1, clockEnd: 9_999_999 })); // clock still running
  assert.equal(await sweepDuels(chain), 2);
  assert.deepEqual(calls.sort(), ["claim 2", "expire 1"]);
});
