//! One player against a bot, played off-chain, recorded in two calls: start_match and settle_match.
//! A match not settled before its deadline is a loss. Not built yet: a trustless dispute for a
//! stalled bot (the owner can void instead), Tactical Orders, campaign.
use starknet::ContractAddress;

#[derive(Drop, Copy, Serde, starknet::Store)]
pub struct GameMatch {
    pub player: ContractAddress,
    pub player_root: felt252,
    pub bot_root: felt252,
    /// See the STATUS constants. Forfeited is a loss for the player; voided counts for neither
    /// side.
    pub status: u8,
    /// Last block timestamp at which the match can still be settled.
    pub deadline: u64,
}

pub const ACTIVE: u8 = 0;
pub const PLAYER_WON: u8 = 1;
pub const BOT_WON: u8 = 2;
pub const FORFEITED: u8 = 3;
pub const VOIDED: u8 = 4;

#[derive(Drop, Copy, Serde)]
pub struct Army {
    pub ranks: Span<u8>,
    pub salts: Span<felt252>,
}

#[starknet::interface]
pub trait ICipherGame<T> {
    /// The bot signs `army_message` for its root, so a player cannot choose the bot's army.
    fn start_match(
        ref self: T, player_root: felt252, bot_root: felt252, sig_r: felt252, sig_s: felt252,
    ) -> u64;
    /// The bot signs `game_message` over the finished game. Both armies are revealed here.
    fn settle_match(
        ref self: T,
        match_id: u64,
        move_count: u32,
        moves: Span<u128>,
        player_army: Army,
        bot_army: Army,
        sig_r: felt252,
        sig_s: felt252,
    );
    /// The player quits. Counts as a loss.
    fn abandon_match(ref self: T, match_id: u64);
    /// Anyone may record the loss once the deadline has passed.
    fn claim_timeout(ref self: T, match_id: u64);
    /// Owner only: clears an active or forfeited match, for when our server was at fault.
    fn void_match(ref self: T, match_id: u64);
    /// Owner only. Signatures from the old key stop working at once, including for open matches.
    fn set_bot_key(ref self: T, bot_key: felt252);
    /// Owner only. Replaces this contract's implementation class while preserving storage.
    fn upgrade(ref self: T, new_class_hash: starknet::ClassHash);
    fn get_bot_key(self: @T) -> felt252;
    fn get_owner(self: @T) -> ContractAddress;
    fn get_match(self: @T, match_id: u64) -> GameMatch;
    fn army_message(self: @T, player: ContractAddress, bot_root: felt252) -> felt252;
    fn game_message(self: @T, match_id: u64, move_count: u32, moves: Span<u128>) -> felt252;
}

#[starknet::contract]
pub mod CipherGame {
    use core::ecdsa::check_ecdsa_signature;
    use core::poseidon::poseidon_hash_span;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{
        ClassHash, ContractAddress, SyscallResultTrait, get_block_timestamp, get_caller_address,
        get_contract_address, get_tx_info,
    };
    use starknet::syscalls::replace_class_syscall;
    use crate::rules::{AWAY, HOME, army_root, legal_army, replay};
    use super::{ACTIVE, Army, BOT_WON, FORFEITED, GameMatch, PLAYER_WON, VOIDED};

    #[storage]
    struct Storage {
        owner: ContractAddress,
        bot_key: felt252,
        match_seconds: u64,
        next_match_id: u64,
        matches: Map<u64, GameMatch>,
        /// A bot army is revealed at settle, so its signed root must never be accepted twice.
        used_bot_roots: Map<felt252, bool>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        MatchStarted: MatchStarted,
        MatchFinished: MatchFinished,
        BotKeyChanged: BotKeyChanged,
    }

    #[derive(Drop, starknet::Event)]
    struct MatchStarted {
        #[key]
        match_id: u64,
        #[key]
        player: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    struct MatchFinished {
        #[key]
        match_id: u64,
        status: u8,
    }

    #[derive(Drop, starknet::Event)]
    struct BotKeyChanged {
        bot_key: felt252,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState, owner: ContractAddress, bot_key: felt252, match_seconds: u64,
    ) {
        assert(owner.into() != 0_felt252, 'owner not set');
        assert(bot_key != 0, 'bot key not set');
        assert(match_seconds != 0, 'match time not set');
        self.owner.write(owner);
        self.bot_key.write(bot_key);
        self.match_seconds.write(match_seconds);
        self.next_match_id.write(1);
    }

