// A test player that speaks the server's HTTP protocol the way the real client will: it commits to its army,
// verifies the bot's reveals against the bot's committed leaves, answers bot attacks with reveals, and settles.
import { randomBytes } from "node:crypto";
import { ARMY, COLS, ENEMYCOMMAND, EXTRACTION, EXT_BAND, HQ, PIECES, RAILYARD, TOWER, apply, armyRoot, legalMoves, onBackRow, poseidon, raining, startTile, vipIndex, type Army, type Board, type Move } from "../../reference/engine.js";

export const hx = (x: string | number | bigint) => "0x" + BigInt(x).toString(16);
export const leaf = (i: number, rank: number, salt: string) => hx(poseidon([i, rank, salt]));
interface MCell { side: 1 | 2; rank: number; kills: number; idx: number }

export function randomHomeArmy(rng: () => number): Army {
  const ranks = [...ARMY];
  for (let i = ranks.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [ranks[i], ranks[j]] = [ranks[j]!, ranks[i]!]; }
  const back = [...Array(PIECES).keys()].filter((i) => onBackRow(1, startTile(1, i)));
  const hq = ranks.indexOf(HQ);
  if (!back.includes(hq)) { const t = back[Math.floor(rng() * back.length)]!; [ranks[hq], ranks[t]] = [ranks[t]!, ranks[hq]!]; }
  return { ranks, salts: ranks.map(() => hx("0x" + randomBytes(31).toString("hex"))) };
}

export class Player {
  army: Army;
  mirror: (MCell | null)[] = Array(48).fill(null);
  revealed = new Set<number>();
  token = "";
  layout = 0;
  mission = 0;
  terms: { ranked?: boolean; layout?: number; bot?: number; mission?: number; vip?: number } = {};
  /** Enemy command: the tiles to attack. Test-only knowledge: a real player has to find the depots by watching which Scouts never move. */
  aim: (() => number[]) | null = null;
  /** Enemy command: depots wrecked, as the server reported. */
  wrecked = 0;
  /** Extraction: escort the named General to the line. Off, it plays like any other piece and may be lost. */
  escort = true;
  /** Rail yard: tower points the server reported, by side, and why the game ended. */
  holds = [0, 0, 0];
  reason = "";
  botRoot = "";
  botLeaves: string[] = [];
  botSeen = new Map<number, { rank: number; salt: string }>();
  moves: Move[] = [];
  /** Every response body, as text. */
  raw: string[] = [];
  /** Highest bot rank the server ever sent for a piece that had not been in a clash or a long move (must stay empty). */
  constructor(public base: string, public address: string, public rng: () => number, army?: Army) {
    this.army = army ?? randomHomeArmy(rng);
    for (let i = 0; i < PIECES; i++) {
      this.mirror[startTile(1, i)] = { side: 1, rank: this.army.ranks[i]!, kills: 0, idx: i };
      this.mirror[startTile(2, i)] = { side: 2, rank: -1, kills: 0, idx: i };
    }
  }
  playerLeaves() { return this.army.ranks.map((r, i) => leaf(i, r, this.army.salts[i]!)); }
  playerRoot() { return hx(armyRoot(this.army)); }

  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(this.base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    this.raw.push(text);
    return { status: res.status, json: JSON.parse(text) as any };
  }
  async create() {
    const r = await this.call("POST", "/v1/matches", { address: this.address, playerRoot: this.playerRoot(), playerLeaves: this.playerLeaves(), ...(this.terms.mission === EXTRACTION ? { vip: vipIndex(this.army.ranks) } : {}), ...this.terms });
    if (r.status !== 201) throw new Error(`create failed: ${JSON.stringify(r.json)}`);
    this.token = r.json.token; this.layout = r.json.layout; this.mission = r.json.mission ?? 0; this.botRoot = r.json.botRoot; this.botLeaves = r.json.botLeaves;
    if (hx(poseidon(this.botLeaves)) !== hx(this.botRoot)) throw new Error("bot leaves do not hash to the bot root");
    return r.json;
  }
  started(matchId: number) { return this.call("POST", `/v1/matches/${this.token}/started`, { matchId }); }
  state() { return this.call("GET", `/v1/matches/${this.token}`); }
  reveal(idx: number) { return { index: idx, rank: this.army.ranks[idx]!, salt: this.army.salts[idx]! }; }

  /** Applies the server's events to the player's own picture of the board. */
  absorb(events: any[]) {
    for (const e of events) {
      if (e.type === "hold") this.holds[e.by] = e.control;
      if (e.type === "wreck") this.wrecked = e.wrecked;
      if (e.type === "move") {
        if (e.piece) this.learn(e.piece);
        apply(this.mirror as Board, [e.from, e.to]);
        this.moves.push([e.from, e.to]);
      } else if (e.type === "clash") {
        for (const side of [e.attacker, e.defender]) {
          const cell = this.mirror[side === e.attacker ? e.from : e.to]!;
          if (cell.side === 2) { this.learn(side); cell.rank = side.rank; }
        }
        apply(this.mirror as Board, [e.from, e.to]);
        this.moves.push([e.from, e.to]);
      }
    }
  }
  learn(p: { index: number; rank: number; salt: string }) {
    if (leaf(p.index, p.rank, p.salt) !== this.botLeaves[p.index]) throw new Error("the server revealed a bot piece that does not match its commitment");
    this.botSeen.set(p.index, { rank: p.rank, salt: p.salt });
  }

