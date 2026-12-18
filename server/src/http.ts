// HTTP API. Creating a match needs a Privy login (when switched on); after that the match token (a random secret) is the credential.
//
//   POST /v1/matches              { address, playerRoot, playerLeaves[16], ranked?, layout?, mission?, bot?, guest? }
//                                 mission 1 = Rail yard, 2 = Enemy command, 3 = Extraction (also needs vip: the index 0..15 of
//                                 your first General), 4 = Night storm (unranked; the server picks the board)
//                                 -> { token, layout, mission, ranked, bot, botRoot, botLeaves, signature }
//                                 needs `Authorization: Bearer <Privy access token>` when login is switched on,
//                                 except `guest: true` (unranked only, rate limited)
//   POST /v1/matches/:t/started   { matchId }            after start_match is confirmed onchain
//   GET  /v1/duels/open                                  public duels waiting for a second player (read from the chain)
//   POST /v1/duels/:id/msg        { side, body }         a message for the other player (move, defend, hello, army)
//   GET  /v1/duels/:id/msgs?after=N&wait=S               messages after N, waiting up to S seconds for one
//   GET  /v1/matches/:t                                  public state (hidden ranks never included)
//   POST /v1/matches/:t/move      { from, to, reveal? }  reveal = { index, rank, salt } of the moving piece
//   POST /v1/matches/:t/reveal    { index, rank, salt }  answers a bot attack ("pending")
//   POST /v1/matches/:t/pinned    { army }               "I have no legal move"
//   POST /v1/matches/:t/finish    { army }               -> settle_match calldata, signed by the bot
import { randomBytes } from "node:crypto";
import http from "node:http";
import { MISSION_LAYOUT, RANKED_LAYOUT, isMission, bindChain, createMatch, matchBot, finish, playerMove, playerPinned, playerReveal, publicView } from "./match.js";
import { COASTLINE } from "../../reference/engine.js";
import type { Auth } from "./auth.js";
import type { Chain } from "./chain.js";
import type { Store } from "./store.js";
import { boardSyncer } from "./board.js";
import { duelRelay } from "./duel.js";
import { ApiError, type Ctx, type MatchState, type Outcome } from "./types.js";

export interface Deps { store: Store; chain: Chain; ctx: Ctx; corsOrigins: string[]; /** Absent: anyone may create a match (local tests only). */ auth?: Auth; /** Caps on matches created without a login. Every one costs sponsored gas. */ guestLimits?: { perHour: number; perDay: number }; /** Behind a reverse proxy: read the caller's address from x-forwarded-for. */ trustProxy?: boolean }

const MAX_BODY = 64 * 1024;

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new ApiError(413, "body too large");
    chunks.push(c as Buffer);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new ApiError(400, "body is not JSON"); }
}

