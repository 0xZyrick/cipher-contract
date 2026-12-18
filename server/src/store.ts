// SQLite persistence (node:sqlite, built in to Node 22). One row per match; the whole state is saved after every call,
// so a restart loses nothing. The file holds the hidden bot armies: keep it private.
import { DatabaseSync } from "node:sqlite";
import type { RatingEvent } from "./chain.js";
import type { MatchState } from "./types.js";

export interface BoardRow { address: string; name: string | null; rating: number; wins: number; losses: number }
export interface HistoryRow { matchId: number; rating: number; delta: number; bot: number }

export class Store {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("pragma journal_mode = wal");
    this.db.exec(`create table if not exists matches (
      token text primary key, match_id integer unique, address text not null, phase text not null,
      deadline integer, chain_done integer not null default 0, state text not null)`);
    // which login owns which Starknet address (one each way)
    this.db.exec("create table if not exists owners (user_id text primary key, address text not null unique)");
    this.boardTables();
    this.db.exec(`create table if not exists duel_msgs (duel_id integer not null, seq integer not null, side integer not null, body text not null, primary key (duel_id, seq))`);
  }
  private boardTables() {
    this.db.exec("create table if not exists players (address text primary key, rating integer not null, wins integer not null, losses integer not null, updated integer not null)");
    // A duel rates two players in one match, so an event is keyed by match AND player. (It used to be match and loss count,
    // which two players of the same duel can share.) Rows from the old table are carried over.
    this.db.exec(`create table if not exists rating_events_v2 (match_id integer not null, block integer not null, address text not null,
      rating integer not null, delta integer not null, losses integer not null, primary key (match_id, address))`);
    const old = this.db.prepare("select name from sqlite_master where type = 'table' and name = 'rating_events'").get();
    if (old) {
      this.db.exec("insert or ignore into rating_events_v2 select match_id, block, address, rating, delta, losses from rating_events");
      this.db.exec("drop table rating_events");
    }
    this.db.exec("create table if not exists names (address text primary key, name text not null)");
  }
  /** Re-reading an event is harmless: it is recognised by its match and loss count and skipped. */
  applyRating(e: RatingEvent) {
    const prev = this.db.prepare("select rating from players where address = ?").get(e.player) as { rating: number } | undefined;
    const added = this.db.prepare("insert or ignore into rating_events_v2 (match_id, block, address, rating, delta, losses) values (?, ?, ?, ?, ?, ?)")
      .run(e.matchId, e.block, e.player, e.rating, e.rating - (prev?.rating ?? 1000), e.losses);
    if (!added.changes) return;
    this.db.prepare(`insert into players (address, rating, wins, losses, updated) values (?, ?, ?, ?, ?)
      on conflict(address) do update set rating = excluded.rating, wins = excluded.wins, losses = excluded.losses, updated = excluded.updated`)
      .run(e.player, e.rating, e.wins, e.losses, e.block);
  }
  boardCursor(): number {
    return (this.db.prepare("select coalesce(max(block), 0) as b from rating_events_v2").get() as { b: number }).b;
  }
  setName(address: string, name: string) {
    this.db.prepare("insert into names (address, name) values (?, ?) on conflict(address) do update set name = excluded.name").run(address, name);
  }
  top(limit: number): BoardRow[] {
    return this.db.prepare(`select p.address, n.name, p.rating, p.wins, p.losses from players p left join names n using (address)
      where p.wins + p.losses > 0 order by p.rating desc, p.updated asc limit ?`).all(limit) as unknown as BoardRow[];
  }
  countAbove(rating: number): number {
    return (this.db.prepare("select count(*) as n from players where wins + losses > 0 and rating > ?").get(rating) as { n: number }).n;
  }
  history(address: string, limit: number): HistoryRow[] {
    const rows = this.db.prepare(`select r.match_id as matchId, r.rating, r.delta, m.state from rating_events_v2 r
      left join matches m on m.match_id = r.match_id where r.address = ? order by r.block desc, r.match_id desc limit ?`).all(address, limit) as any[];
    return rows.map(({ state, ...r }) => ({ ...r, bot: state ? (JSON.parse(state).botId ?? 0) : 0 }));
  }
  duelPost(id: number, side: number, body: string): number {
    const next = (this.db.prepare("select coalesce(max(seq), 0) + 1 as n from duel_msgs where duel_id = ?").get(id) as { n: number }).n;
    this.db.prepare("insert into duel_msgs (duel_id, seq, side, body) values (?, ?, ?, ?)").run(id, next, side, body);
    return next;
  }
  duelCount(id: number): number { return (this.db.prepare("select count(*) as n from duel_msgs where duel_id = ?").get(id) as { n: number }).n; }
  duelMessages(id: number, after: number): { seq: number; side: 1 | 2; body: unknown }[] {
    const rows = this.db.prepare("select seq, side, body from duel_msgs where duel_id = ? and seq > ? order by seq limit 500").all(id, after) as { seq: number; side: 1 | 2; body: string }[];
    return rows.map((r) => ({ seq: r.seq, side: r.side, body: JSON.parse(r.body) }));
  }
  get(token: string): MatchState | null {
    const row = this.db.prepare("select state from matches where token = ?").get(token) as { state: string } | undefined;
    return row ? (JSON.parse(row.state) as MatchState) : null;
  }
  put(m: MatchState) {
    this.db.prepare(`insert into matches (token, match_id, address, phase, deadline, state) values (?, ?, ?, ?, ?, ?)
      on conflict(token) do update set match_id = excluded.match_id, phase = excluded.phase, deadline = excluded.deadline, state = excluded.state`)
      .run(m.token, m.matchId, m.address, m.phase, m.deadline, JSON.stringify(m));
  }
  /** Started matches whose deadline has passed and which we have not yet seen finished onchain. */
  lapsed(now: number): { token: string; matchId: number }[] {
    return this.db.prepare("select token, match_id as matchId from matches where match_id is not null and chain_done = 0 and deadline < ?").all(now) as any;
  }
  markDone(token: string) { this.db.prepare("update matches set chain_done = 1 where token = ?").run(token); }
  /** Binds a login to an address the first time it is seen. Returns false if either side is already bound to something else. */
  bindOwner(userId: string, address: string): boolean {
    const row = this.db.prepare("select address from owners where user_id = ?").get(userId) as { address: string } | undefined;
    if (row) return BigInt(row.address) === BigInt(address);
    try { this.db.prepare("insert into owners (user_id, address) values (?, ?)").run(userId, address); return true; } catch { return false; }
  }
  close() { this.db.close(); }
}
