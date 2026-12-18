//! Battle rules, replayed from both revealed armies. Mirror of reference/engine.ts.
//! 8 wide x 6 deep, 16 pieces a side. Home starts on tiles 32..47 and moves first; away on 0..15.
//! Piece i of an army starts on home tile 32 + i, or away tile i.
use core::dict::Felt252Dict;
use core::poseidon::poseidon_hash_span;

pub const HQ: u8 = 0;
pub const SPY: u8 = 1;
pub const SCOUT: u8 = 2;
pub const MINER: u8 = 3;
pub const GENERAL: u8 = 8;
pub const MARSHAL: u8 = 10;
pub const BOMB: u8 = 11;

pub const HOME: u8 = 1;
pub const AWAY: u8 = 2;
pub const ARMY: u32 = 16;
pub const COLS: u8 = 8;
pub const ROWS: u8 = 6;
pub const TILES: u8 = 48;
pub const MAX_MOVES: u32 = 1000;

pub const LAYOUTS: u8 = 5;

/// Missions, numbered as the front end's MissionId list. All five are played onchain.
pub const COASTLINE: u8 = 0;
pub const RAILYARD: u8 = 1;
pub const ENEMYCOMMAND: u8 = 2;
pub const EXTRACTION: u8 = 3;
pub const NIGHTSTORM: u8 = 4;

/// Enemy command: wreck this many of the three depots to win.
pub const DEPOTS_TARGET: u8 = 2;

/// Rail yard: the 2x2 radio tower in the centre, and the Control a side needs to win.
pub const TOWER_A: u8 = 19;
pub const TOWER_B: u8 = 20;
pub const TOWER_C: u8 = 27;
pub const TOWER_D: u8 = 28;
pub const CONTROL_TARGET: u8 = 5;

pub fn mission_supported(mission: u8) -> bool {
    mission == COASTLINE
        || mission == RAILYARD
        || mission == ENEMYCOMMAND
        || mission == EXTRACTION
        || mission == NIGHTSTORM
}

/// Enemy command: the three lowest-numbered Scouts of the away army are dug in as depots and never
/// move. One bit per piece id, as `veterans` uses (away piece i is id 17 + i, bit 16 + i).
pub fn depot_mask(away: Span<u8>) -> u32 {
    let mut mask: u32 = 0;
    let mut found: u8 = 0;
    let mut i: u32 = 0;
    while i < ARMY && found < 3 {
        if *away[i] == SCOUT {
            mask = mask | pow2((16 + i).try_into().unwrap());
            found += 1;
        }
        i += 1;
    }
    mask
}

/// Extraction: the home army's lowest-numbered General is the one to escort. Returns its piece id
/// (index + 1), or 0 if the army has none.
pub fn vip_id(home: Span<u8>) -> u8 {
    let mut id: u8 = 0;
    let mut i: u32 = 0;
    while i < ARMY && id == 0 {
        if *home[i] == GENERAL {
            id = (i + 1).try_into().unwrap();
        }
        i += 1;
    }
    id
}

/// Extraction: the line the General must reach, tiles 17 and 19..22 (18 is a lake).
pub fn in_band(tile: u8) -> bool {
    tile == 17 || (tile >= 19 && tile <= 22)
}

/// How many of the four tower tiles `side` holds.
fn tower_count(ref board: Felt252Dict<u8>, side: u8) -> u8 {
    let mut count: u8 = 0;
    let tiles = array![TOWER_A, TOWER_B, TOWER_C, TOWER_D];
    for tile in tiles {
        let id = board.get(tile.into());
        if id != 0 && side_of(id) == side {
            count += 1;
        }
    }
    count
}

/// Night storm: rain falls on two rounds in four, starting dry. A round is one move by each side,
/// so move n (counting from 0) is in round n / 2, and it rains while that round is 2 or 3 of 4.
pub fn raining(mission: u8, n: u32) -> bool {
    mission == NIGHTSTORM && n % 8 >= 4
}

/// Blocked tiles of a board layout. All are in the two middle rows and unchanged by a half turn
/// (tile t and tile 47 - t), so neither side is favoured. Layout 0 is the original board, which
/// matches started before the upgrade still use.
pub fn hazard(layout: u8, tile: u8) -> bool {
    if layout == 0 {
        // Flanks
        tile == 16 || tile == 23 || tile == 24 || tile == 31
    } else if layout == 1 {
        // Coastline: two lakes
        tile == 18 || tile == 29
    } else if layout == 2 {
        // Centre
        tile == 19 || tile == 20 || tile == 27 || tile == 28
    } else if layout == 3 {
        // Narrows
        tile == 17 || tile == 22 || tile == 25 || tile == 30
    } else {
        // Gauntlet, the hardest: six blocks, four straight lanes
        tile == 16 || tile == 18 || tile == 21 || tile == 26 || tile == 29 || tile == 31
    }
}

