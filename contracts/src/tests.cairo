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
use crate::rating::{BOT_CAP, after_match, match_bot};
use crate::rules::{
    COASTLINE, ENEMYCOMMAND, EXTRACTION, GENERAL, LAYOUTS, MARSHAL, NIGHTSTORM, RAILYARD, SCOUT,
    SPY, army_root, depot_mask, hazard, in_band, legal_army, raining, shape_ok, spy_strike, vip_id,
};
use crate::vectors::{
    CMD_MOVES, CMD_WINNER, EXT_MOVES, EXT_WINNER, SAMPLE_MOVES, SAMPLE_WINNER, STORM_MOVES,
    STORM_WINNER, YARD_MOVES, YARD_WINNER, away_ranks, away_salts, cmd_away_ranks, cmd_away_salts,
    cmd_home_ranks, cmd_home_salts, cmd_moves, ext_away_ranks, ext_away_salts, ext_home_ranks,
    ext_home_salts, ext_moves, home_ranks, home_salts, sample_moves, storm_away_ranks,
    storm_away_salts, storm_home_ranks, storm_home_salts, storm_moves, yard_away_ranks,
    yard_away_salts, yard_home_ranks, yard_home_salts, yard_moves,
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

fn start_with(
    game: ICipherGameDispatcher, bot_root: felt252, layout: u8, ranked: bool, bot: u8,
) -> u64 {
    start_mission(game, army_root(home_ranks(), home_salts()), bot_root, layout, 0, ranked, bot)
}

fn start_mission(
    game: ICipherGameDispatcher,
    player_root: felt252,
    bot_root: felt252,
    layout: u8,
    mission: u8,
    ranked: bool,
    bot: u8,
) -> u64 {
    let (r, s) = sign(game.army_message(player(), bot_root, layout, mission, ranked, bot));
    game.start_match(player_root, bot_root, layout, mission, ranked, bot, r, s)
}

/// Ranked matches against the sample bot army need a fresh root each time: only their forfeit,
/// which never opens the army, is exercised here.
fn ranked(game: ICipherGameDispatcher, root: felt252) -> u64 {
    start_with(game, root, 1, true, match_bot(game.get_rating(player()).rating))
}

fn start(game: ICipherGameDispatcher) -> u64 {
    let bot_root = army_root(away_ranks(), away_salts());
    start_with(game, bot_root, 0, false, 0)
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
    game.start_match(1, army_root(away_ranks(), away_salts()), 0, 0, false, 0, r, s);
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
    assert(!shape_ok(SCOUT, false, false, 33, 26), 'too early');
    assert(
        shape_ok(SCOUT, true, false, 33, 26) && shape_ok(SCOUT, true, false, 33, 19), 'diagonal',
    );
    assert(!shape_ok(GENERAL, true, false, 33, 26), 'scouts only');
}

#[test]
fn rain_grounds_scouts_to_single_steps() {
    // straight: one step only, either direction
    assert(
        shape_ok(SCOUT, false, true, 33, 34) && shape_ok(SCOUT, false, true, 33, 25), 'one step',
    );
    assert(!shape_ok(SCOUT, false, true, 33, 36), 'no slide along a row');
    assert(!shape_ok(SCOUT, false, true, 33, 17), 'no slide up a column');
    // a Scout with two kills keeps its diagonal, one step
    assert(shape_ok(SCOUT, true, true, 33, 26), 'diagonal step');
    assert(!shape_ok(SCOUT, true, true, 33, 19), 'no diagonal slide');
    assert(!shape_ok(SCOUT, false, true, 33, 26), 'still needs two kills');
    // other ranks are untouched
    assert(shape_ok(GENERAL, false, true, 33, 34), 'general steps');
}

#[test]
fn it_rains_two_rounds_in_four_in_night_storm_only() {
    // a round is two moves: dry for moves 0..3, rain for 4..7, then again
    assert(!raining(NIGHTSTORM, 0) && !raining(NIGHTSTORM, 3), 'dry start');
    assert(raining(NIGHTSTORM, 4) && raining(NIGHTSTORM, 7), 'rain');
    assert(!raining(NIGHTSTORM, 8) && !raining(NIGHTSTORM, 11), 'dry again');
    assert(raining(NIGHTSTORM, 12), 'rain again');
    assert(!raining(COASTLINE, 4) && !raining(COASTLINE, 12), 'coastline is always dry');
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

// ---------- layouts ----------
#[test]
fn every_layout_is_fair_and_leaves_lanes() {
    let mut layout: u8 = 0;
    while layout < LAYOUTS {
        let mut blocked: u8 = 0;
        let mut t: u8 = 0;
        while t < 48 {
            if hazard(layout, t) {
                blocked += 1;
                assert(hazard(layout, 47 - t), 'not symmetric');
                assert(t >= 16 && t < 32, 'blocks a starting row');
            }
            t += 1;
        }
        let mut lanes: u8 = 0;
        let mut c: u8 = 0;
        while c < 8 {
            if !hazard(layout, 16 + c) && !hazard(layout, 24 + c) {
                lanes += 1;
            }
            c += 1;
        }
        assert(blocked >= 2 && blocked <= 6 && lanes >= 4, 'unplayable');
        layout += 1;
    }
}

#[test]
#[should_panic(expected: ('bad layout', 'ENTRYPOINT_FAILED'))]
fn unknown_layout() {
    let game = setup();
    start_with(game, 5, 5, false, 0);
}

#[test]
#[should_panic(expected: ('bad signature', 'ENTRYPOINT_FAILED'))]
fn player_cannot_change_the_signed_terms() {
    let game = setup();
    let (r, s) = sign(game.army_message(player(), 5, 4, 0, true, 0));
    game.start_match(1, 5, 0, 0, true, 0, r, s);
}

// ---------- rating ----------
#[test]
fn elo_matches_the_front_end() {
    assert(after_match(1000, 900, true) == 1012, 'win');
    assert(after_match(1000, 900, false) == 980, 'loss');
    assert(after_match(1000, 1000, true) == 1016, 'even');
    assert(after_match(0, 900, false) == 0, 'floor');
}

#[test]
fn bots_cannot_lift_a_rating_past_the_cap() {
    assert(after_match(BOT_CAP - 3, 1500, true) == BOT_CAP, 'stops at cap');
    assert(after_match(BOT_CAP, 1500, true) == BOT_CAP, 'stays at cap');
    assert(after_match(1700, 1500, true) == 1700, 'never pulled down');
    assert(after_match(1700, 1500, false) < 1700, 'losses still count');
}

#[test]
fn an_unranked_match_moves_no_rating() {
    let game = setup();
    let id = start(game);
    settle(game, id, SAMPLE_MOVES, sample_moves());
    let r = game.get_rating(player());
    assert(r.rating == 1000 && r.wins + r.losses == 0, 'rated');
}

#[test]
fn a_ranked_forfeit_costs_rating_and_voiding_it_gives_it_back() {
    let game = setup();
    let id = ranked(game, 5);
    game.abandon_match(id);
    let r = game.get_rating(player());
    assert(r.rating == after_match(1000, 900, false) && r.losses == 1, 'no cost');
    set_contract_address(owner());
    game.void_match(id);
    let r = game.get_rating(player());
    assert(r.rating == 1000 && r.losses == 0, 'not restored');
}

#[test]
fn a_ranked_timeout_is_rated() {
    let game = setup();
    let id = ranked(game, 5);
    set_block_timestamp(START + MATCH_SECONDS + 1);
    game.claim_timeout(id);
    assert(game.get_rating(player()).losses == 1, 'not rated');
}

#[test]
fn a_settled_ranked_match_is_rated() {
    let game = setup();
    // the sample game was generated on layout 0
    let id = start_with(game, army_root(away_ranks(), away_salts()), 0, true, 0);
    settle(game, id, SAMPLE_MOVES, sample_moves());
    let r = game.get_rating(player());
    assert(r.rating == after_match(1000, 900, SAMPLE_WINNER == 1), 'rating');
    assert(r.wins + r.losses == 1, 'record');
}

#[test]
#[should_panic(expected: ('wrong bot for rating', 'ENTRYPOINT_FAILED'))]
fn a_ranked_player_cannot_choose_the_bot() {
    let game = setup();
    start_with(game, 5, 1, true, 3);
}

// ---------- guests ----------
#[test]
#[should_panic(expected: ('already linked', 'ENTRYPOINT_FAILED'))]
fn a_guest_links_once() {
    let game = setup();
    game.link_account(owner());
    assert(game.get_linked(player()) == owner(), 'not linked');
    game.link_account(owner());
}

// ---------- missions ----------
fn storm_home() -> Army {
    Army { ranks: storm_home_ranks(), salts: storm_home_salts() }
}

fn storm_away() -> Army {
    Army { ranks: storm_away_ranks(), salts: storm_away_salts() }
}

fn start_storm(game: ICipherGameDispatcher, mission: u8) -> u64 {
    start_mission(
        game,
        army_root(storm_home_ranks(), storm_home_salts()),
        army_root(storm_away_ranks(), storm_away_salts()),
        1,
        mission,
        false,
        0,
    )
}

fn settle_storm(game: ICipherGameDispatcher, id: u64) {
    let (r, s) = sign(game.game_message(id, STORM_MOVES, storm_moves()));
    game.settle_match(id, STORM_MOVES, storm_moves(), storm_home(), storm_away(), r, s);
}

#[test]
fn a_night_storm_match_starts_and_settles() {
    let game = setup();
    let id = start_storm(game, NIGHTSTORM);
    assert(game.get_match(id).mission == NIGHTSTORM, 'mission not stored');
    settle_storm(game, id);
    assert(game.get_match(id).status == STORM_WINNER, 'wrong winner');
}

#[test]
fn a_night_storm_match_does_not_change_the_rating() {
    let game = setup();
    let id = start_storm(game, NIGHTSTORM);
    settle_storm(game, id);
    let r = game.get_rating(player());
    assert(r.rating == 1000 && r.wins == 0 && r.losses == 0, 'unranked');
}

#[test]
fn a_coastline_match_stores_mission_zero() {
    let game = setup();
    let id = start(game);
    assert(game.get_match(id).mission == COASTLINE, 'coastline');
}

#[test]
#[should_panic(expected: ('bad mission', 'ENTRYPOINT_FAILED'))]
fn a_mission_the_chain_does_not_know() {
    let game = setup();
    start_storm(game, 5); // missions are 0 to 4
}

fn yard_home() -> Army {
    Army { ranks: yard_home_ranks(), salts: yard_home_salts() }
}

fn yard_away() -> Army {
    Army { ranks: yard_away_ranks(), salts: yard_away_salts() }
}

fn start_yard(game: ICipherGameDispatcher, mission: u8) -> u64 {
    start_mission(
        game,
        army_root(yard_home_ranks(), yard_home_salts()),
        army_root(yard_away_ranks(), yard_away_salts()),
        1,
        mission,
        false,
        0,
    )
}

fn settle_yard(game: ICipherGameDispatcher, id: u64) {
    let (r, s) = sign(game.game_message(id, YARD_MOVES, yard_moves()));
    game.settle_match(id, YARD_MOVES, yard_moves(), yard_home(), yard_away(), r, s);
}

#[test]
fn a_rail_yard_match_won_on_control_settles() {
    let game = setup();
    let id = start_yard(game, RAILYARD);
    assert(game.get_match(id).mission == RAILYARD, 'mission not stored');
    settle_yard(game, id);
    assert(game.get_match(id).status == YARD_WINNER, 'wrong winner');
    let r = game.get_rating(player());
    assert(r.rating == 1000 && r.wins == 0 && r.losses == 0, 'unranked');
}

#[test]
#[should_panic(expected: ('game not finished', 'ENTRYPOINT_FAILED'))]
fn a_rail_yard_game_is_not_over_under_coastline_rules() {
    let game = setup();
    let id = start_yard(game, COASTLINE);
    settle_yard(game, id);
}

#[test]
#[should_panic(expected: ('ranked is Coastline', 'ENTRYPOINT_FAILED'))]
fn ranked_is_not_rail_yard() {
    let game = setup();
    start_mission(game, 1, 5, 1, RAILYARD, true, 0);
}

#[test]
#[should_panic(expected: ('ranked is Coastline', 'ENTRYPOINT_FAILED'))]
fn ranked_is_only_coastline() {
    let game = setup();
    start_mission(game, 1, 5, 1, NIGHTSTORM, true, 0);
}

#[test]
#[should_panic(expected: ('bad signature', 'ENTRYPOINT_FAILED'))]
fn the_player_cannot_change_the_signed_mission() {
    let game = setup();
    let (r, s) = sign(game.army_message(player(), 5, 1, COASTLINE, false, 0));
    game.start_match(1, 5, 1, NIGHTSTORM, false, 0, r, s);
}

// ---------- Enemy command and Extraction ----------
fn cmd_home() -> Army {
    Army { ranks: cmd_home_ranks(), salts: cmd_home_salts() }
}

fn cmd_away() -> Army {
    Army { ranks: cmd_away_ranks(), salts: cmd_away_salts() }
}

fn ext_home() -> Army {
    Army { ranks: ext_home_ranks(), salts: ext_home_salts() }
}

fn ext_away() -> Army {
    Army { ranks: ext_away_ranks(), salts: ext_away_salts() }
}

fn start_cmd(game: ICipherGameDispatcher, mission: u8) -> u64 {
    start_mission(
        game,
        army_root(cmd_home_ranks(), cmd_home_salts()),
        army_root(cmd_away_ranks(), cmd_away_salts()),
        1,
        mission,
        false,
        0,
    )
}

fn start_ext(game: ICipherGameDispatcher, mission: u8) -> u64 {
    start_mission(
        game,
        army_root(ext_home_ranks(), ext_home_salts()),
        army_root(ext_away_ranks(), ext_away_salts()),
        1,
        mission,
        false,
        0,
    )
}

fn settle_cmd(game: ICipherGameDispatcher, id: u64) {
    let (r, s) = sign(game.game_message(id, CMD_MOVES, cmd_moves()));
    game.settle_match(id, CMD_MOVES, cmd_moves(), cmd_home(), cmd_away(), r, s);
}

fn settle_ext(game: ICipherGameDispatcher, id: u64) {
    let (r, s) = sign(game.game_message(id, EXT_MOVES, ext_moves()));
    game.settle_match(id, EXT_MOVES, ext_moves(), ext_home(), ext_away(), r, s);
}

#[test]
fn an_enemy_command_match_won_on_depots_settles() {
    let game = setup();
    let id = start_cmd(game, ENEMYCOMMAND);
    assert(game.get_match(id).mission == ENEMYCOMMAND, 'mission not stored');
    settle_cmd(game, id);
    assert(game.get_match(id).status == CMD_WINNER, 'wrong winner');
    let r = game.get_rating(player());
    assert(r.rating == 1000 && r.wins == 0 && r.losses == 0, 'unranked');
}

#[test]
#[should_panic(expected: ('game not finished', 'ENTRYPOINT_FAILED'))]
fn an_enemy_command_game_is_not_over_under_coastline_rules() {
    let game = setup();
    let id = start_cmd(game, COASTLINE);
    settle_cmd(game, id);
}

#[test]
fn an_extraction_match_won_on_the_line_settles() {
    let game = setup();
    let id = start_ext(game, EXTRACTION);
    assert(game.get_match(id).mission == EXTRACTION, 'mission not stored');
    settle_ext(game, id);
    assert(game.get_match(id).status == EXT_WINNER, 'wrong winner');
    let r = game.get_rating(player());
    assert(r.rating == 1000 && r.wins == 0 && r.losses == 0, 'unranked');
}

#[test]
#[should_panic(expected: ('game not finished', 'ENTRYPOINT_FAILED'))]
fn an_extraction_game_is_not_over_under_coastline_rules() {
    let game = setup();
    let id = start_ext(game, COASTLINE);
    settle_ext(game, id);
}

#[test]
#[should_panic(expected: ('ranked is Coastline', 'ENTRYPOINT_FAILED'))]
fn ranked_is_not_enemy_command() {
    let game = setup();
    start_mission(game, 1, 5, 1, ENEMYCOMMAND, true, 0);
}

#[test]
#[should_panic(expected: ('ranked is Coastline', 'ENTRYPOINT_FAILED'))]
fn ranked_is_not_extraction() {
    let game = setup();
    start_mission(game, 1, 5, 1, EXTRACTION, true, 0);
}

#[test]
fn the_depots_are_the_first_three_away_scouts() {
    // ranks: Scouts at indices 2, 3, 5 and 9: the first three, away piece i is bit 16 + i
    let away = array![0, 1, 2, 2, 3, 2, 3, 3, 8, 2, 8, 8, 10, 11, 11, 11].span();
    assert(depot_mask(away) == 0x10000 * (4 + 8 + 32), 'three depots');
}

#[test]
fn the_vip_is_the_first_general() {
    let home = array![0, 1, 2, 2, 3, 8, 3, 3, 2, 2, 8, 8, 10, 11, 11, 11].span();
    assert(vip_id(home) == 6, 'index 5 is id 6');
    let none = array![0, 1, 2, 2, 3, 3, 3, 10, 2, 2, 11, 11, 11, 1, 1, 1].span();
    assert(vip_id(none) == 0, 'no general');
}

#[test]
fn the_line_is_the_middle_row_without_the_lake() {
    assert(in_band(17) && in_band(19) && in_band(20) && in_band(21) && in_band(22), 'line');
    assert(!in_band(18) && !in_band(16) && !in_band(23) && !in_band(25), 'not the line');
}
