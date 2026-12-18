# Cipher Field Command: onchain

Starknet contract work for Cipher: one match against a bot, played offchain and settled in one transaction.

## Setup

| Tool | Version | Get it |
|---|---|---|
| Node | 22+ | nodejs.org |
| Scarb | 2.14.0 (same as the wallet repo) | github.com/software-mansion/scarb/releases |
| starknet-devnet | 0.12.0, only for `measure` | github.com/0xSpaceShard/starknet-devnet/releases |

    npm install
    npm run gen:vectors     # TS engine decides games, Cairo must agree
    npm test                # Cairo contract tests
    npm run typecheck

    npm run build
    starknet-devnet --seed 0      # in a second terminal
    npm run measure

Tests and `measure` need no key or funds.

**Sepolia contract:** `0x6687b6dd5bdce0534ca8c2355906e3f0ce979babdceb4149f670472e2a843f3`

## Deploy to Sepolia

You need a funded Sepolia account. The `.env` names match the `game-wallet` repo, so copy `RPC_URL`,
`DEPLOYER_ADDRESS` and `DEPLOYER_PRIVATE_KEY` from there.

    npm ci
    cp .env.example .env      # fill in the three values
    npm run build
    npm run deploy:sepolia    # writes deployments/sepolia.json
    npm run smoke:sepolia     # success = ALL STEPS PASSED

To replace the implementation after declaring a compatible new class:

    npm run build
    npm run upgrade:sepolia

The first run adds `BOT_PRIVATE_KEY` to `.env`. Keep it: the match server signs with it. Never commit `.env`.
If your tool manager insists on the Scarb in `.tool-versions`, 2.22.0 also builds and passes these tests.

## Measured (devnet, Starknet RPC 0.10.2)

| moves | settle calldata (felts) | settle L2 gas | share of the 1.11e9 limit |
|---|---|---|---|
| 48 | 78 | 11,177,680 | 1.0% |
| 67 | 80 | 14,347,920 | 1.3% |
| 133 | 87 | 25,023,760 | 2.3% |
| 330 | 106 | 59,201,040 | 5.3% |
| 527 | 126 | 94,023,440 | 8.5% |
| 968 | 170 | 163,848,720 | 14.8% |

`start_match` costs 3,851,920 L2 gas. The calldata limit is 5,000 felts. No checkpoints are needed.

Not included: the SessionAccount wrapper (`execute_from_outside_v2`) that a real sponsored call goes through.

**Fees.** At 3 gFri per L2 gas (the documented minimum) a 133-move settle is about 0.08 STRK and a 968-move one about
0.49 STRK. The price floats and can be ten times higher. The wallet relayer refuses anything above
`RELAYER_MAX_FEE`, 0.05 STRK by default, so raise it (for example `1000000000000000000`, 1 STRK, on testnet).

## How a match works

1. Each side hashes its 16 pieces (index, rank, salt) into one root.
2. `start_match(player_root, bot_root, layout, mission, ranked, bot, bot_signature)`. A bot root is accepted once. The deadline starts.
3. Moves go over HTTP. The bot signs the move list as it grows.
4. `settle_match` reveals both armies; the contract checks them and replays every move.

| Call | Who | Effect |
|---|---|---|
| `settle_match` | the player, up to the deadline | 1 player won, 2 bot won |
| `abandon_match` | the player | 3 forfeited (a loss) |
| `claim_timeout` | anyone, after the deadline | 3 forfeited (a loss) |
| `void_match` | owner, on an open or forfeited match | 4 voided |
| `set_bot_key` | owner | old signatures stop working at once |

The deadline is set at deploy time (7200 seconds by default). Status 0 is still open: a lapsed match stays 0
until `claim_timeout` is called, so **the match server should call it**.

## Rules

From `Cipher_Field_Command (1).html`, with the changes agreed since:

- Board 8 wide x 6 deep, with five layouts of blocked tiles:

