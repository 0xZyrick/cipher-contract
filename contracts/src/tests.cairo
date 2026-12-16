//! Contract tests. The bot's signatures are made here, so no test depends on a fixed address.
use core::ec::stark_curve::{GEN_X, GEN_Y, ORDER};
use core::ec::{EcPointImpl, EcPointTrait};
use core::math::{u256_inv_mod, u256_mul_mod_n};
use starknet::syscalls::deploy_syscall;
use starknet::testing::{set_block_timestamp, set_contract_address};
use starknet::{ContractAddress, SyscallResultTrait};
use crate::game::{
    ACTIVE, Army, CipherGame, FORFEITED, ICipherGameDispatcher, ICipherGameDispatcherTrait, VOIDED,
};
use crate::rules::{GENERAL, MARSHAL, SCOUT, SPY, army_root, legal_army, shape_ok, spy_strike};
use crate::vectors::{
    SAMPLE_MOVES, SAMPLE_WINNER, away_ranks, away_salts, home_ranks, home_salts, sample_moves,
};

const BOT_SECRET: felt252 = 0x1234567;
const MATCH_SECONDS: u64 = 7200;
const START: u64 = 1000;

fn public_key_of(secret: felt252) -> felt252 {
    let g = EcPointImpl::new(GEN_X, GEN_Y).unwrap();
    g.mul(secret).try_into().unwrap().x()
}

/// Stark-curve ECDSA with a fixed nonce. Test use only.
fn sign(message: felt252) -> (felt252, felt252) {
    sign_with(BOT_SECRET, message)
}

fn sign_with(secret: felt252, message: felt252) -> (felt252, felt252) {
    let k: felt252 = 0x7654321;
    let g = EcPointImpl::new(GEN_X, GEN_Y).unwrap();
    let r: felt252 = g.mul(k).try_into().unwrap().x();
    let n: u256 = ORDER.into();
    let nz: NonZero<u256> = n.try_into().unwrap();
    let rd = u256_mul_mod_n(r.into(), secret.into(), nz);
    let sum: u256 = (message.into() + rd) % n;
    let k_inv: u256 = u256_inv_mod(k.into(), nz).unwrap().into();
    let s: felt252 = u256_mul_mod_n(sum, k_inv, nz).try_into().unwrap();
    (r, s)
}

fn player() -> ContractAddress {
    0x99.try_into().unwrap()
}

fn owner() -> ContractAddress {
    0x11.try_into().unwrap()
}

fn setup() -> ICipherGameDispatcher {
    set_block_timestamp(START);
    let (address, _) = deploy_syscall(
        CipherGame::TEST_CLASS_HASH.try_into().unwrap(),
        0,
        array![owner().into(), public_key_of(BOT_SECRET), MATCH_SECONDS.into()].span(),
        false,
    )
        .unwrap_syscall();
    set_contract_address(player());
    ICipherGameDispatcher { contract_address: address }
}

fn home() -> Army {
    Army { ranks: home_ranks(), salts: home_salts() }
}

fn away() -> Army {
    Army { ranks: away_ranks(), salts: away_salts() }
}

fn start(game: ICipherGameDispatcher) -> u64 {
    let bot_root = army_root(away_ranks(), away_salts());
    let (r, s) = sign(game.army_message(player(), bot_root));
    game.start_match(army_root(home_ranks(), home_salts()), bot_root, r, s)
}

/// One packed move. Home pieces start on tiles 32..47: tile 32 is piece 0, tile 33 piece 1.
fn one(from: u128, to: u128) -> Span<u128> {
    array![from * 64 + to].span()
}

fn settle(game: ICipherGameDispatcher, id: u64, count: u32, moves: Span<u128>) {
    let (r, s) = sign(game.game_message(id, count, moves));
    game.settle_match(id, count, moves, home(), away(), r, s);
}

/// The first move of the sample game, alone.
fn sample_first() -> Span<u128> {
    array![*sample_moves()[0] % 4096].span()
}

#[test]
fn start_and_settle_a_win() {
    let game = setup();
    let id = start(game);
    settle(game, id, SAMPLE_MOVES, sample_moves());
    assert(game.get_match(id).status == SAMPLE_WINNER, 'wrong winner');
}

#[test]
#[should_panic(expected: ('bot army already used', 'ENTRYPOINT_FAILED'))]
fn a_revealed_bot_army_cannot_be_replayed() {
    let game = setup();
    start(game);
    start(game);
}

