//! Integer Elo, the same arithmetic as the front end's src/rating/elo.ts.
pub const START_RATING: u32 = 1000;
/// Beating a bot cannot lift a rating above this. Higher ratings are for multiplayer.
pub const BOT_CAP: u32 = 1600;
pub const BOTS: u8 = 4;

/// Garrison, Fortress, Blitz, Shadow.
pub fn bot_rating(bot: u8) -> u32 {
    assert(bot < BOTS, 'bad bot');
    900 + 200 * bot.into()
}

/// The bot whose rating is closest to the player's, the weaker one on a tie.
pub fn match_bot(rating: u32) -> u8 {
    if rating <= 1000 {
        0
    } else if rating <= 1200 {
        1
    } else if rating <= 1400 {
        2
    } else {
        3
    }
}

/// Expected score in basis points for a gap of 20 * i points.
fn table(i: u32) -> u32 {
    let t: [u32; 42] = [
        5000, 5288, 5573, 5855, 6131, 6401, 6661, 6912, 7153, 7381, 7597, 7801, 7992, 8171, 8337,
        8490, 8632, 8762, 8882, 8991, 9091, 9182, 9264, 9339, 9406, 9468, 9523, 9572, 9617, 9657,
        9693, 9726, 9755, 9781, 9804, 9825, 9844, 9861, 9876, 9889, 9901, 9912,
    ];
    *t.span()[i]
}

fn expected_bp(player: u32, opponent: u32) -> u32 {
    let higher = player >= opponent;
    let gap = if higher {
        player - opponent
    } else {
        opponent - player
    };
    let d = if gap > 800 {
        800
    } else {
        gap
    };
    let i = d / 20;
    let e = table(i) + (table(i + 1) - table(i)) * (d % 20) / 20;
    if higher {
        e
    } else {
        10000 - e
    }
}

/// The rating after a ranked match against a bot.
pub fn after_match(player: u32, bot: u32, won: bool) -> u32 {
    let e = expected_bp(player, bot);
    if won {
        let after = player + (32 * (10000 - e) + 5000) / 10000;
        if after <= BOT_CAP {
            after
        } else if player > BOT_CAP {
            player
        } else {
            BOT_CAP
        }
    } else {
        let loss = (32 * e + 5000) / 10000;
        if loss > player {
            0
        } else {
            player - loss
        }
    }
}

/// The rating after a duel between two real players. Same arithmetic as against a bot, with no cap:
/// this is where ratings above `BOT_CAP` are earned. Both sides are computed from the ratings
/// before the match.
pub fn after_duel(player: u32, opponent: u32, won: bool) -> u32 {
    let e = expected_bp(player, opponent);
    if won {
        player + (32 * (10000 - e) + 5000) / 10000
    } else {
        let loss = (32 * e + 5000) / 10000;
        if loss > player {
            0
        } else {
            player - loss
        }
    }
}