/// Commitment to one army: poseidon over one leaf (index, rank, salt) per piece.
pub fn army_root(ranks: Span<u8>, salts: Span<felt252>) -> felt252 {
    let mut leaves: Array<felt252> = array![];
    let mut i: u32 = 0;
    while i < ARMY {
        let leaf = array![i.into(), (*ranks[i]).into(), *salts[i]];
        leaves.append(poseidon_hash_span(leaf.span()));
        i += 1;
    }
    poseidon_hash_span(leaves.span())
}

/// Exactly 1 HQ, 1 Spy, 4 Scouts, 3 Miners, 3 Generals, 1 Marshal, 3 Bombs, with the HQ on the back
/// row:
/// tiles 40..47 for home (pieces 8..15), tiles 0..7 for away (pieces 0..7).
pub fn legal_army(ranks: Span<u8>, side: u8) -> bool {
    if ranks.len() != ARMY {
        return false;
    }
    let (mut hq, mut spy, mut scout, mut miner) = (0_u8, 0_u8, 0_u8, 0_u8);
    let (mut general, mut marshal, mut bomb) = (0_u8, 0_u8, 0_u8);
    let mut hq_on_back_row = false;
    let mut i: u32 = 0;
    while i < ARMY {
        let r = *ranks[i];
        if r == HQ {
            hq += 1;
            hq_on_back_row = if side == HOME {
                i >= 8
            } else {
                i < 8
            };
        } else if r == SPY {
            spy += 1;
        } else if r == SCOUT {
            scout += 1;
        } else if r == MINER {
            miner += 1;
        } else if r == GENERAL {
            general += 1;
        } else if r == MARSHAL {
            marshal += 1;
        } else if r == BOMB {
            bomb += 1;
        }
        i += 1;
    }
    hq == 1
        && spy == 1
        && scout == 4
        && miner == 3
        && general == 3
        && marshal == 1
        && bomb == 3
        && hq_on_back_row
}

/// A Spy that attacks a Marshal or a General wins. Attacked, it loses like any low rank.
pub fn spy_strike(attacker: u8, defender: u8) -> bool {
    attacker == SPY && (defender == MARSHAL || defender == GENERAL)
}

fn movable(rank: u8) -> bool {
    rank != HQ && rank != BOMB
}

/// Is from -> to a shape this piece may use? One orthogonal step; a Scout any distance in a
/// straight line; a Scout with two kills also diagonally. While it rains a Scout is grounded: it
/// moves one step, straight or (with two kills) diagonal.
pub fn shape_ok(rank: u8, two_kills: bool, grounded: bool, from: u8, to: u8) -> bool {
    let rows = diff(from / COLS, to / COLS);
    let cols = diff(from % COLS, to % COLS);
    if rank == SCOUT && grounded {
        rows + cols == 1 || (two_kills && rows == 1 && cols == 1)
    } else if rank == SCOUT {
        (rows == 0 && cols > 0)
            || (cols == 0 && rows > 0)
            || (two_kills && rows == cols && rows > 0)
    } else {
        rows + cols == 1
    }
}

/// Every tile strictly between the two ends of a straight or diagonal line is free.
fn path_clear(ref board: Felt252Dict<u8>, layout: u8, from: u8, to: u8) -> bool {
    let (low, high) = if from < to {
        (from, to)
    } else {
        (to, from)
    };
    let step: u8 = if low / COLS == high / COLS {
        1
    } else if low % COLS == high % COLS {
        COLS
    } else if high % COLS > low % COLS {
        COLS + 1
    } else {
        COLS - 1
    };
    let mut t = low + step;
    let mut clear = true;
    while t < high && clear {
        clear = !hazard(layout, t) && board.get(t.into()) == 0;
        t += step;
    }
    clear
}

fn side_of(id: u8) -> u8 {
    if id <= 16 {
        HOME
    } else {
        AWAY
    }
}

fn diff(a: u8, b: u8) -> u8 {
    if a > b {
        a - b
    } else {
        b - a
    }
}

