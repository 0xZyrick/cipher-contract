# Multiplayer (duels)

Two real players, one on-chain match. Both commit an army on-chain, play off-chain by swapping signed moves, and the
winner records the result in one transaction. The contract is the referee; the server is only a mailbox and a lobby.

> **Status: written, not yet compiled.** The Cairo was written without Scarb available, so run `npm run build` and
> `npm test` before anything else and expect to fix a few compile errors. The TypeScript protocol was run end to end
> (40 random duels, including a save-and-resume in the middle) against a stand-in for `starknet`'s hashing and signing,
> so the real Poseidon/ECDSA equivalence with the contract is **not** yet proven. The Cairo tests check that.

## Decisions

| Question | Choice | Why |
|---|---|---|
| Who moves first | The joiner (HOME). The creator (AWAY) sets the terms | No grinding: nobody can pick a side by choosing salts |
| Where it lives | Same `CipherGame` contract, added by `upgrade` | One rating per player, one leaderboard. New storage is appended, so nothing existing moves |
| Missions | Coastline, Rail yard, Night storm | Enemy command and Extraction are one-sided by design |
| Ranked | Coastline on layout 1 only, rating gap enforced on-chain | Same rule as ranked vs the bot. Duel wins have **no 1600 cap** (`after_duel`): this is where the top of the board is earned |
| Lobby | On-chain: `DuelCreated` event and `get_duel`. Private duels use `invite = poseidon(secret)` in a link | Works with no server |
| Move signing | A key made in the browser for that duel, registered in `create_duel`/`join_duel` | Works with any account type, cheap to verify |

## How a duel runs

1. Creator: `create_duel(root, key, layout, mission, ranked, rating_gap, invite)`. Joiner: `join_duel(id, root, key, secret)`.
2. Off-chain, through the relay. Every move is signed over `h_n = poseidon(h_{n-1}, from*64+to)`, the hash of the **whole
   history**. So a signature on move n also endorses every move before it.
3. A clash or a long move shows the mover's piece; the defender answers with a `defend` message. Every reveal is checked
   against the leaf the player committed to, so a rank cannot be changed after the start.
4. The loser's client sends their army. The winner calls `settle_duel` with the full move list, both armies, **the
   signature of the last mover over the whole game and the other player's signature over the game before that move**.
   That is all the contract needs: nobody can settle a game the other player did not sign, and the loser cannot block it.
5. `replay_duel` replays the game with the normal rules. An illegal move does not revert the settle; it **loses the game
   for whoever made it** (`R_ILLEGAL_MOVE`). Moving a Bomb in secret is caught here.

## When someone leaves or cheats

| Problem | What happens |
|---|---|
| Opponent stops moving | `challenge_duel` posts the last state you both signed and starts a 5 minute clock on them. They answer with `answer_duel` (their next move, signed) or `claim_duel_timeout` makes them lose |
| Creator waits for a first move that never comes | `challenge_duel` with `n = 0` |
| Opponent will not show the piece you attacked | The challenge names the piece (`demand`) and you show your attacker. They must show theirs to answer, so a withheld reveal cannot stall a game |
| Loser will not show their army | The winner calls `submit_duel_result` with their own army. The loser has the reveal window (1 hour) to call `settle_duel`, or loses. Only the last mover may submit, so a loser cannot start this clock on a winner |
| Someone signs two different moves for one turn | `prove_equivocation`: they lose |
| Settled game must contain the last on-chain anchor | `history` checks the anchor, so a challenge cannot be used to rewrite the game |
| Nobody joins, or a duel drags on | `expire_duel` voids it (no rating change) |
| Quitting | `resign_duel` |

Defaults (owner can change with `set_duel_timers`): open 1 day, turn clock 5 minutes, reveal window 1 hour, whole duel 3 hours.

## Known limits

- **Settle promptly.** A finished game nobody settled can be voided by anyone after the 3 hour limit, which dodges the
  loss. Clients settle straight away; a watchtower that settles for offline winners needs the winner's army, so it is not
  built.
- **Answering a challenge reveals one piece** (the one demanded) and costs gas. A player can force a reveal of one piece
  of yours by revealing one of theirs; it is a trade, not a leak of the whole army.
- **Void by stalling.** A player who is losing can run out the 3 hour clock by never leaving a clock running. Ranked games
  should get a stricter rule (for example a loss for whoever last held the move).
- **The relay can be spammed.** It only accepts messages for live duels, caps size and count, and clients ignore anything
  that does not verify, but it has no per-IP limits yet.
- **`replay_duel` is a second copy of the replay.** `replay` was left untouched so the 128 bot tests cannot regress. A
  test asserts they agree on the sample game; once green on all vectors, merge them.
- Moves per duel are capped at the contract's 1000.

## Release

1. `npm run build && npm test` in `cipher-contracts` (fix compile errors first, then the new `duel_*` tests).
2. Declare the new class and `npm run upgrade:sepolia`. Selectors for old functions are unchanged. Then, as owner, you may call
   `set_duel_timers`.
3. Server: deploy with `START_BLOCK` set to the upgrade block. The rating-event table is migrated on start (its key now
   includes the player, because two players share one duel's id). `RatingChanged.match_id` for a duel is `2^40 + duel id`.
4. Front end: the session allow-list gained ten entrypoints, so existing sessions are renewed once (one sponsored
   transaction). The gas gateway's allow-list must include them too.
5. Smoke test with two browsers (or one normal and one private window), unranked first.
