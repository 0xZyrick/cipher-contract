# Cipher match server (Phase 3)

Plays the bot. The bot's army and AI live here, not in the browser. The server commits to the bot army before the game
(the contract checks that), reveals a bot piece only when it clashes or makes a long move, and signs the finished game
only after it has replayed it with the contract's rules.

    npm install
    npm run test:server      # server and multiplayer tests, no chain needed
    starknet-devnet --seed 0 # second terminal
    npm run build && npm run e2e:server   # real contract: start, play, settle, lapse, tamper

Needs Node 22.13+ (it uses the built-in `node:sqlite`).

## Run it on Sepolia

The deployed CipherGame contract is `0x6687b6dd5bdce0534ca8c2355906e3f0ce979babdceb4149f670472e2a843f3`.

After `npm run deploy:sepolia` (same `.env`, with `BOT_PRIVATE_KEY`):

    npm run server

It refuses to start if `BOT_PRIVATE_KEY` is not the key the contract holds. Without `SWEEPER_*` or `DEPLOYER_*` it cannot
call `claim_timeout`, so lapsed matches stay open until someone else does.

## One match

| Step | Who | Call |
|---|---|---|
| 1 | browser | makes 16 random salts, hashes the army: leaf i = poseidon(i, rank, salt), root = poseidon(leaves) |
| 2 | browser -> server | `POST /v1/matches` `{address, playerRoot, playerLeaves}` -> `{token, botRoot, botLeaves, signature}`. Check poseidon(botLeaves) = botRoot |
| 3 | player account | `start_match(playerRoot, botRoot, layout, mission, ranked, bot, r, s)` onchain (use the `layout`, `mission`, `ranked` and `bot` the server answered with) |
| 4 | browser -> server | `POST /v1/matches/:token/started` `{matchId}`. The server reads the chain and plays only if it matches |
| 5 | loop | `POST .../move` `{from, to, reveal?}`; if the response has `pending`, `POST .../reveal` `{index, rank, salt}` |
| 6 | browser -> server | `POST .../finish` `{army}` -> `{calldata, botArmy, signature, winner}` |
| 7 | player account | `settle_match(...calldata)` onchain |

Reveal rules: a clash, or any move that is not one orthogonal step, needs `reveal = {index, rank, salt}` of the moving
piece (the server answers 428 if it is missing and 400 if it does not hash to your committed leaf). When the bot attacks a
hidden piece, the response has `pending` and the bot piece stays hidden until you reveal yours. A response event of
type `clash` or `move` with a `piece` carries `{index, rank, salt}` of the bot piece: verify it against `botLeaves`.
Event `spot` is the Marshal's peek (display only). No legal move: `POST .../pinned {army}`.

`GET /v1/matches/:token` returns the public state, for reconnecting.

## What it protects, and what it does not

- The bot never sees a player rank the player did not reveal, and the player never sees a bot rank before a clash.
- A player who moves a Bomb or an HQ, or builds an illegal army, is not caught while playing (the server cannot see it).
  `finish` replays everything and refuses to sign, so the contract never records a win. Same for a false reveal.
- A game that reaches 1000 moves (the contract's limit) stops. The owner can `void_match` it.
- Matches are saved after every call (SQLite), so a restart loses nothing. Run one server per database.
- A lapsed match is recorded as a loss by the server (`claim_timeout`, checked every minute).

## Not built yet

- Who is calling: the match token is the only credential. Phase 4 ties it to the login.
- Rate limits, and a cap on open matches per address.
- Tactical Orders and the campaign (they stay in the browser). Every mission is played here: the server picks the board. Rail yard (`mission: 1`) scores the tower, sending a `hold` event after each point and `over.reason` "Tower control" at 5. Enemy command (`mission: 2`) digs in the bot's three lowest-numbered Scouts as depots that never move, sends a `wreck` event with the count after each one falls and ends on `over.reason` "Depots wrecked"; the depots are never named to the player. Extraction (`mission: 3`) needs `vip`, the index 0 to 15 of your first General: the game ends with "The General reached the line" or "The General was lost", and `finish` refuses to sign if `vip` is not the first General of the revealed army.

## Leaderboard

`GET /v1/leaderboard` and `GET /v1/players/:address` are built from the contract's `RatingChanged` events. For a fresh
database, set `START_BLOCK=19818881` (the multiplayer upgrade block) so it does not scan the whole chain. Keep the saved
event cursor for an existing database.