  choose(): Move | null {
    let legal = legalMoves(this.mirror as Board, 1, this.layout, raining(this.mission, this.moves.length));
    if (!legal.length) return null;
    if (this.mission === RAILYARD && this.rng() < 0.85) {
      // make for the tower, as a Rail yard player would
      const dist = (t: number) => Math.min(...TOWER.map((w) => Math.abs(Math.floor(t / COLS) - Math.floor(w / COLS)) + Math.abs((t % COLS) - (w % COLS))));
      const onto = legal.filter(([, t]) => TOWER.includes(t) && !this.mirror[t]);
      const closer = legal.filter(([f, t]) => dist(t) < dist(f));
      legal = onto.length ? onto : closer.length ? closer : legal;
    }
    const manhattan = (x: number, y: number) => Math.abs(Math.floor(x / COLS) - Math.floor(y / COLS)) + Math.abs((x % COLS) - (y % COLS));
    if (this.mission === ENEMYCOMMAND && this.aim && this.rng() < 0.85) {
      // go for the depots with a piece that beats a Scout
      const targets = this.aim();
      if (targets.length) {
        const dist = (t: number) => Math.min(...targets.map((w) => manhattan(t, w)));
        const strong = legal.filter(([f]) => this.mirror[f]!.rank >= 2);
        const hit = strong.filter(([, t]) => targets.includes(t));
        const closer = strong.filter(([f, t]) => dist(t) < dist(f));
        legal = hit.length ? hit : closer.length ? closer : legal;
      }
    }
    if (this.mission === EXTRACTION && this.escort && this.rng() < 0.85) {
      // escort the General named at the start to the line
      const claimed = this.terms.vip ?? vipIndex(this.army.ranks);
      const vip = this.mirror.findIndex((c) => c?.side === 1 && c.idx === claimed);
      const dist = (t: number) => Math.min(...EXT_BAND.map((w) => manhattan(t, w)));
      const mine = legal.filter(([f]) => f === vip);
      const onto = mine.filter(([, t]) => EXT_BAND.includes(t));
      const closer = mine.filter(([f, t]) => dist(t) < dist(f));
      legal = onto.length ? onto : closer.length ? closer : legal;
    }
    let best = legal[0]!, score = -Infinity;
    for (const [f, t] of legal) {
      const a = this.mirror[f]!, d = this.mirror[t];
      let sc = this.rng() * 3 + (Math.floor(f / COLS) - Math.floor(t / COLS)) * 1.5;
      if (d) sc += d.rank >= 0 ? (a.rank > d.rank && d.rank !== 11 ? 15 : -15) : 2;
      if (sc > score) { score = sc; best = [f, t]; }
    }
    return best;
  }

  /** Sends one move, answers a bot attack if there is one. Returns the last response body. */
  async step(mv: Move): Promise<any> {
    const piece = this.mirror[mv[0]]!;
    const needsReveal = !this.revealed.has(piece.idx) && (!!this.mirror[mv[1]] || Math.abs(Math.floor(mv[1] / COLS) - Math.floor(mv[0] / COLS)) + Math.abs((mv[1] % COLS) - (mv[0] % COLS)) !== 1);
    if (needsReveal) this.revealed.add(piece.idx);
    if (this.mirror[mv[1]]) this.revealed.add(piece.idx);
    let r = await this.call("POST", `/v1/matches/${this.token}/move`, { from: mv[0], to: mv[1], ...(needsReveal ? { reveal: this.reveal(piece.idx) } : {}) });
    if (r.status !== 200) throw new Error(`move ${mv} refused: ${JSON.stringify(r.json)}`);
    this.absorb(r.json.events);
    if (r.json.pending) {
      const target = this.mirror[r.json.pending.to]!;
      this.revealed.add(target.idx);
      r = await this.call("POST", `/v1/matches/${this.token}/reveal`, this.reveal(target.idx));
      if (r.status !== 200) throw new Error(`reveal refused: ${JSON.stringify(r.json)}`);
      this.absorb(r.json.events);
    }
    return r.json;
  }

  /** Plays until the game ends. Returns the winner (1 player, 2 bot) or 0 if the move limit stalled it. */
  async play(maxMoves = 2000): Promise<number> {
    for (let i = 0; i < maxMoves; i++) {
      const mv = this.choose();
      if (!mv) {
        const r = await this.call("POST", `/v1/matches/${this.token}/pinned`, { army: this.army });
        if (r.status !== 200) throw new Error(`pinned refused: ${JSON.stringify(r.json)}`);
        return r.json.over.winner;
      }
      const r = await this.step(mv);
      if (r.over) { this.reason = r.over.reason ?? ""; return r.over.winner; }
      if (r.stalled) return 0;
    }
    throw new Error("game did not end");
  }
  finish() { return this.call("POST", `/v1/matches/${this.token}/finish`, { army: this.army }); }
}