export function createHandler({ store, chain, ctx, corsOrigins, auth, guestLimits = { perHour: 5, perDay: 500 }, trustProxy = false }: Deps): http.RequestListener {
  const sync = boardSyncer(store, chain);
  const duels = duelRelay(store, chain, ctx.now);
  const address = (a: string | null) => {
    if (!a || !/^0x[0-9a-fA-F]{1,64}$/.test(a)) return null;
    return "0x" + BigInt(a).toString(16);
  };
  // In memory: a restart resets the counts.
  let guestLog: { ip: string; at: number }[] = [];
  const admitGuest = (req: http.IncomingMessage) => {
    const forwarded = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").pop()!.trim() : "";
    const ip = forwarded || req.socket.remoteAddress || "?";
    const now = ctx.now();
    guestLog = guestLog.filter((g) => now - g.at < 86400);
    if (guestLog.length >= guestLimits.perDay || guestLog.filter((g) => g.ip === ip && now - g.at < 3600).length >= guestLimits.perHour) {
      throw new ApiError(429, "too many guest matches, sign in to keep playing");
    }
    guestLog.push({ ip, at: now });
  };
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const load = (token: string): MatchState => {
    const m = store.get(token);
    if (!m) throw new ApiError(404, "no such match");
    return m;
  };
  const answer = (m: MatchState, o: Outcome) => {
    store.put(m);
    return { events: o.events, pending: o.pending, over: o.over, stalled: !!o.stalled, state: publicView(m) };
  };

  return async (req, res) => {
    const origin = req.headers.origin;
    const allowOrigin = origin
      ? corsOrigins.includes("*")
        ? "*"
        : corsOrigins.includes(origin)
          ? origin
          : null
      : null;
    if (allowOrigin) {
      res.setHeader("access-control-allow-origin", allowOrigin);
      res.setHeader("vary", "origin");
      res.setHeader("access-control-allow-headers", "content-type, authorization");
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    }
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

    try {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });
      if (req.method === "GET" && path === "/v1/leaderboard") {
        await sync();
        return send(res, 200, { top: store.top(50) });
      }
      const who = /^\/v1\/players\/(0x[0-9a-fA-F]{1,64})$/.exec(path);
      if (req.method === "GET" && who) {
        await sync();
        const a = address(who[1]!)!;
        // the rating comes straight from the contract, so it is current even before the next sync
        const r = await chain.getRating(a);
        const record = store.top(1_000_000).find((p) => p.address === a);
        return send(res, 200, { address: a, rating: r, wins: record?.wins ?? 0, losses: record?.losses ?? 0, position: store.countAbove(r) + 1, history: store.history(a, 8) });
      }
      if (req.method === "POST" && path === "/v1/matches") {
        const b = await readJson(req);
        const ranked = b.ranked === true;
        let userId: string | null = null;
        if (auth) {
          const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
          if (bearer) {
            try { userId = await auth.verify(bearer); } catch { throw new ApiError(401, "login expired or invalid, sign in again"); }
          } else if (b.guest !== true || ranked) {
            throw new ApiError(401, "sign in first");
          }
        }
        // Ranked terms are ours to decide, from the rating onchain. Unranked players may pick a board and a bot.
        if (b.mission !== undefined && !isMission(b.mission)) throw new ApiError(400, "that mission is not played onchain yet");
        const terms = ranked
          ? { ranked, layout: RANKED_LAYOUT, botId: matchBot(await chain.getRating(String(b.address))) }
          : typeof b.mission === "number" && b.mission !== COASTLINE
            ? { ranked, layout: MISSION_LAYOUT[b.mission]!, botId: b.bot ?? 0, mission: b.mission, vip: b.vip }
            : { ranked, layout: b.layout ?? 0, botId: b.bot ?? 0 };
        const token = randomBytes(24).toString("hex");
        const { state, botRoot, botLeaves, signature } = createMatch(ctx, token, b.address, b.playerRoot, b.playerLeaves, terms);
        if (userId && !store.bindOwner(userId, state.address)) throw new ApiError(403, "this login belongs to a different Cipher account");
        if (auth && !userId) admitGuest(req);
        store.put(state);
        // names are shown on the leaderboard: signed-in players only, plain characters, short
        const name = typeof b.name === "string" ? b.name.replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 10) : "";
        if (name && (userId || !auth) && b.guest !== true) store.setName(state.address, name);
        return send(res, 201, { token, layout: terms.layout, mission: terms.mission ?? 0, ranked, bot: terms.botId, botRoot, botLeaves, signature, chainId: ctx.chainId, game: ctx.game });
      }
      if (req.method === "GET" && path === "/v1/duels/open") return send(res, 200, { duels: await duels.open() });
      const dm = /^\/v1\/duels\/(\d{1,12})\/(msg|msgs)$/.exec(path);
      if (dm) {
        const id = Number(dm[1]);
        if (dm[2] === "msg" && req.method === "POST") { const b = await readJson(req); return send(res, 201, await duels.post(id, b.side, b.body)); }
        if (dm[2] === "msgs" && req.method === "GET") {
          const q = new URL(req.url ?? "/", "http://x").searchParams;
          return send(res, 200, { messages: await duels.poll(id, Number(q.get("after") ?? 0) || 0, Number(q.get("wait") ?? 0) || 0) });
        }
        throw new ApiError(405, "method not allowed");
      }
      const r = /^\/v1\/matches\/([0-9a-f]{48})(?:\/(started|move|reveal|pinned|finish))?$/.exec(path);
      if (!r) throw new ApiError(404, "not found");
      const [, token, action] = r as unknown as [string, string, string | undefined];

      if (req.method === "GET" && !action) return send(res, 200, publicView(load(token)));
      if (req.method !== "POST" || !action) throw new ApiError(405, "method not allowed");
      const b = await readJson(req);

      if (action === "started") {
        load(token);
        if (!Number.isInteger(b.matchId) || b.matchId < 1) throw new ApiError(400, "matchId must be a positive integer");
        const onchain = await chain.getMatch(b.matchId);
        const m = load(token); // reload: the state may have changed while we waited for the chain
        bindChain(m, b.matchId, onchain);
        try { store.put(m); } catch { throw new ApiError(409, "that onchain match is already linked to another game"); }
        return send(res, 200, { ok: true, deadline: m.deadline, state: publicView(m) });
      }

      const m = load(token);
      if (action === "move") return send(res, 200, answer(m, playerMove(m, ctx, b.from, b.to, b.reveal)));
      if (action === "reveal") return send(res, 200, answer(m, playerReveal(m, ctx, b)));
      if (action === "pinned") return send(res, 200, answer(m, playerPinned(m, ctx, b.army)));
      const result = finish(m, ctx, b.army);
      store.put(m);
      return send(res, 200, result);
    } catch (e: any) {
      if (e instanceof ApiError) return send(res, e.status, { error: e.message, ...e.extra });
      console.error(e);
      return send(res, 500, { error: "internal error" });
    }
  };
}

/** Records a loss for matches whose deadline passed. Anyone may call claim_timeout; the server does it so lapsed games do not stay open. */
export async function sweepOnce(store: Store, chain: Chain): Promise<number> {
  let claimed = 0;
  const now = await chain.now();
  for (const { token, matchId } of store.lapsed(now)) {
    try {
      const m = await chain.getMatch(matchId);
      if (m.status !== 0) { store.markDone(token); continue; }
      if (now > m.deadline && chain.claimTimeout) {
        await chain.claimTimeout(matchId);
        store.markDone(token);
        claimed++;
      }
    } catch (e) { console.error(`sweep: match ${matchId}:`, e); }
  }
  return claimed;
}