| Layout | Name | Blocked |
|---|---|---|
| 0 | Flanks (the original) | 16 23 24 31 |
| 1 | Coastline, used for ranked | 18 29 |
| 2 | Centre | 19 20 27 28 |
| 3 | Narrows | 17 22 25 30 |
| 4 | Gauntlet, hardest | 16 18 21 26 29 31 |
- Army of 16: 1 HQ, 1 Spy, 1 Marshal, 3 Generals, 3 Miners, 4 Scouts, 3 Bombs. No Decoys.
- The HQ starts on the back row. The player moves first.
- HQ and Bombs never move. A Bomb survives an attack unless a Miner makes it.
- A Spy that attacks a Marshal or General wins.
- A clash leaves its survivor a chevron (+0.5). A Scout with two kills also moves diagonally.
- A side with no legal move loses.

**Missions.** `mission` is signed with the terms and stored with the match: 0 Coastline, 1 Rail yard, 2 Enemy command, 3 Extraction, 4 Night storm. Any other number is
refused (`bad mission`), and ranked is Coastline only. **Night storm** is the same game, played on
layout 1, with rain on two rounds in four: a round is one move by each side, so moves 0-3 are dry, 4-7 rainy, 8-11 dry and
so on (`raining` in `rules.cairo`). While it rains a Scout moves one step, straight, or diagonal once it has two kills. The
replay checks that on every move. Matches started before missions read as Coastline.

**Rail yard** is played on layout 1. The radio tower is the centre 2x2 (tiles 19, 20, 27, 28). After each move that did not
capture the HQ, the side that moved scores one Control if it holds more tower tiles than the other side; a tie scores
nothing. The first side to 5 wins, and capturing the HQ still wins at once. The replay keeps both counts, so a game must
end exactly on the move that brings a side to 5, and a move after that is refused.

**Enemy command** is played on layout 1. The three lowest-numbered Scouts of the away army are dug in as depots (`depot_mask`):
they never move, so the replay refuses a move from one and a side with only depots left is pinned. A depot that does not
survive its clash is wrecked, and the second one wins at once for its attacker (capturing the HQ still wins too). The depots
follow from the revealed away army, so they need no extra commitment.

**Extraction** is played on layout 1. The home army's lowest-numbered General is the one to escort (`vip_id`). The home side
wins the moment that General ends its own move on the line (tiles 17 and 19 to 22; 18 is a lake) and loses the moment he
falls in any clash. The contract works the General out from the revealed home army, so nothing extra is committed; the match
server is told which General it is at the start so that it can end the game on time, and refuses to sign if the revealed
army says otherwise.

`reference/engine.ts` is the same rules in TypeScript, for the app and the bot.

## Rating

Only ranked matches change it (start 1000, K 32, same integer rule as the front end). Forfeits and timeouts count as
losses; voiding a ranked forfeit returns the points. The bot is fixed by the player's rating: Garrison 900, Fortress
1100, Blitz 1300, Shadow 1500. Bot wins cannot lift a rating above 1600 (`BOT_CAP` in `rating.cairo`).
Read it with `get_rating`; build the leaderboard from `RatingChanged` events. A guest calls `link_account` once.

**Upgrading from the earlier `start_match`:** it gains a `mission` argument after `layout`, so the signed message changes. Release the contract, server and front end together; selectors are unchanged, so the gas gateway and session-key allowlists need no edit. Older notes: from the four-argument one, release the contract, server and front end together. Matches
already open still settle. Everyone starts at 1000 onchain.

## Multiplayer

Two real players, settled on-chain: see `docs/MULTIPLAYER.md`.

## Not built

- **A trustless dispute for a silent bot.** A player who has won depends on the server to sign before the
  deadline. For now the owner can `void_match`, which removes the loss but does not award a win.
- **Changing the owner.** The owner is fixed at deploy.
- Tactical Orders and the Marshal's second-kill peek (display only).
- The client. The match server is in `server/` (see `server/README.md`); it waits for `start_match` to be confirmed before playing, uses full-width random salts, and signs each game when it ends, so a key change needs no re-signing.