#[test]
#[should_panic(expected: ('bad signature', 'ENTRYPOINT_FAILED'))]
fn player_cannot_pick_the_bot_army() {
    let game = setup();
    let (r, s) = sign(0x1);
    game.start_match(1, army_root(away_ranks(), away_salts()), r, s);
}

#[test]
#[should_panic(expected: ('bad signature', 'ENTRYPOINT_FAILED'))]
fn moves_the_bot_did_not_sign() {
    let game = setup();
    let id = start(game);
    let (r, s) = sign(game.game_message(id, 1, one(32, 24)));
    game.settle_match(id, SAMPLE_MOVES, sample_moves(), home(), away(), r, s);
}

#[test]
#[should_panic(expected: ('army does not match', 'ENTRYPOINT_FAILED'))]
fn swapped_ranks_after_the_fact() {
    let game = setup();
    let id = start(game);
    // same army composition and HQ, two other pieces swapped after committing
    let honest = home_ranks();
    let mut a: u32 = 0;
    while *honest[a] == 0 {
        a += 1;
    }
    let mut b: u32 = a + 1;
    while *honest[b] == 0 || *honest[b] == *honest[a] {
        b += 1;
    }
    let mut cheat: Array<u8> = array![];
    let mut i: u32 = 0;
    while i < 16 {
        cheat.append(*honest[if i == a {
            b
        } else if i == b {
            a
        } else {
            i
        }]);
        i += 1;
    }
    let (r, s) = sign(game.game_message(id, SAMPLE_MOVES, sample_moves()));
    let army = Army { ranks: cheat.span(), salts: home_salts() };
    game.settle_match(id, SAMPLE_MOVES, sample_moves(), army, away(), r, s);
}

#[test]
#[should_panic(expected: ('game not finished', 'ENTRYPOINT_FAILED'))]
fn unfinished_game() {
    let game = setup();
    let id = start(game);
    // whatever stands on tile 30 or thereabouts, one quiet move cannot end a game
    settle(game, id, 1, sample_first());
}

#[test]
#[should_panic(expected: ('piece cannot move', 'ENTRYPOINT_FAILED'))]
fn hq_cannot_move() {
    let game = setup();
    let id = start(game);
    let honest = home_ranks();
    // find a home HQ, Bomb or Decoy and try to move it
    let mut i: u32 = 0;
    while *honest[i] != 0 {
        i += 1;
    }
    let from: u128 = 32 + i.into();
    settle(game, id, 1, one(from, if i % 8 == 7 {
        from - 1
    } else {
        from + 1
    }));
}

#[test]
#[should_panic(expected: ('not your match', 'ENTRYPOINT_FAILED'))]
fn someone_else_cannot_settle() {
    let game = setup();
    let id = start(game);
    let moves = sample_moves();
    let (r, s) = sign(game.game_message(id, SAMPLE_MOVES, moves));
    set_contract_address(0x77.try_into().unwrap());
    game.settle_match(id, SAMPLE_MOVES, moves, home(), away(), r, s);
}

#[test]
fn spy_beats_marshal_and_general_only_when_attacking() {
    assert(spy_strike(SPY, MARSHAL) && spy_strike(SPY, GENERAL), 'spy should win');
    assert(!spy_strike(GENERAL, SPY) && !spy_strike(MARSHAL, SPY), 'defending spy loses');
}

#[test]
fn scout_moves_diagonally_only_after_two_kills() {
    assert(!shape_ok(SCOUT, false, 33, 26), 'too early');
    assert(shape_ok(SCOUT, true, 33, 26) && shape_ok(SCOUT, true, 33, 19), 'diagonal');
    assert(!shape_ok(GENERAL, true, 33, 26), 'scouts only');
}

#[test]
fn hq_must_start_on_the_back_row() {
    let back = home_ranks();
    assert(legal_army(back, 1), 'home ok');
    // the home back row is pieces 8..15, so the same list is illegal for the away side
    assert(!legal_army(back, 2), 'wrong row');
}

// ---------- deadline and forfeit ----------
#[test]
fn settling_on_the_deadline_is_still_allowed() {
    let game = setup();
    let id = start(game);
    assert(game.get_match(id).deadline == START + MATCH_SECONDS, 'deadline');
    set_block_timestamp(START + MATCH_SECONDS);
    settle(game, id, SAMPLE_MOVES, sample_moves());
    assert(game.get_match(id).status == SAMPLE_WINNER, 'wrong winner');
}