/// Can `side` make any move? Only needed once, after the last move of a game.
fn has_move(
    ref board: Felt252Dict<u8>, layout: u8, ranks: Span<u8>, side: u8, elite: u32, depots: u32,
) -> bool {
    let mut tile: u8 = 0;
    let mut found = false;
    while tile < TILES && !found {
        let id = board.get(tile.into());
        if id != 0
            && side_of(id) == side
            && movable(*ranks[(id - 1).into()])
            && depots & pow2(id - 1) == 0 {
            let (row, col) = (tile / COLS, tile % COLS);
            let up = row > 0;
            let down = row < ROWS - 1;
            let left = col > 0;
            let right = col < COLS - 1;
            if (up && open(ref board, layout, tile - COLS, side))
                || (down && open(ref board, layout, tile + COLS, side))
                || (left && open(ref board, layout, tile - 1, side))
                || (right && open(ref board, layout, tile + 1, side)) {
                found = true;
            }
            if !found && *ranks[(id - 1).into()] == SCOUT && elite & pow2(id - 1) != 0 {
                found = (up && left && open(ref board, layout, tile - COLS - 1, side))
                    || (up && right && open(ref board, layout, tile - COLS + 1, side))
                    || (down && left && open(ref board, layout, tile + COLS - 1, side))
                    || (down && right && open(ref board, layout, tile + COLS + 1, side));
            }
        }
        tile += 1;
    }
    found
}

fn open(ref board: Felt252Dict<u8>, layout: u8, tile: u8, side: u8) -> bool {
    if hazard(layout, tile) {
        return false;
    }
    let id = board.get(tile.into());
    id == 0 || side_of(id) != side
}

fn pow2(n: u8) -> u32 {
    let mut v: u32 = 1;
    let mut i: u8 = 0;
    while i < n {
        v *= 2;
        i += 1;
    }
    v
}

