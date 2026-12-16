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
    npm test                # 36 Cairo tests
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
2. `start_match(player_root, bot_root, bot_signature)`. A bot root is accepted once. The deadline starts.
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

- Board 8 wide x 6 deep. Blocked tiles 16, 23, 24, 31: both ends of the two middle rows.
- Army of 16: 1 HQ, 1 Spy, 1 Marshal, 3 Generals, 3 Miners, 4 Scouts, 3 Bombs. No Decoys.
- The HQ starts on the back row. The player moves first.
- HQ and Bombs never move. A Bomb survives an attack unless a Miner makes it.
- A Spy that attacks a Marshal or General wins.
- A clash leaves its survivor a chevron (+0.5). A Scout with two kills also moves diagonally.
- A side with no legal move loses.

`reference/engine.ts` is the same rules in TypeScript, for the app and the bot.

## Not built

- **A trustless dispute for a silent bot.** A player who has won depends on the server to sign before the
  deadline. For now the owner can `void_match`, which removes the loss but does not award a win.
- **Changing the owner.** The owner is fixed at deploy.
- Tactical Orders, the Marshal's second-kill peek (display only), the other four missions.
- The client. The match server is in `server/` (see `server/README.md`); it waits for `start_match` to be confirmed before playing, uses full-width random salts, and signs each game when it ends, so a key change needs no re-signing.