#[test]
#[should_panic(expected: ('match expired', 'ENTRYPOINT_FAILED'))]
fn a_late_settle_is_refused() {
    let game = setup();
    let id = start(game);
    set_block_timestamp(START + MATCH_SECONDS + 1);
    settle(game, id, SAMPLE_MOVES, sample_moves());
}

#[test]
fn anyone_can_record_a_timeout_as_a_loss() {
    let game = setup();
    let id = start(game);
    set_block_timestamp(START + MATCH_SECONDS + 1);
    set_contract_address(0x77.try_into().unwrap());
    game.claim_timeout(id);
    assert(game.get_match(id).status == FORFEITED, 'not a loss');
}

#[test]
#[should_panic(expected: ('match not expired', 'ENTRYPOINT_FAILED'))]
fn no_timeout_before_the_deadline() {
    let game = setup();
    let id = start(game);
    set_block_timestamp(START + MATCH_SECONDS);
    game.claim_timeout(id);
}

#[test]
#[should_panic(expected: ('no such match', 'ENTRYPOINT_FAILED'))]
fn no_timeout_on_a_match_that_never_started() {
    let game = setup();
    set_block_timestamp(START + MATCH_SECONDS + 1);
    game.claim_timeout(5);
}

#[test]
fn quitting_is_a_loss() {
    let game = setup();
    let id = start(game);
    assert(game.get_match(id).status == ACTIVE, 'not active');
    game.abandon_match(id);
    assert(game.get_match(id).status == FORFEITED, 'not a loss');
}

#[test]
#[should_panic(expected: ('not your match', 'ENTRYPOINT_FAILED'))]
fn someone_else_cannot_quit_for_you() {
    let game = setup();
    let id = start(game);
    set_contract_address(0x77.try_into().unwrap());
    game.abandon_match(id);
}

#[test]
#[should_panic(expected: ('match not active', 'ENTRYPOINT_FAILED'))]
fn a_quit_match_cannot_be_settled() {
    let game = setup();
    let id = start(game);
    game.abandon_match(id);
    settle(game, id, SAMPLE_MOVES, sample_moves());
}

// ---------- owner ----------
#[test]
fn the_owner_can_void_an_open_or_forfeited_match() {
    let game = setup();
    let id = start(game);
    game.abandon_match(id);
    set_contract_address(owner());
    game.void_match(id);
    assert(game.get_match(id).status == VOIDED, 'not void');
}

#[test]
#[should_panic(expected: ('not the owner', 'ENTRYPOINT_FAILED'))]
fn a_player_cannot_void_a_match() {
    let game = setup();
    let id = start(game);
    game.void_match(id);
}

#[test]
#[should_panic(expected: ('match already decided', 'ENTRYPOINT_FAILED'))]
fn the_owner_cannot_undo_a_settled_result() {
    let game = setup();
    let id = start(game);
    settle(game, id, SAMPLE_MOVES, sample_moves());
    set_contract_address(owner());
    game.void_match(id);
}

#[test]
#[should_panic(expected: ('not the owner', 'ENTRYPOINT_FAILED'))]
fn a_player_cannot_change_the_bot_key() {
    let game = setup();
    game.set_bot_key(public_key_of(0xbad));
}

#[test]
#[should_panic(expected: ('not the owner', 'ENTRYPOINT_FAILED'))]
fn a_player_cannot_upgrade_the_contract() {
    let game = setup();
    game.upgrade(CipherGame::TEST_CLASS_HASH.try_into().unwrap());
}

#[test]
fn the_owner_can_upgrade_the_contract() {
    let game = setup();
    set_contract_address(owner());
    game.upgrade(CipherGame::TEST_CLASS_HASH.try_into().unwrap());
}

#[test]
#[should_panic(expected: ('bad signature', 'ENTRYPOINT_FAILED'))]
fn the_old_bot_key_stops_working() {
    let game = setup();
    set_contract_address(owner());
    game.set_bot_key(public_key_of(0x999));
    set_contract_address(player());
    start(game);
}

#[test]
fn an_open_match_settles_with_the_new_bot_key() {
    let game = setup();
    let id = start(game);
    set_contract_address(owner());
    game.set_bot_key(public_key_of(0x999));
    set_contract_address(player());
    let (r, s) = sign_with(0x999, game.game_message(id, SAMPLE_MOVES, sample_moves()));
    game.settle_match(id, SAMPLE_MOVES, sample_moves(), home(), away(), r, s);
    assert(game.get_match(id).status == SAMPLE_WINNER, 'wrong winner');
}