    #[abi(embed_v0)]
    impl Impl of super::ICipherGame<ContractState> {
        fn start_match(
            ref self: ContractState,
            player_root: felt252,
            bot_root: felt252,
            sig_r: felt252,
            sig_s: felt252,
        ) -> u64 {
            let player = get_caller_address();
            assert(!self.used_bot_roots.read(bot_root), 'bot army already used');
            let message = self.army_message(player, bot_root);
            assert(
                check_ecdsa_signature(message, self.bot_key.read(), sig_r, sig_s), 'bad signature',
            );
            self.used_bot_roots.write(bot_root, true);
            let match_id = self.next_match_id.read();
            self.next_match_id.write(match_id + 1);
            let deadline = get_block_timestamp() + self.match_seconds.read();
            self
                .matches
                .write(
                    match_id, GameMatch { player, player_root, bot_root, status: ACTIVE, deadline },
                );
            self.emit(MatchStarted { match_id, player });
            match_id
        }

        fn settle_match(
            ref self: ContractState,
            match_id: u64,
            move_count: u32,
            moves: Span<u128>,
            player_army: Army,
            bot_army: Army,
            sig_r: felt252,
            sig_s: felt252,
        ) {
            let m = self.matches.read(match_id);
            assert(m.player == get_caller_address(), 'not your match');
            assert(m.status == ACTIVE, 'match not active');
            assert(get_block_timestamp() <= m.deadline, 'match expired');
            check_army(player_army, m.player_root, HOME);
            check_army(bot_army, m.bot_root, AWAY);
            let message = self.game_message(match_id, move_count, moves);
            assert(
                check_ecdsa_signature(message, self.bot_key.read(), sig_r, sig_s), 'bad signature',
            );
            let winner = replay(player_army.ranks, bot_army.ranks, move_count, moves);
            let status = if winner == HOME {
                PLAYER_WON
            } else {
                BOT_WON
            };
            self.finish(match_id, m, status);
        }

        fn abandon_match(ref self: ContractState, match_id: u64) {
            let m = self.matches.read(match_id);
            assert(m.player == get_caller_address(), 'not your match');
            assert(m.status == ACTIVE, 'match not active');
            self.finish(match_id, m, FORFEITED);
        }

        fn claim_timeout(ref self: ContractState, match_id: u64) {
            let m = self.existing(match_id);
            assert(m.status == ACTIVE, 'match not active');
            assert(get_block_timestamp() > m.deadline, 'match not expired');
            self.finish(match_id, m, FORFEITED);
        }

        fn void_match(ref self: ContractState, match_id: u64) {
            self.only_owner();
            let m = self.existing(match_id);
            assert(m.status == ACTIVE || m.status == FORFEITED, 'match already decided');
            self.finish(match_id, m, VOIDED);
        }

        fn set_bot_key(ref self: ContractState, bot_key: felt252) {
            self.only_owner();
            assert(bot_key != 0, 'bot key not set');
            self.bot_key.write(bot_key);
            self.emit(BotKeyChanged { bot_key });
        }

        fn upgrade(ref self: ContractState, new_class_hash: ClassHash) {
            self.only_owner();
            replace_class_syscall(new_class_hash).unwrap_syscall();
        }

        fn get_bot_key(self: @ContractState) -> felt252 {
            self.bot_key.read()
        }

        fn get_owner(self: @ContractState) -> ContractAddress {
            self.owner.read()
        }

        fn get_match(self: @ContractState, match_id: u64) -> GameMatch {
            self.matches.read(match_id)
        }

        fn army_message(
            self: @ContractState, player: ContractAddress, bot_root: felt252,
        ) -> felt252 {
            let data = array![
                'CIPHER_ARMY', get_tx_info().unbox().chain_id, get_contract_address().into(),
                player.into(), bot_root,
            ];
            poseidon_hash_span(data.span())
        }

        fn game_message(
            self: @ContractState, match_id: u64, move_count: u32, moves: Span<u128>,
        ) -> felt252 {
            let m = self.matches.read(match_id);
            let mut packed: Array<felt252> = array![];
            for w in moves {
                packed.append((*w).into());
            }
            let data = array![
                'CIPHER_GAME', get_tx_info().unbox().chain_id, get_contract_address().into(),
                match_id.into(), m.player_root, m.bot_root, move_count.into(),
                poseidon_hash_span(packed.span()),
            ];
            poseidon_hash_span(data.span())
        }
    }

    #[generate_trait]
    impl Internal of InternalTrait {
        fn only_owner(self: @ContractState) {
            assert(get_caller_address() == self.owner.read(), 'not the owner');
        }

        /// A match that was never started has no player.
        fn existing(self: @ContractState, match_id: u64) -> GameMatch {
            let m = self.matches.read(match_id);
            assert(m.player.into() != 0_felt252, 'no such match');
            m
        }

        fn finish(ref self: ContractState, match_id: u64, mut m: GameMatch, status: u8) {
            m.status = status;
            self.matches.write(match_id, m);
            self.emit(MatchFinished { match_id, status });
        }
    }

    fn check_army(army: Army, root: felt252, side: u8) {
        assert(army.salts.len() == army.ranks.len(), 'bad army');
        assert(legal_army(army.ranks, side), 'illegal army');
        assert(army_root(army.ranks, army.salts) == root, 'army does not match');
    }
}
