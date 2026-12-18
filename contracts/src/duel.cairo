//! Duels: two real players, one on-chain match. See docs/MULTIPLAYER.md for the whole design.
//!
//! The short version: both players commit an army root on-chain (create_duel / join_duel), play
//! off-chain by swapping signed moves, and settle once. Every move signs the hash of the whole move
//! history so far, so the last two signatures (one from each player) prove that both of them
//! accepted the full game. Nobody can settle a game the other player did not sign, and a player
//! who walks away cannot stop the other one from settling.
//!
//! The creator plays AWAY (second); whoever joins plays HOME (first). The creator sets the terms,
//! the joiner gets the first move.
use core::poseidon::poseidon_hash_span;
use starknet::ContractAddress;
use crate::game::Army;
use crate::rules::{BOMB, GENERAL, HQ, MARSHAL, MINER, SCOUT, SPY};

/// A duel's id in `RatingChanged.match_id` is DUEL_BASE + id, so it can never collide with a match
/// against the bot, which counts up from 1.
pub const DUEL_BASE: u64 = 1_099_511_627_776;

pub const D_OPEN: u8 = 0;
/// Both sides are in. Moves are played off-chain.
pub const D_ACTIVE: u8 = 1;
/// One side submitted the finished game and the other must show its army before the clock ends.
pub const D_SETTLING: u8 = 2;
pub const D_CREATOR_WON: u8 = 3;
pub const D_JOINER_WON: u8 = 4;
/// Cancelled, never joined, or never finished. Counts for neither side.
pub const D_VOIDED: u8 = 5;

/// Why a duel ended, for `DuelFinished.reason`.
pub const R_PLAYED: u8 = 0;
pub const R_RESIGNED: u8 = 1;
pub const R_TIMEOUT: u8 = 2;
pub const R_ILLEGAL_MOVE: u8 = 3;
pub const R_EQUIVOCATION: u8 = 4;
pub const R_BAD_CLAIM: u8 = 5;
pub const R_CANCELLED: u8 = 6;
pub const R_EXPIRED: u8 = 7;

#[derive(Drop, Copy, Serde, starknet::Store)]
pub struct Duel {
    /// Plays AWAY, moves second.
    pub creator: ContractAddress,
    /// Plays HOME, moves first. Zero until someone joins.
    pub joiner: ContractAddress,
    pub creator_root: felt252,
    pub joiner_root: felt252,
    /// Public keys that sign each side's moves. Made in the browser for this duel only.
    pub creator_key: felt252,
    pub joiner_key: felt252,
    pub status: u8,
    pub layout: u8,
    pub mission: u8,
    pub ranked: bool,
    /// Ranked only: the joiner's rating must be within this of the creator's. 0 means anyone.
    pub rating_gap: u32,
    pub creator_rating: u32,
    /// poseidon(secret) of a private duel; 0 for a public one.
    pub invite: felt252,
    pub created: u64,
    /// OPEN: last moment to join. ACTIVE: after this a duel nobody settled can be voided.
    pub deadline: u64,
    /// The latest state both players signed that has been put on-chain: `anchor_n` moves played and
    /// the hash of that move history. A settled game must contain it.
    pub anchor_n: u32,
    pub anchor_hash: felt252,
    /// A clock someone started with `challenge_duel` or `submit_duel_result`. 1 = HOME, 2 = AWAY,
    /// 0 = no clock. The side it names must act before `clock_end` or it loses.
    pub waiting_on: u8,
    pub clock_end: u64,
    /// The piece of the waiting side that must be shown to answer, or 255 for none.
    pub demand: u8,
    /// After `submit_duel_result`: the game that was submitted and who submitted it.
    pub claim_n: u32,
    pub claim_hash: felt252,
    pub submitter: ContractAddress,
}

/// One piece of an army, shown with the other 15 leaf hashes so that the contract can check it
/// against the army root without learning anything else.
#[derive(Drop, Copy, Serde)]
pub struct Piece {
    pub index: u8,
    pub rank: u8,
    pub salt: felt252,
    pub leaves: Span<felt252>,
}