/// Replays a whole game and returns the winner. Panics on an illegal move or an unfinished game.
/// Moves are packed 10 per u128, 12 bits each (from * 64 + to), lowest bits first.
pub fn replay(
    layout: u8, mission: u8, home: Span<u8>, away: Span<u8>, move_count: u32, packed: Span<u128>,
) -> u8 {
    assert(layout < LAYOUTS, 'bad layout');
    assert(mission_supported(mission), 'bad mission');
    assert(move_count > 0 && move_count <= MAX_MOVES, 'bad move count');
    assert(packed.len() == (move_count + 9) / 10, 'bad move data');

    // piece id (1..32) -> rank at index id - 1; board holds piece ids, 0 = empty
    let mut all: Array<u8> = array![];
    for r in home {
        all.append(*r);
    }
    for r in away {
        all.append(*r);
    }
    let ranks = all.span();
    let mut board: Felt252Dict<u8> = Default::default();
    let mut i: u8 = 0;
    while i < 16 {
        board.insert((32 + i).into(), i + 1);
        board.insert(i.into(), i + 17);
        i += 1;
    }

    // one bit per piece: won a clash (chevron), and won a second one
    let mut veterans: u32 = 0;
    let mut elite: u32 = 0;
    let mut side: u8 = HOME;
    let mut winner: u8 = 0;
    // Rail yard Control, one counter a side
    let mut control_home: u8 = 0;
    let mut control_away: u8 = 0;
    // Enemy command: which away pieces are depots, and how many are wrecked
    let depots: u32 = if mission == ENEMYCOMMAND {
        depot_mask(away)
    } else {
        0
    };
    let mut wrecked: u8 = 0;
    // Extraction: the piece id of the General to escort
    let vip: u8 = if mission == EXTRACTION {
        vip_id(home)
    } else {
        0
    };
    let mut n: u32 = 0;
    let mut word: u128 = 0;
    while n < move_count {
        assert(winner == 0, 'move after game end');
        if n % 10 == 0 {
            word = *packed[n / 10];
        }
        let mv = word % 4096;
        word /= 4096;
        let from: u8 = (mv / 64).try_into().unwrap();
        let to: u8 = (mv % 64).try_into().unwrap();
        assert(from < TILES && to < TILES && from != to && !hazard(layout, to), 'illegal move');

        let id = board.get(from.into());
        assert(id != 0 && side_of(id) == side, 'not your piece');
        let rank = *ranks[(id - 1).into()];
        assert(movable(rank), 'piece cannot move');

        let bit = pow2(id - 1);
        assert(depots & bit == 0, 'piece cannot move');
        let grounded = raining(mission, n);
        assert(shape_ok(rank, elite & bit != 0, grounded, from, to), 'illegal move');
        if rank == SCOUT {
            assert(path_clear(ref board, layout, from, to), 'path blocked');
        }

        let other = board.get(to.into());
        if other == 0 {
            board.insert(to.into(), id);
        } else {
            assert(side_of(other) != side, 'own piece there');
            let target = *ranks[(other - 1).into()];
            let other_bit = pow2(other - 1);
            // 0 = attacker falls, 1 = attacker takes the tile, 2 = both fall
            let mut result: u8 = 1;
            if target == HQ {
                winner = side;
            } else if target == BOMB {
                if rank != MINER {
                    result = 0;
                }
            } else if !spy_strike(rank, target) {
                // a chevron is worth +0.5, so compare doubled ranks
                let att: u8 = rank * 2 + if veterans & bit != 0 {
                    1
                } else {
                    0
                };
                let def: u8 = target * 2 + if veterans & other_bit != 0 {
                    1
                } else {
                    0
                };
                if att < def {
                    result = 0;
                } else if att == def {
                    result = 2;
                }
            }
            // every clash with a survivor is a kill for that survivor
            if result != 2 {
                let kill = if result == 1 {
                    bit
                } else {
                    other_bit
                };
                if veterans & kill != 0 {
                    elite = elite | kill;
                }
                veterans = veterans | kill;
            }
            // Enemy command: a depot that does not survive is wrecked, and the second one wins
            if winner == 0 && depots & other_bit != 0 && result != 0 {
                wrecked += 1;
                if wrecked >= DEPOTS_TARGET {
                    winner = side;
                }
            }
            // Extraction: the General falling in any clash loses the mission for the home side
            if winner == 0
                && vip != 0
                && ((id == vip && result != 1) || (other == vip && result != 0)) {
                winner = AWAY;
            }
            if result == 1 {
                board.insert(to.into(), id);
            } else if result == 2 {
                board.insert(to.into(), 0);
            }
        }
        board.insert(from.into(), 0);

        // Extraction: the General ending its own move on the line wins. If it fell, the game was
        // already lost above.
        if winner == 0 && id == vip && in_band(to) {
            winner = HOME;
        }

        // Rail yard: a side that ends its move holding more of the tower than the other scores a
        // point of Control, and the first to CONTROL_TARGET wins. A captured HQ ended the game
        // first.
        if mission == RAILYARD && winner == 0 {
            let other = HOME + AWAY - side;
            if tower_count(ref board, side) > tower_count(ref board, other) {
                if side == HOME {
                    control_home += 1;
                    if control_home >= CONTROL_TARGET {
                        winner = HOME;
                    }
                } else {
                    control_away += 1;
                    if control_away >= CONTROL_TARGET {
                        winner = AWAY;
                    }
                }
            }
        }

        side = HOME + AWAY - side;
        n += 1;
    }

    if winner == 0 {
        // the side now to move is stuck: the last mover wins
        assert(!has_move(ref board, layout, ranks, side, elite, depots), 'game not finished');
        winner = HOME + AWAY - side;
    }
    winner
}

// ---------------------------------------------------------------------------------------------
// Duels: two real players. The same rules as `replay`, but an illegal move is reported instead of
// reverting, so that a cheater loses the game instead of making it impossible to settle.
// ---------------------------------------------------------------------------------------------

/// Missions a duel can be played on. Enemy command and Extraction are one-sided by design.
pub fn duel_mission_ok(mission: u8) -> bool {
    mission == COASTLINE || mission == RAILYARD || mission == NIGHTSTORM
}

/// Is from -> to legal for `side` on the board as it stands? The checks `replay` asserts, as a bool.
fn move_ok(
    ref board: Felt252Dict<u8>,
    layout: u8,
    ranks: Span<u8>,
    side: u8,
    elite: u32,
    grounded: bool,
    from: u8,
    to: u8,
) -> bool {
    if from >= TILES || to >= TILES || from == to || hazard(layout, to) {
        return false;
    }
    let id = board.get(from.into());
    if id == 0 || side_of(id) != side {
        return false;
    }
    let rank = *ranks[(id - 1).into()];
    if !movable(rank) {
        return false;
    }
    if !shape_ok(rank, elite & pow2(id - 1) != 0, grounded, from, to) {
        return false;
    }
    if rank == SCOUT && !path_clear(ref board, layout, from, to) {
        return false;
    }
    let other = board.get(to.into());
    other == 0 || side_of(other) != side
}

