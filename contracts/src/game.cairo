//! One player against a bot, played off-chain, recorded in two calls: start_match and settle_match.
//! Two real players: see duel.cairo (create_duel, join_duel, settle_duel and the dispute calls).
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
    // Added by the upgrade. Keep new fields at the end: older matches read them as zero.
    pub layout: u8,
    pub ranked: bool,
    pub bot: u8,
    /// Which mission's rules the replay uses. Matches started before missions read as 0, Coastline.
    /// 1 is Rail yard, 4 Night storm.
    pub mission: u8,
}

/// Ranked results only. Unranked matches are recorded but never change this.
#[derive(Drop, Copy, Serde, starknet::Store)]
pub struct PlayerRating {
    pub rating: u32,
    pub wins: u32,
    pub losses: u32,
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
    /// The bot signs `army_message`, so a player cannot choose the bot's army, the board or the
    /// terms. A ranked match must be against the bot matched to the player's rating.
    fn start_match(
        ref self: T,
        player_root: felt252,
        bot_root: felt252,
        layout: u8,
        mission: u8,
        ranked: bool,
        bot: u8,
        sig_r: felt252,
        sig_s: felt252,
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
    /// A guest account names the account that signed in afterwards. Once only; moves no rating.
    fn link_account(ref self: T, account: ContractAddress);
    fn get_linked(self: @T, guest: ContractAddress) -> ContractAddress;
    fn get_rating(self: @T, player: ContractAddress) -> PlayerRating;
    fn get_match(self: @T, match_id: u64) -> GameMatch;
    fn army_message(
        self: @T,
        player: ContractAddress,
        bot_root: felt252,
        layout: u8,
        mission: u8,
        ranked: bool,
        bot: u8,
    ) -> felt252;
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
    use starknet::syscalls::replace_class_syscall;
    use starknet::{
        ClassHash, ContractAddress, SyscallResultTrait, get_block_timestamp, get_caller_address,
        get_contract_address, get_tx_info,
    };
    use crate::duel::{
        DUEL_BASE, D_ACTIVE, D_CREATOR_WON, D_JOINER_WON, D_OPEN, D_SETTLING, D_VOIDED, Duel,
        ICipherDuel, Piece, R_BAD_CLAIM, R_CANCELLED, R_EQUIVOCATION, R_EXPIRED, R_ILLEGAL_MOVE,
        R_PLAYED, R_RESIGNED, R_TIMEOUT, mover_side, pack_ranks, piece_ok, unpack_ranks,
    };
    use crate::rating::{START_RATING, after_duel, after_match, bot_rating, match_bot};
    use crate::rules::{
        AWAY, COASTLINE, HOME, LAYOUTS, MAX_MOVES, army_root, duel_mission_ok, legal_army,
        mission_supported, replay, replay_duel,
    };
    use super::{ACTIVE, Army, BOT_WON, FORFEITED, GameMatch, PLAYER_WON, PlayerRating, VOIDED};

    #[storage]
    struct Storage {
        owner: ContractAddress,
        bot_key: felt252,
        match_seconds: u64,
        next_match_id: u64,
        matches: Map<u64, GameMatch>,
        /// A bot army is revealed at settle, so its signed root must never be accepted twice.
        used_bot_roots: Map<felt252, bool>,
        ratings: Map<ContractAddress, PlayerRating>,
        /// Points a ranked forfeit cost, so that voiding it can give them back.
        forfeit_cost: Map<u64, u32>,
        linked: Map<ContractAddress, ContractAddress>,
        // Added by the multiplayer upgrade. New fields stay at the end, and a zero reads as "unset".
        next_duel_id: u64,
        duels: Map<u64, Duel>,
        /// An army shown on-chain, packed: (duel id, side) -> ranks.
        duel_ranks: Map<(u64, u8), felt252>,
        duel_open_secs: u64,
        duel_turn_secs: u64,
        duel_reveal_secs: u64,
        duel_total_secs: u64,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        MatchStarted: MatchStarted,
        MatchFinished: MatchFinished,
        BotKeyChanged: BotKeyChanged,
        RatingChanged: RatingChanged,
        AccountLinked: AccountLinked,
        DuelCreated: DuelCreated,
        DuelJoined: DuelJoined,
        DuelChallenged: DuelChallenged,
        DuelAnswered: DuelAnswered,
        DuelSubmitted: DuelSubmitted,
        PieceRevealed: PieceRevealed,
        DuelFinished: DuelFinished,
    }

    /// The lobby is built from these: every duel that is still open.
    #[derive(Drop, starknet::Event)]
    struct DuelCreated {
        #[key]
        duel_id: u64,
        #[key]
        creator: ContractAddress,
        ranked: bool,
        layout: u8,
        mission: u8,
        creator_rating: u32,
        rating_gap: u32,
        invite_only: bool,
        deadline: u64,
    }

    #[derive(Drop, starknet::Event)]
    struct DuelJoined {
        #[key]
        duel_id: u64,
        #[key]
        joiner: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    struct DuelChallenged {
        #[key]
        duel_id: u64,
        by: ContractAddress,
        n: u32,
        hash: felt252,
        demand: u8,
        deadline: u64,
    }

    /// Carries the signature, so the other player can prove it if the signer ever signs two
    /// different moves for the same turn.
    #[derive(Drop, starknet::Event)]
    struct DuelAnswered {
        #[key]
        duel_id: u64,
        n: u32,
        hash: felt252,
        sig_r: felt252,
        sig_s: felt252,
    }

    #[derive(Drop, starknet::Event)]
    struct DuelSubmitted {
        #[key]
        duel_id: u64,
        by: ContractAddress,
        n: u32,
        deadline: u64,
    }

    /// A piece shown on-chain. Both players read it from here.
    #[derive(Drop, starknet::Event)]
    struct PieceRevealed {
        #[key]
        duel_id: u64,
        #[key]
        side: u8,
        index: u8,
        rank: u8,
        salt: felt252,
    }

    #[derive(Drop, starknet::Event)]
    struct DuelFinished {
        #[key]
        duel_id: u64,
        status: u8,
        reason: u8,
    }

    /// The leaderboard is built from these.
    #[derive(Drop, starknet::Event)]
    struct RatingChanged {
        #[key]
        player: ContractAddress,
        match_id: u64,
        rating: u32,
        wins: u32,
        losses: u32,
    }

    #[derive(Drop, starknet::Event)]
    struct AccountLinked {
        #[key]
        guest: ContractAddress,
        #[key]
        account: ContractAddress,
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
            layout: u8,
            mission: u8,
            ranked: bool,
            bot: u8,
            sig_r: felt252,
            sig_s: felt252,
        ) -> u64 {
            let player = get_caller_address();
            assert(!self.used_bot_roots.read(bot_root), 'bot army already used');
            assert(layout < LAYOUTS, 'bad layout');
            assert(mission_supported(mission), 'bad mission');
            assert(!ranked || mission == COASTLINE, 'ranked is Coastline');
            bot_rating(bot); // refuses an unknown bot
            if ranked {
                assert(bot == match_bot(self.get_rating(player).rating), 'wrong bot for rating');
            }
            let message = self.army_message(player, bot_root, layout, mission, ranked, bot);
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
                    match_id,
                    GameMatch {
                        player,
                        player_root,
                        bot_root,
                        status: ACTIVE,
                        deadline,
                        layout,
                        ranked,
                        bot,
                        mission,
                    },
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
            let winner = replay(
                m.layout, m.mission, player_army.ranks, bot_army.ranks, move_count, moves,
            );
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

        fn link_account(ref self: ContractState, account: ContractAddress) {
            let guest = get_caller_address();
            assert(account.into() != 0_felt252 && account != guest, 'bad account');
            assert(self.linked.read(guest).into() == 0_felt252, 'already linked');
            self.linked.write(guest, account);
            self.emit(AccountLinked { guest, account });
        }

        fn get_linked(self: @ContractState, guest: ContractAddress) -> ContractAddress {
            self.linked.read(guest)
        }

        fn get_rating(self: @ContractState, player: ContractAddress) -> PlayerRating {
            let r = self.ratings.read(player);
            // never played: storage is all zero
            if r.wins == 0 && r.losses == 0 {
                PlayerRating { rating: START_RATING, wins: 0, losses: 0 }
            } else {
                r
            }
        }

        fn get_match(self: @ContractState, match_id: u64) -> GameMatch {
            self.matches.read(match_id)
        }

        fn army_message(
            self: @ContractState,
            player: ContractAddress,
            bot_root: felt252,
            layout: u8,
            mission: u8,
            ranked: bool,
            bot: u8,
        ) -> felt252 {
            let data = array![
                'CIPHER_ARMY', get_tx_info().unbox().chain_id, get_contract_address().into(),
                player.into(), bot_root, layout.into(), mission.into(), ranked.into(), bot.into(),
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

    #[abi(embed_v0)]
    impl DuelImpl of ICipherDuel<ContractState> {
        fn create_duel(
            ref self: ContractState,
            root: felt252,
            key: felt252,
            layout: u8,
            mission: u8,
            ranked: bool,
            rating_gap: u32,
            invite: felt252,
        ) -> u64 {
            let creator = get_caller_address();
            assert(layout < LAYOUTS, 'bad layout');
            assert(duel_mission_ok(mission), 'bad mission');
            assert(!ranked || (mission == COASTLINE && layout == 1), 'ranked is Coastline');
            assert(key != 0, 'key not set');
            let (open, _, _, _) = self.duel_timers();
            let duel_id = self.next_duel_id.read() + 1;
            self.next_duel_id.write(duel_id);
            let now = get_block_timestamp();
            let rating = Impl::get_rating(@self, creator).rating;
            let nobody: ContractAddress = 0.try_into().unwrap();
            let d = Duel {
                creator,
                joiner: nobody,
                creator_root: root,
                joiner_root: 0,
                creator_key: key,
                joiner_key: 0,
                status: D_OPEN,
                layout,
                mission,
                ranked,
                rating_gap,
                creator_rating: rating,
                invite,
                created: now,
                deadline: now + open,
                anchor_n: 0,
                anchor_hash: 0,
                waiting_on: 0,
                clock_end: 0,
                demand: 255,
                claim_n: 0,
                claim_hash: 0,
                submitter: nobody,
            };
            self.duels.write(duel_id, d);
            self
                .emit(
                    DuelCreated {
                        duel_id,
                        creator,
                        ranked,
                        layout,
                        mission,
                        creator_rating: rating,
                        rating_gap,
                        invite_only: invite != 0,
                        deadline: d.deadline,
                    },
                );
            duel_id
        }

        fn cancel_duel(ref self: ContractState, duel_id: u64) {
            let d = self.existing_duel(duel_id);
            assert(d.status == D_OPEN, 'duel not open');
            assert(d.creator == get_caller_address(), 'not your duel');
            self.void_duel(duel_id, d, R_CANCELLED);
        }

        fn join_duel(
            ref self: ContractState, duel_id: u64, root: felt252, key: felt252, secret: felt252,
        ) {
            let mut d = self.existing_duel(duel_id);
            assert(d.status == D_OPEN, 'duel not open');
            let now = get_block_timestamp();
            assert(now <= d.deadline, 'duel expired');
            let joiner = get_caller_address();
            assert(joiner != d.creator, 'cannot join your own duel');
            assert(key != 0, 'key not set');
            if d.invite != 0 {
                assert(poseidon_hash_span(array![secret].span()) == d.invite, 'wrong invite');
            }
            if d.ranked && d.rating_gap > 0 {
                let theirs = Impl::get_rating(@self, joiner).rating;
                let gap = if theirs > d.creator_rating {
                    theirs - d.creator_rating
                } else {
                    d.creator_rating - theirs
                };
                assert(gap <= d.rating_gap, 'rating too far apart');
            }
            let (_, _, _, total) = self.duel_timers();
            d.joiner = joiner;
            d.joiner_root = root;
            d.joiner_key = key;
            d.status = D_ACTIVE;
            d.deadline = now + total;
            d.anchor_n = 0;
            d.anchor_hash = self.start_hash(duel_id, d.creator_root, root);
            self.duels.write(duel_id, d);
            self.emit(DuelJoined { duel_id, joiner });
        }

        fn resign_duel(ref self: ContractState, duel_id: u64) {
            let d = self.live_duel(duel_id);
            let me = self.side_of_caller(d);
            self.finish_duel(duel_id, d, HOME + AWAY - me, R_RESIGNED);
        }

        fn settle_duel(
            ref self: ContractState,
            duel_id: u64,
            move_count: u32,
            moves: Span<u128>,
            home_army: Army,
            away_army: Army,
            last_sig_r: felt252,
            last_sig_s: felt252,
            prev_sig_r: felt252,
            prev_sig_s: felt252,
        ) {
            let d = self.live_duel(duel_id);
            let (h_prev, h_last) = self.history(duel_id, d, move_count, moves);
            if d.status == D_SETTLING {
                // the signatures were checked when it was submitted
                assert(move_count == d.claim_n && h_last == d.claim_hash, 'not the submitted game');
            } else {
                self
                    .check_last_two(
                        duel_id, d, move_count, h_prev, h_last, last_sig_r, last_sig_s, prev_sig_r,
                        prev_sig_s,
                    );
            }
            let home = self.duel_army(duel_id, HOME, d.joiner_root, home_army);
            let away = self.duel_army(duel_id, AWAY, d.creator_root, away_army);
            let (winner, fault) = replay_duel(d.layout, d.mission, home, away, move_count, moves);
            let mut won = winner;
            let mut why = R_PLAYED;
            if fault != 0 {
                // the side that made the illegal move loses
                won = HOME + AWAY - mover_side(fault - 1);
                why = R_ILLEGAL_MOVE;
            } else if winner == 0 {
                // legal moves, but not a finished game: whoever said it was loses
                assert(d.status == D_SETTLING, 'game not finished');
                let submitted_by = if d.submitter == d.joiner {
                    HOME
                } else {
                    AWAY
                };
                won = HOME + AWAY - submitted_by;
                why = R_BAD_CLAIM;
            }
            self.finish_duel(duel_id, d, won, why);
        }

        fn submit_duel_result(
            ref self: ContractState,
            duel_id: u64,
            move_count: u32,
            moves: Span<u128>,
            my_army: Army,
            last_sig_r: felt252,
            last_sig_s: felt252,
            prev_sig_r: felt252,
            prev_sig_s: felt252,
        ) {
            let mut d = self.duels.read(duel_id);
            assert(d.creator.into() != 0_felt252, 'no such duel');
            assert(d.status == D_ACTIVE, 'duel not active');
            let me = self.side_of_caller(d);
            // In a finished game the side that made the last move is the one that won (or a move
            // before it was illegal and that mover loses). Never the side that lost cleanly, so
            // a player who lost cannot start the reveal clock on the player who won.
            assert(mover_side(move_count - 1) == me, 'only the last mover submits');
            let (h_prev, h_last) = self.history(duel_id, d, move_count, moves);
            self
                .check_last_two(
                    duel_id, d, move_count, h_prev, h_last, last_sig_r, last_sig_s, prev_sig_r,
                    prev_sig_s,
                );
            let root = if me == HOME {
                d.joiner_root
            } else {
                d.creator_root
            };
            check_army(my_army, root, me);
            self.duel_ranks.write((duel_id, me), pack_ranks(my_army.ranks));
            let (_, _, reveal, _) = self.duel_timers();
            d.status = D_SETTLING;
            d.claim_n = move_count;
            d.claim_hash = h_last;
            d.submitter = get_caller_address();
            d.waiting_on = HOME + AWAY - me;
            d.clock_end = get_block_timestamp() + reveal;
            d.demand = 255;
            self.duels.write(duel_id, d);
            self
                .emit(
                    DuelSubmitted {
                        duel_id, by: d.submitter, n: move_count, deadline: d.clock_end,
                    },
                );
        }

        fn challenge_duel(
            ref self: ContractState,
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
        ) {
            let mut d = self.duels.read(duel_id);
            assert(d.creator.into() != 0_felt252, 'no such duel');
            assert(d.status == D_ACTIVE, 'duel not active');
            assert(d.waiting_on == 0, 'a clock is already running');
            let me = self.side_of_caller(d);
            let them = HOME + AWAY - me;
            let mut shown = 255_u8;
            let mut hash = d.anchor_hash;
            if n == 0 {
                // nobody has moved: HOME is the one who has to, so only AWAY can wait for it
                assert(me == AWAY, 'only the creator can wait');
                assert(d.anchor_n == 0, 'moves were already made');
            } else {
                assert(mover_side(n - 1) == me, 'that move is not yours');
                assert(n >= d.anchor_n, 'older than the anchor');
                assert(from < 48 && to < 48, 'bad tile');
                if n == 1 {
                    assert(
                        prev_hash == self.start_hash(duel_id, d.creator_root, d.joiner_root),
                        'bad start',
                    );
                } else {
                    let their_key = self.key_of(d, them);
                    assert(
                        check_ecdsa_signature(
                            self.step_msg(duel_id, n - 1, prev_hash), their_key, prev_sig_r,
                            prev_sig_s,
                        ),
                        'bad previous signature',
                    );
                }
                let f: felt252 = from.into();
                let t: felt252 = to.into();
                hash = poseidon_hash_span(array![prev_hash, f * 64 + t].span());
                assert(
                    check_ecdsa_signature(
                        self.step_msg(duel_id, n, hash), self.key_of(d, me), sig_r, sig_s,
                    ),
                    'bad signature',
                );
                if n == d.anchor_n {
                    assert(hash == d.anchor_hash, 'differs from the anchor');
                }
                d.anchor_n = n;
                d.anchor_hash = hash;
                if demand < 16 {
                    let mine = self.root_of(d, me);
                    assert(piece_ok(attacker, mine), 'bad reveal');
                    self
                        .emit(
                            PieceRevealed {
                                duel_id,
                                side: me,
                                index: attacker.index,
                                rank: attacker.rank,
                                salt: attacker.salt,
                            },
                        );
                    shown = demand;
                }
            }
            let (_, turn, _, _) = self.duel_timers();
            d.demand = shown;
            d.waiting_on = them;
            d.clock_end = get_block_timestamp() + turn;
            self.duels.write(duel_id, d);
            self
                .emit(
                    DuelChallenged {
                        duel_id,
                        by: get_caller_address(),
                        n,
                        hash,
                        demand: shown,
                        deadline: d.clock_end,
                    },
                );
        }

        fn answer_duel(
            ref self: ContractState,
            duel_id: u64,
            from: u8,
            to: u8,
            sig_r: felt252,
            sig_s: felt252,
            defender: Piece,
        ) {
            let mut d = self.duels.read(duel_id);
            assert(d.creator.into() != 0_felt252, 'no such duel');
            assert(d.status == D_ACTIVE, 'duel not active');
            assert(d.waiting_on != 0, 'nobody is being waited on');
            let me = self.side_of_caller(d);
            assert(me == d.waiting_on, 'not you they are waiting on');
            assert(from < 48 && to < 48, 'bad tile');
            if d.demand < 16 {
                assert(defender.index == d.demand, 'wrong piece');
                assert(piece_ok(defender, self.root_of(d, me)), 'bad reveal');
                self
                    .emit(
                        PieceRevealed {
                            duel_id,
                            side: me,
                            index: defender.index,
                            rank: defender.rank,
                            salt: defender.salt,
                        },
                    );
            }
            let n = d.anchor_n + 1;
            assert(mover_side(n - 1) == me, 'not your move');
            let f: felt252 = from.into();
            let t: felt252 = to.into();
            let hash = poseidon_hash_span(array![d.anchor_hash, f * 64 + t].span());
            assert(
                check_ecdsa_signature(
                    self.step_msg(duel_id, n, hash), self.key_of(d, me), sig_r, sig_s,
                ),
                'bad signature',
            );
            d.anchor_n = n;
            d.anchor_hash = hash;
            d.waiting_on = 0;
            d.demand = 255;
            self.duels.write(duel_id, d);
            self.emit(DuelAnswered { duel_id, n, hash, sig_r, sig_s });
        }

        fn claim_duel_timeout(ref self: ContractState, duel_id: u64) {
            let d = self.live_duel(duel_id);
            assert(d.waiting_on != 0, 'no clock is running');
            assert(get_block_timestamp() > d.clock_end, 'the clock is still running');
            self.finish_duel(duel_id, d, HOME + AWAY - d.waiting_on, R_TIMEOUT);
        }

        fn expire_duel(ref self: ContractState, duel_id: u64) {
            let d = self.existing_duel(duel_id);
            let now = get_block_timestamp();
            if d.status == D_OPEN {
                assert(now > d.deadline, 'duel not expired');
            } else {
                assert(d.status == D_ACTIVE, 'duel not active');
                assert(d.waiting_on == 0, 'a clock is running');
                assert(now > d.deadline, 'duel not expired');
            }
            self.void_duel(duel_id, d, R_EXPIRED);
        }

        fn prove_equivocation(
            ref self: ContractState,
            duel_id: u64,
            n: u32,
            hash_a: felt252,
            sig_a_r: felt252,
            sig_a_s: felt252,
            hash_b: felt252,
            sig_b_r: felt252,
            sig_b_s: felt252,
        ) {
            let d = self.live_duel(duel_id);
            assert(n >= 1 && hash_a != hash_b, 'not two different moves');
            let side = mover_side(n - 1);
            let key = self.key_of(d, side);
            assert(
                check_ecdsa_signature(self.step_msg(duel_id, n, hash_a), key, sig_a_r, sig_a_s),
                'bad first signature',
            );
            assert(
                check_ecdsa_signature(self.step_msg(duel_id, n, hash_b), key, sig_b_r, sig_b_s),
                'bad second signature',
            );
            self.finish_duel(duel_id, d, HOME + AWAY - side, R_EQUIVOCATION);
        }

        fn set_duel_timers(
            ref self: ContractState, open: u64, turn: u64, reveal: u64, total: u64,
        ) {
            self.only_owner();
            self.duel_open_secs.write(open);
            self.duel_turn_secs.write(turn);
            self.duel_reveal_secs.write(reveal);
            self.duel_total_secs.write(total);
        }

        fn get_duel(self: @ContractState, duel_id: u64) -> Duel {
            self.duels.read(duel_id)
        }

        fn get_duel_count(self: @ContractState) -> u64 {
            self.next_duel_id.read()
        }

        fn get_duel_timers(self: @ContractState) -> (u64, u64, u64, u64) {
            self.duel_timers()
        }

        fn get_revealed(self: @ContractState, duel_id: u64, side: u8) -> felt252 {
            self.duel_ranks.read((duel_id, side))
        }

        fn duel_start_hash(self: @ContractState, duel_id: u64) -> felt252 {
            let d = self.duels.read(duel_id);
            self.start_hash(duel_id, d.creator_root, d.joiner_root)
        }

        fn step_message(self: @ContractState, duel_id: u64, n: u32, hash: felt252) -> felt252 {
            self.step_msg(duel_id, n, hash)
        }
    }

    #[generate_trait]
    impl DuelInternal of DuelInternalTrait {
        /// Defaults for a zero: open 1 day, turn 5 minutes, reveal 1 hour, whole duel 3 hours.
        fn duel_timers(self: @ContractState) -> (u64, u64, u64, u64) {
            let o = self.duel_open_secs.read();
            let t = self.duel_turn_secs.read();
            let r = self.duel_reveal_secs.read();
            let g = self.duel_total_secs.read();
            (
                if o == 0 {
                    86400
                } else {
                    o
                },
                if t == 0 {
                    300
                } else {
                    t
                },
                if r == 0 {
                    3600
                } else {
                    r
                },
                if g == 0 {
                    10800
                } else {
                    g
                },
            )
        }

        fn existing_duel(self: @ContractState, duel_id: u64) -> Duel {
            let d = self.duels.read(duel_id);
            assert(d.creator.into() != 0_felt252, 'no such duel');
            d
        }

        /// A duel that is being played or settled.
        fn live_duel(self: @ContractState, duel_id: u64) -> Duel {
            let d = self.existing_duel(duel_id);
            assert(d.status == D_ACTIVE || d.status == D_SETTLING, 'duel not active');
            d
        }

        /// HOME for the joiner, AWAY for the creator. Refuses anyone else.
        fn side_of_caller(self: @ContractState, d: Duel) -> u8 {
            let me = get_caller_address();
            if me == d.joiner {
                HOME
            } else {
                assert(me == d.creator, 'not in this duel');
                AWAY
            }
        }

        fn key_of(self: @ContractState, d: Duel, side: u8) -> felt252 {
            if side == HOME {
                d.joiner_key
            } else {
                d.creator_key
            }
        }

        fn root_of(self: @ContractState, d: Duel, side: u8) -> felt252 {
            if side == HOME {
                d.joiner_root
            } else {
                d.creator_root
            }
        }

        fn start_hash(
            self: @ContractState, duel_id: u64, creator_root: felt252, joiner_root: felt252,
        ) -> felt252 {
            let data = array![
                'CIPHER_DUEL', get_tx_info().unbox().chain_id, get_contract_address().into(),
                duel_id.into(), creator_root, joiner_root,
            ];
            poseidon_hash_span(data.span())
        }

        fn step_msg(self: @ContractState, duel_id: u64, n: u32, hash: felt252) -> felt252 {
            let data = array![
                'CIPHER_STEP', get_tx_info().unbox().chain_id, get_contract_address().into(),
                duel_id.into(), n.into(), hash,
            ];
            poseidon_hash_span(data.span())
        }

        /// Walks the move list and returns the history hash after n - 1 moves and after n moves.
        /// The history must contain the anchor, the last state both players signed on-chain.
        fn history(
            self: @ContractState, duel_id: u64, d: Duel, count: u32, moves: Span<u128>,
        ) -> (felt252, felt252) {
            assert(count >= 2 && count <= MAX_MOVES, 'bad move count');
            assert(moves.len() == (count + 9) / 10, 'bad move data');
            assert(count >= d.anchor_n, 'shorter than the anchor');
            let mut h = self.start_hash(duel_id, d.creator_root, d.joiner_root);
            let mut at_anchor = h;
            let mut h_prev = h;
            let mut n: u32 = 0;
            let mut word: u128 = 0;
            while n < count {
                if n % 10 == 0 {
                    word = *moves[n / 10];
                }
                let mv = word % 4096;
                word /= 4096;
                h = poseidon_hash_span(array![h, mv.into()].span());
                n += 1;
                if n == d.anchor_n {
                    at_anchor = h;
                }
                if n + 1 == count {
                    h_prev = h;
                }
            }
            assert(at_anchor == d.anchor_hash, 'differs from the anchor');
            (h_prev, h)
        }

        /// The player who made the last move signed the whole history, and the other player signed
        /// it up to the move before. Together they show both players accepted the game.
        fn check_last_two(
            self: @ContractState,
            duel_id: u64,
            d: Duel,
            n: u32,
            h_prev: felt252,
            h_last: felt252,
            last_r: felt252,
            last_s: felt252,
            prev_r: felt252,
            prev_s: felt252,
        ) {
            let last = mover_side(n - 1);
            let prev = HOME + AWAY - last;
            assert(
                check_ecdsa_signature(
                    self.step_msg(duel_id, n, h_last), self.key_of(d, last), last_r, last_s,
                ),
                'bad last signature',
            );
            assert(
                check_ecdsa_signature(
                    self.step_msg(duel_id, n - 1, h_prev), self.key_of(d, prev), prev_r, prev_s,
                ),
                'bad previous signature',
            );
        }

        /// An army already shown on-chain is used as it was shown. Otherwise it is checked here.
        fn duel_army(
            self: @ContractState, duel_id: u64, side: u8, root: felt252, passed: Army,
        ) -> Span<u8> {
            let packed = self.duel_ranks.read((duel_id, side));
            if packed != 0 {
                unpack_ranks(packed)
            } else {
                check_army(passed, root, side);
                passed.ranks
            }
        }

        fn void_duel(ref self: ContractState, duel_id: u64, d: Duel, why: u8) {
            let mut d = d;
            d.status = D_VOIDED;
            d.waiting_on = 0;
            self.duels.write(duel_id, d);
            self.emit(DuelFinished { duel_id, status: D_VOIDED, reason: why });
        }

        /// `won` is HOME (the joiner) or AWAY (the creator).
        fn finish_duel(ref self: ContractState, duel_id: u64, d: Duel, won: u8, why: u8) {
            let mut d = d;
            if d.ranked {
                self.rate_duel(duel_id, d, won);
            }
            d.status = if won == HOME {
                D_JOINER_WON
            } else {
                D_CREATOR_WON
            };
            d.waiting_on = 0;
            self.duels.write(duel_id, d);
            self.emit(DuelFinished { duel_id, status: d.status, reason: why });
        }

        /// Both ratings move, each worked out from the ratings before the match.
        fn rate_duel(ref self: ContractState, duel_id: u64, d: Duel, won: u8) {
            let creator_won = won == AWAY;
            let mut c = Impl::get_rating(@self, d.creator);
            let mut j = Impl::get_rating(@self, d.joiner);
            let (before_c, before_j) = (c.rating, j.rating);
            c.rating = after_duel(before_c, before_j, creator_won);
            j.rating = after_duel(before_j, before_c, !creator_won);
            if creator_won {
                c.wins += 1;
                j.losses += 1;
            } else {
                j.wins += 1;
                c.losses += 1;
            }
            self.ratings.write(d.creator, c);
            self.ratings.write(d.joiner, j);
            let match_id = DUEL_BASE + duel_id;
            self
                .emit(
                    RatingChanged {
                        player: d.creator,
                        match_id,
                        rating: c.rating,
                        wins: c.wins,
                        losses: c.losses,
                    },
                );
            self
                .emit(
                    RatingChanged {
                        player: d.joiner,
                        match_id,
                        rating: j.rating,
                        wins: j.wins,
                        losses: j.losses,
                    },
                );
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
            if m.ranked {
                self.rate(match_id, m, status);
            }
            m.status = status;
            self.matches.write(match_id, m);
            self.emit(MatchFinished { match_id, status });
        }

        /// `m.status` is still the old status here.
        fn rate(ref self: ContractState, match_id: u64, m: GameMatch, status: u8) {
            let mut r = Impl::get_rating(@self, m.player);
            if status == VOIDED {
                if m.status != FORFEITED {
                    return; // an open match never cost anything
                }
                r.rating += self.forfeit_cost.read(match_id);
                r.losses -= 1;
                // back to a clean record reads as the start rating again
            } else {
                let before = r.rating;
                let won = status == PLAYER_WON;
                r.rating = after_match(before, bot_rating(m.bot), won);
                if won {
                    r.wins += 1;
                } else {
                    r.losses += 1;
                }
                if status == FORFEITED {
                    self.forfeit_cost.write(match_id, before - r.rating);
                }
            }
            self.ratings.write(m.player, r);
            self
                .emit(
                    RatingChanged {
                        player: m.player,
                        match_id,
                        rating: r.rating,
                        wins: r.wins,
                        losses: r.losses,
                    },
                );
        }
    }

    fn check_army(army: Army, root: felt252, side: u8) {
        assert(army.salts.len() == army.ranks.len(), 'bad army');
        assert(legal_army(army.ranks, side), 'illegal army');
        assert(army_root(army.ranks, army.salts) == root, 'army does not match');
    }
}
