// SQLite persistence (node:sqlite, built in to Node 22). One row per match; the whole state is saved after every call,
// so a restart loses nothing. The file holds the hidden bot armies: keep it private.
import { DatabaseSync } from "node:sqlite";
import type { MatchState } from "./types.js";

export class Store {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("pragma journal_mode = wal");
    this.db.exec(`create table if not exists matches (
      token text primary key, match_id integer unique, address text not null, phase text not null,
      deadline integer, chain_done integer not null default 0, state text not null)`);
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
  close() { this.db.close(); }
}