/// Replays a duel. Returns (winner, fault):
///   (HOME or AWAY, 0)  the game ended on the last move,
///   (0, n + 1)         move n (counting from 0) was illegal, so its mover lost,
///   (0, 0)             the moves are legal but the game is not over yet.
/// A move after the game has ended counts as illegal. Panics only on malformed input.
pub fn replay_duel(
    layout: u8, mission: u8, home: Span<u8>, away: Span<u8>, move_count: u32, packed: Span<u128>,
) -> (u8, u32) {
    assert(layout < LAYOUTS, 'bad layout');
    assert(duel_mission_ok(mission), 'bad mission');
    assert(move_count > 0 && move_count <= MAX_MOVES, 'bad move count');
    assert(packed.len() == (move_count + 9) / 10, 'bad move data');

    let mut all: Array<u8> = array![];
    for r in home {
        all.append(*r);
    }
    for r in away {
        all.append(*r);
    }
    let ranks = all.span();
    let mut board: Felt252Dict<u8> = Default::default();
    let mut i: u8 = 0;
    while i < 16 {
        board.insert((32 + i).into(), i + 1);
        board.insert(i.into(), i + 17);
        i += 1;
    }

    let mut veterans: u32 = 0;
    let mut elite: u32 = 0;
    let mut side: u8 = HOME;
    let mut winner: u8 = 0;
    let mut fault: u32 = 0;
    let mut control_home: u8 = 0;
    let mut control_away: u8 = 0;
    let mut n: u32 = 0;
    let mut word: u128 = 0;
    while n < move_count && fault == 0 {
        if n % 10 == 0 {
            word = *packed[n / 10];
        }
        let mv = word % 4096;
        word /= 4096;
        let from: u8 = (mv / 64).try_into().unwrap();
        let to: u8 = (mv % 64).try_into().unwrap();

        let legal = if winner != 0 {
            false
        } else {
            move_ok(ref board, layout, ranks, side, elite, raining(mission, n), from, to)
        };
        if !legal {
            fault = n + 1;
        } else {
            let id = board.get(from.into());
            let rank = *ranks[(id - 1).into()];
            let bit = pow2(id - 1);
            let other = board.get(to.into());
            if other != 0 {
                let target = *ranks[(other - 1).into()];
                let other_bit = pow2(other - 1);
                // 0 = attacker falls, 1 = attacker takes the tile, 2 = both fall
                let mut result: u8 = 1;
                if target == HQ {
                    winner = side;
                } else if target == BOMB {
                    if rank != MINER {
                        result = 0;
                    }
                } else if !spy_strike(rank, target) {
                    let att: u8 = rank * 2 + if veterans & bit != 0 {
                        1
                    } else {
                        0
                    };
                    let def: u8 = target * 2 + if veterans & other_bit != 0 {
                        1
                    } else {
                        0
                    };
                    if att < def {
                        result = 0;
                    } else if att == def {
                        result = 2;
                    }
                }
                if result != 2 {
                    let kill = if result == 1 {
                        bit
                    } else {
                        other_bit
                    };
                    if veterans & kill != 0 {
                        elite = elite | kill;
                    }
                    veterans = veterans | kill;
                }
                if result == 1 {
                    board.insert(to.into(), id);
                } else if result == 2 {
                    board.insert(to.into(), 0);
                }
            } else {
                board.insert(to.into(), id);
            }
            board.insert(from.into(), 0);

            // Rail yard: holding more of the tower than the other side at the end of a move scores.
            if mission == RAILYARD && winner == 0 {
                let rival = HOME + AWAY - side;
                if tower_count(ref board, side) > tower_count(ref board, rival) {
                    if side == HOME {
                        control_home += 1;
                        if control_home >= CONTROL_TARGET {
                            winner = HOME;
                        }
                    } else {
                        control_away += 1;
                        if control_away >= CONTROL_TARGET {
                            winner = AWAY;
                        }
                    }
                }
            }
            side = HOME + AWAY - side;
            n += 1;
        }
    }

    if fault != 0 {
        return (0, fault);
    }
    if winner == 0 {
        if has_move(ref board, layout, ranks, side, elite, 0) {
            return (0, 0);
        }
        winner = HOME + AWAY - side;
    }
    (winner, 0)
}