#[starknet::interface]
pub trait ICipherDuel<T> {
    /// Opens a duel and commits the creator's army. `invite` is poseidon(secret) for a private duel
    /// (share a link with the secret), or 0 for one that anybody can join.
    fn create_duel(
        ref self: T,
        root: felt252,
        key: felt252,
        layout: u8,
        mission: u8,
        ranked: bool,
        rating_gap: u32,
        invite: felt252,
    ) -> u64;
    /// The creator takes an open duel back down.
    fn cancel_duel(ref self: T, duel_id: u64);
    /// Joins an open duel and commits the joiner's army. The game starts here.
    fn join_duel(ref self: T, duel_id: u64, root: felt252, key: felt252, secret: felt252);
    /// Gives up. The other player wins.
    fn resign_duel(ref self: T, duel_id: u64);
    /// Records a finished game. Anyone who holds the game may send it: `last_sig` is the signature
    /// of whoever made the last move over the whole history, `prev_sig` the other player's
    /// signature over the history before that move. An army a player already showed on-chain can be
    /// passed empty.
    fn settle_duel(
        ref self: T,
        duel_id: u64,
        move_count: u32,
        moves: Span<u128>,
        home_army: Army,
        away_army: Army,
        last_sig_r: felt252,
        last_sig_s: felt252,
        prev_sig_r: felt252,
        prev_sig_s: felt252,
    );
    /// For when the other player will not show their army: submit the finished game with your own
    /// army. Only the player who made the last move may (in a finished game that is the winner). The other player then has the reveal window to call `settle_duel`, or they lose.
    fn submit_duel_result(
        ref self: T,
        duel_id: u64,
        move_count: u32,
        moves: Span<u128>,
        my_army: Army,
        last_sig_r: felt252,
        last_sig_s: felt252,
        prev_sig_r: felt252,
        prev_sig_s: felt252,
    );
    /// The other player has gone quiet on their turn. Posts the last state both of you signed and
    /// starts the turn clock on them. `n` is the number of moves played, and `from`/`to` is the
    /// last one, which you made. n = 0 is the creator waiting for the first move.
    /// `demand` < 16 also demands that piece of theirs, which they must show to answer; you show
    /// `attacker`, the piece of yours that is attacking it.
    fn challenge_duel(
        ref self: T,
        duel_id: u64,
        n: u32,
        prev_hash: felt252,
        prev_sig_r: felt252,
        prev_sig_s: felt252,
        from: u8,
        to: u8,
        sig_r: felt252,
        sig_s: felt252,
        demand: u8,
        attacker: Piece,
    );
    /// Answers a challenge with the next move, signed, and the demanded piece if there is one.
    fn answer_duel(
        ref self: T, duel_id: u64, from: u8, to: u8, sig_r: felt252, sig_s: felt252, defender: Piece,
    );
    /// Anyone, once a clock has run out: the side that was waited on loses.
    fn claim_duel_timeout(ref self: T, duel_id: u64);
    /// Anyone: voids a duel nobody joined in time, or one that dragged on past its limit with no
    /// clock running.
    fn expire_duel(ref self: T, duel_id: u64);
    /// Two different signatures from one player for the same move number. That player loses.
    fn prove_equivocation(
        ref self: T,
        duel_id: u64,
        n: u32,
        hash_a: felt252,
        sig_a_r: felt252,
        sig_a_s: felt252,
        hash_b: felt252,
        sig_b_r: felt252,
        sig_b_s: felt252,
    );
    /// Owner only. Seconds: how long a duel waits to be joined, a turn clock, the reveal window,
    /// and the longest a duel may last. 0 keeps the default of that one.
    fn set_duel_timers(ref self: T, open: u64, turn: u64, reveal: u64, total: u64);
    fn get_duel(self: @T, duel_id: u64) -> Duel;
    fn get_duel_count(self: @T) -> u64;
    fn get_duel_timers(self: @T) -> (u64, u64, u64, u64);
    /// An army shown on-chain, packed by `pack_ranks`; 0 if it was not shown.
    fn get_revealed(self: @T, duel_id: u64, side: u8) -> felt252;
    /// The hash every move history starts from.
    fn duel_start_hash(self: @T, duel_id: u64) -> felt252;
    /// What a player signs after move number `n` (so `n` moves are played), with `hash` the hash
    /// of that history.
    fn step_message(self: @T, duel_id: u64, n: u32, hash: felt252) -> felt252;
}

/// Is this one of the seven ranks?
pub fn rank_ok(rank: u8) -> bool {
    rank == HQ
        || rank == SPY
        || rank == SCOUT
        || rank == MINER
        || rank == GENERAL
        || rank == MARSHAL
        || rank == BOMB
}

/// Does `p` match the army committed to by `root`?
pub fn piece_ok(p: Piece, root: felt252) -> bool {
    if p.leaves.len() != 16 || p.index >= 16 || !rank_ok(p.rank) {
        return false;
    }
    if poseidon_hash_span(p.leaves) != root {
        return false;
    }
    let leaf = poseidon_hash_span(array![p.index.into(), p.rank.into(), p.salt].span());
    leaf == *p.leaves[p.index.into()]
}

/// 16 ranks, 4 bits each, piece 0 in the lowest bits. A legal army is never all zero.
pub fn pack_ranks(ranks: Span<u8>) -> felt252 {
    let mut v: u128 = 0;
    let mut m: u128 = 1;
    let mut i: u32 = 0;
    while i < 16 {
        let r: u128 = (*ranks[i]).into();
        v += r * m;
        m *= 16;
        i += 1;
    }
    v.into()
}

pub fn unpack_ranks(packed: felt252) -> Span<u8> {
    let mut x: u128 = packed.try_into().unwrap();
    let mut out: Array<u8> = array![];
    let mut i: u32 = 0;
    while i < 16 {
        out.append((x % 16).try_into().unwrap());
        x /= 16;
        i += 1;
    }
    out.span()
}

/// HOME (the joiner) makes move 0, 2, 4, ...; AWAY (the creator) makes move 1, 3, 5, ...
pub fn mover_side(index: u32) -> u8 {
    if index % 2 == 0 {
        1
    } else {
        2
    }
}
