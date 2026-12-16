import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { SignJWT, exportSPKI, generateKeyPair } from "jose";
import { privyAuth } from "../src/auth.js";
import { createHandler } from "../src/http.js";
import { Store } from "../src/store.js";
import { Player } from "../test/player.js";
import { CHAIN_ID, BOT_KEY, FakeChain, GAME, mulberry } from "../test/harness.js";

const APP = "test-app-id";
const { publicKey, privateKey } = await generateKeyPair("ES256");
const pem = await exportSPKI(publicKey);
const other = await generateKeyPair("ES256");

const token = (sub: string, o: { aud?: string; iss?: string; exp?: string; key?: typeof privateKey } = {}) =>
  new SignJWT({}).setProtectedHeader({ alg: "ES256" }).setSubject(sub).setIssuer(o.iss ?? "privy.io").setAudience(o.aud ?? APP)
    .setIssuedAt().setExpirationTime(o.exp ?? "1h").sign(o.key ?? privateKey);

test("privyAuth accepts a good token and rejects forged, wrong-app and expired ones", async () => {
  const auth = privyAuth(APP, pem.replace(/\n/g, "\\n")); // also accepts the one-line .env form
  assert.equal(await auth.verify(await token("did:privy:abc")), "did:privy:abc");
  await assert.rejects(auth.verify(await token("did:privy:abc", { key: other.privateKey })));
  await assert.rejects(auth.verify(await token("did:privy:abc", { aud: "another-app" })));
  await assert.rejects(auth.verify(await token("did:privy:abc", { iss: "evil.example" })));
  await assert.rejects(auth.verify(await token("did:privy:abc", { exp: "-1m" })));
  await assert.rejects(auth.verify("not-a-token"));
});

async function serve() {
  const store = new Store(":memory:");
  const chain = new FakeChain();
  const ctx = { chainId: CHAIN_ID, game: GAME, botKey: BOT_KEY, rng: mulberry(3), now: () => chain.clock, settleMargin: 120 };
  const server = http.createServer(createHandler({ store, chain, ctx, corsOrigins: [], auth: privyAuth(APP, pem) }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: async () => { await new Promise((r) => server.close(r)); store.close(); } };
}

async function create(base: string, address: string, bearer?: string) {
  const p = new Player(base, address, mulberry(9));
  // Player.create() sends no headers, so post the same body by hand
  const body = { address, playerRoot: p.playerRoot(), playerLeaves: p.playerLeaves() };
  const res = await fetch(`${base}/v1/matches`, { method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as any };
}

test("creating a match needs a login, and a login can only ever use one address", async () => {
  const s = await serve();
  const A = "0xabc1", B = "0xabc2";
  assert.equal((await create(s.base, A)).status, 401, "no token");
  assert.equal((await create(s.base, A, "garbage")).status, 401, "bad token");
  assert.equal((await create(s.base, A, await token("did:privy:one"))).status, 201, "first use binds");
  assert.equal((await create(s.base, A, await token("did:privy:one"))).status, 201, "same login, same address");
  const other1 = await create(s.base, B, await token("did:privy:one"));
  assert.equal(other1.status, 403, "same login, different address");
  const other2 = await create(s.base, A, await token("did:privy:two"));
  assert.equal(other2.status, 403, "different login, address already taken");
  assert.equal((await create(s.base, B, await token("did:privy:two"))).status, 201);
  await s.close();
});
