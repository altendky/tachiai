//! The Twitch Following listing: which Helix pages it reads and the order it
//! shows (user decision, 2026-12-05: live channels first, then offline ones,
//! each group by name). Live followed channels beyond the 500 most recent
//! follows are listed too (user decision, 2026-12-05, #1190).
//!
//! Following is read whole and then sorted, so it shows no continuation.
//! The plan is sans-IO: [`twitch_following_start`] gives the first request
//! for the catalog grant's own user; the host sends each state's request
//! ([`crate::twitch_helix_url`]), reads the answer with
//! [`crate::twitch_helix_following`] or [`crate::twitch_helix_streams`] and
//! passes it to [`twitch_following_step`] until it is done or refused.

use std::cmp::Ordering;

use crate::export;
use crate::timing::sha256::hex_digest;

use super::catalog::TwitchHelixQuery;
use super::helix::{TwitchHelixBroadcaster, TwitchHelixBroadcasterPage, TwitchHelixStreamPage};

/// Followed channels a listing shows: the catalog's result limit.
const MAX_CHANNELS: usize = 500;
/// Followed-channel pages one listing reads: 500 channels at 20 rows a page,
/// with room for empty pages.
const MAX_FOLLOWED_PAGES: i32 = 32;
/// Live-stream pages one listing reads: 501 live channels at 100 rows a
/// page, with room for empty pages.
const MAX_LIVE_PAGES: i32 = 16;

/// A Following listing being read. Start with [`twitch_following_start`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchFollowingState {
    /// The request to send next: [`TwitchHelixQuery::Following`] (newest
    /// follow first) or [`TwitchHelixQuery::FollowedStreams`].
    pub request: TwitchHelixQuery,
    /// The followed channels read so far, each ID once, in Twitch's order.
    pub channels: Vec<TwitchHelixBroadcaster>,
    /// The followed channels found live so far, each ID once, in Twitch's
    /// order, as the live streams give them: read or not.
    pub live: Vec<TwitchHelixBroadcaster>,
    /// SHA-256 keys of the cursors this request's endpoint has given.
    pub visited: Vec<String>,
    /// Pages this request's endpoint has answered.
    pub pages: i32,
}

/// A parsed answer to the state's request.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchFollowingAnswer {
    /// A followed-channels page ([`crate::twitch_helix_following`]).
    Followed { page: TwitchHelixBroadcasterPage },
    /// A followed live-streams page ([`crate::twitch_helix_streams`]).
    LiveFollowed { page: TwitchHelixStreamPage },
}

/// What a Following listing does next.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchFollowingStep {
    /// Send `state.request`, then pass its answer with `state`.
    Request { state: TwitchFollowingState },
    /// The listing, each channel saying whether it is live: at most 500
    /// followed channels in [`twitch_following_order`], then, when more are
    /// known, one withheld channel. The catalog listing withholds
    /// that one and shows the listing as truncated (`catalog_page_apply`).
    ///
    /// The 500 are the live followed channels first, read or not, in the
    /// live streams' order, and then the read offline ones, newest follow
    /// first. So a live channel beyond the 500 most recent follows takes the
    /// place of the oldest offline one among them, which is then withheld.
    Done {
        channels: Vec<TwitchHelixBroadcaster>,
    },
    /// An answer to another request, a cursor given before, or more pages
    /// than the listing reads: the listing fails as temporary.
    Refused,
}

/// A new Following listing of the channels `user_id` follows: its first
/// request.
#[export]
pub fn twitch_following_start(user_id: String) -> TwitchFollowingState {
    TwitchFollowingState {
        request: TwitchHelixQuery::Following {
            user_id,
            after: None,
        },
        channels: Vec::new(),
        live: Vec::new(),
        visited: Vec::new(),
        pages: 0,
    }
}

/// The step after `answer` to `state`'s request.
///
/// Followed channels are read in Twitch's order until more than 500 are
/// known or no page follows; a channel listed again keeps its first place.
/// Then, unless none is followed, the followed live streams are read until
/// more than 500 are known or no page follows. A live channel not read
/// (past the first 501 follows, or followed meanwhile) is listed from its
/// stream's broadcaster; a channel listed again keeps its first place.
/// A cursor an endpoint gave before, more than 32 followed-channel pages or
/// more than 16 live-stream pages refuse the listing.
#[export]
pub fn twitch_following_step(
    state: TwitchFollowingState,
    answer: TwitchFollowingAnswer,
) -> TwitchFollowingStep {
    let mut state = state;
    let user_id = match &state.request {
        TwitchHelixQuery::Following { user_id, .. }
        | TwitchHelixQuery::FollowedStreams { user_id, .. } => user_id.clone(),
        _ => return TwitchFollowingStep::Refused,
    };
    match (&state.request, answer) {
        (TwitchHelixQuery::Following { .. }, TwitchFollowingAnswer::Followed { page }) => {
            state.pages = state.pages.saturating_add(1);
            for channel in page.items {
                if state.channels.len() > MAX_CHANNELS {
                    break;
                }
                if !state.channels.iter().any(|known| known.id == channel.id) {
                    state.channels.push(channel);
                }
            }
            match page.next_cursor {
                Some(after) if state.channels.len() <= MAX_CHANNELS => {
                    next(state, after, MAX_FOLLOWED_PAGES, |after| {
                        TwitchHelixQuery::Following { user_id, after }
                    })
                }
                _ if state.channels.is_empty() => done(state),
                _ => TwitchFollowingStep::Request {
                    state: TwitchFollowingState {
                        request: TwitchHelixQuery::FollowedStreams {
                            user_id,
                            after: None,
                        },
                        visited: Vec::new(),
                        pages: 0,
                        ..state
                    },
                },
            }
        }
        (
            TwitchHelixQuery::FollowedStreams { .. },
            TwitchFollowingAnswer::LiveFollowed { page },
        ) => {
            state.pages = state.pages.saturating_add(1);
            for stream in page.items {
                if state.live.len() > MAX_CHANNELS {
                    break;
                }
                if !state
                    .live
                    .iter()
                    .any(|known| known.id == stream.broadcaster.id)
                {
                    state.live.push(stream.broadcaster);
                }
            }
            match page.next_cursor {
                Some(after) if state.live.len() <= MAX_CHANNELS => {
                    next(state, after, MAX_LIVE_PAGES, |after| {
                        TwitchHelixQuery::FollowedStreams { user_id, after }
                    })
                }
                _ => done(state),
            }
        }
        _ => TwitchFollowingStep::Refused,
    }
}

/// The request after `after`, unless the endpoint gave it before or has
/// answered `max_pages`.
fn next(
    mut state: TwitchFollowingState,
    after: String,
    max_pages: i32,
    request: impl FnOnce(Option<String>) -> TwitchHelixQuery,
) -> TwitchFollowingStep {
    let key = hex_digest(after.as_bytes());
    if state.pages >= max_pages || state.visited.contains(&key) {
        return TwitchFollowingStep::Refused;
    }
    state.visited.push(key);
    state.request = request(Some(after));
    TwitchFollowingStep::Request { state }
}

fn done(state: TwitchFollowingState) -> TwitchFollowingStep {
    let TwitchFollowingState {
        channels: read,
        live,
        ..
    } = state;
    let live_channel = |channel: TwitchHelixBroadcaster| TwitchHelixBroadcaster {
        live: Some(true),
        ..channel
    };
    let mut channels: Vec<TwitchHelixBroadcaster> = live
        .iter()
        .map(|stream| {
            let channel = read.iter().find(|channel| channel.id == stream.id);
            live_channel(channel.unwrap_or(stream).clone())
        })
        .collect();
    channels.extend(
        read.into_iter()
            .filter(|channel| !live.iter().any(|stream| stream.id == channel.id))
            .map(|channel| TwitchHelixBroadcaster {
                live: Some(false),
                ..channel
            }),
    );
    let withheld = (channels.len() > MAX_CHANNELS).then(|| channels.split_off(MAX_CHANNELS));
    let mut channels = order(channels);
    channels.extend(withheld.into_iter().flatten().take(1));
    TwitchFollowingStep::Done { channels }
}

/// A name's sort key: each character upper-cased and then lower-cased with
/// Unicode's full case mappings (so `ß` matches `ss` and `ς` matches `σ`),
/// compared by code point. No locale and no normalization.
fn folded(name: &str) -> impl Iterator<Item = char> + '_ {
    name.chars()
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
}

fn compare(a: &TwitchHelixBroadcaster, b: &TwitchHelixBroadcaster) -> Ordering {
    let offline = |channel: &TwitchHelixBroadcaster| channel.live != Some(true);
    offline(a)
        .cmp(&offline(b))
        .then_with(|| folded(&a.name).cmp(folded(&b.name)))
        .then_with(|| a.login.cmp(&b.login))
        .then_with(|| a.id.cmp(&b.id))
}

fn order(mut channels: Vec<TwitchHelixBroadcaster>) -> Vec<TwitchHelixBroadcaster> {
    channels.sort_by(compare);
    channels
}

/// Following's order (user decision, 2026-12-05): live channels first, then
/// the others; within each, by display name compared without case, then by
/// login, then by ID. Names are compared character by character after
/// upper-casing and then lower-casing each with Unicode's full case mappings,
/// by code point, the same on every platform: no locale collation and no
/// normalization. ASCII digits sort before letters; Latin before Greek and
/// Cyrillic; Japanese after them, hiragana before katakana before kanji,
/// each by code point rather than reading.
#[export]
pub fn twitch_following_order(
    channels: Vec<TwitchHelixBroadcaster>,
) -> Vec<TwitchHelixBroadcaster> {
    order(channels)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::twitch::helix::TwitchHelixStream;

    #[test]
    fn folding_matches_unicode_full_case_folding_for_common_letters() {
        let key = |name: &str| folded(name).collect::<String>();
        assert_eq!(key("Straße"), "strasse");
        assert_eq!(key("ΟΔΟΣ"), key("οδος"));
        assert_eq!(key("ﬁsh"), "fish");
        assert_eq!(key("ДОБРО"), "добро");
        assert_eq!(key("すもう"), "すもう");
    }

    fn channel(index: usize) -> TwitchHelixBroadcaster {
        TwitchHelixBroadcaster {
            id: (index + 1).to_string(),
            login: format!("channel{index}"),
            // Reverse order, so sorting moves them.
            name: format!("Channel {:04}", 1_000 - index),
            live: None,
        }
    }

    fn followed(items: Vec<TwitchHelixBroadcaster>, cursor: Option<&str>) -> TwitchFollowingAnswer {
        TwitchFollowingAnswer::Followed {
            page: TwitchHelixBroadcasterPage {
                items,
                next_cursor: cursor.map(str::to_owned),
            },
        }
    }

    fn streaming(
        channels: &[TwitchHelixBroadcaster],
        cursor: Option<&str>,
    ) -> TwitchFollowingAnswer {
        TwitchFollowingAnswer::LiveFollowed {
            page: TwitchHelixStreamPage {
                items: channels
                    .iter()
                    .map(|channel| TwitchHelixStream {
                        id: format!("stream{}", channel.id),
                        broadcaster: TwitchHelixBroadcaster {
                            live: Some(true),
                            ..channel.clone()
                        },
                    })
                    .collect(),
                next_cursor: cursor.map(str::to_owned),
            },
        }
    }

    fn no_live() -> TwitchFollowingAnswer {
        streaming(&[], None)
    }

    fn paged(
        channels: &[TwitchHelixBroadcaster],
    ) -> Vec<(Vec<TwitchHelixBroadcaster>, Option<String>)> {
        let mut pages: Vec<_> = pages_of(channels)
            .into_iter()
            .enumerate()
            .map(|(index, page)| (page, Some(format!("c{index}"))))
            .collect();
        if let Some(last) = pages.last_mut() {
            last.1 = None;
        }
        pages
    }

    /// Reads `pages` of followed channels, each a page answer, then an empty
    /// live read, and returns the listing.
    fn read(
        pages: Vec<(Vec<TwitchHelixBroadcaster>, Option<&str>)>,
    ) -> Vec<TwitchHelixBroadcaster> {
        let state = followed_whole(pages);
        match twitch_following_step(state, no_live()) {
            TwitchFollowingStep::Done { channels } => channels,
            other => panic!("unexpected {other:?}"),
        }
    }

    /// Reads `pages` of followed channels and returns the state asking for
    /// the live streams.
    fn followed_whole(
        pages: Vec<(Vec<TwitchHelixBroadcaster>, Option<&str>)>,
    ) -> TwitchFollowingState {
        let mut state = twitch_following_start("9000".to_owned());
        for (items, cursor) in pages {
            match twitch_following_step(state, followed(items, cursor)) {
                TwitchFollowingStep::Request { state: next } => state = next,
                other => panic!("unexpected {other:?}"),
            }
        }
        assert_eq!(
            state.request,
            TwitchHelixQuery::FollowedStreams {
                user_id: "9000".to_owned(),
                after: None
            }
        );
        state
    }

    /// Reads the live streams from `state`, each a page answer, and returns
    /// the listing.
    fn live_read(
        mut state: TwitchFollowingState,
        pages: Vec<(Vec<TwitchHelixBroadcaster>, Option<String>)>,
    ) -> Vec<TwitchHelixBroadcaster> {
        let count = pages.len();
        for (index, (items, cursor)) in pages.into_iter().enumerate() {
            match twitch_following_step(state, streaming(&items, cursor.as_deref())) {
                TwitchFollowingStep::Request { state: next } if index + 1 < count => state = next,
                TwitchFollowingStep::Done { channels } if index + 1 == count => {
                    return channels;
                }
                other => panic!("unexpected {other:?} at live page {index}"),
            }
        }
        panic!("no live page")
    }

    fn as_live(channel: &TwitchHelixBroadcaster, live: bool) -> TwitchHelixBroadcaster {
        TwitchHelixBroadcaster {
            live: Some(live),
            ..channel.clone()
        }
    }

    fn pages_of(channels: &[TwitchHelixBroadcaster]) -> Vec<Vec<TwitchHelixBroadcaster>> {
        channels.chunks(100).map(<[_]>::to_vec).collect()
    }

    #[test]
    fn exactly_500_followed_channels_are_listed_whole() {
        let all: Vec<_> = (0..500).map(channel).collect();
        let mut pages: Vec<_> = pages_of(&all)
            .into_iter()
            .map(|page| (page, Some("more")))
            .collect();
        // Distinct cursors, and a last page without one.
        let cursors = ["c1", "c2", "c3", "c4"];
        for (page, cursor) in pages.iter_mut().zip(cursors) {
            page.1 = Some(cursor);
        }
        pages.last_mut().unwrap().1 = None;
        let listed = read(pages);
        assert_eq!(listed.len(), 500);
        assert_eq!(listed.first().unwrap().id, "500");
        assert_eq!(listed.last().unwrap().id, "1");
    }

    #[test]
    fn exactly_500_with_another_empty_page_is_not_truncated() {
        let all: Vec<_> = (0..500).map(channel).collect();
        let mut pages: Vec<_> = pages_of(&all)
            .into_iter()
            .zip(["c1", "c2", "c3", "c4", "c5"])
            .map(|(page, cursor)| (page, Some(cursor)))
            .collect();
        pages.push((Vec::new(), None));
        assert_eq!(read(pages).len(), 500);
    }

    #[test]
    fn more_than_500_lists_the_first_500_sorted_then_the_next_follow() {
        let all: Vec<_> = (0..550).map(channel).collect();
        let pages: Vec<_> = pages_of(&all)
            .into_iter()
            .zip(["c1", "c2", "c3", "c4", "c5", "c6"])
            .map(|(page, cursor)| (page, Some(cursor)))
            .collect();
        // The sixth page reaches 501; its cursor is not followed.
        let listed = read(pages);
        assert_eq!(listed.len(), 501);
        let mut expected: Vec<_> = all[..500].to_vec();
        expected.reverse();
        let expected: Vec<_> = expected
            .into_iter()
            .chain([all[500].clone()])
            .map(|channel| TwitchHelixBroadcaster {
                live: Some(false),
                ..channel
            })
            .collect();
        assert_eq!(listed, expected);
    }

    #[test]
    fn a_live_channel_not_read_is_listed_in_the_live_group() {
        let all: Vec<_> = (0..3).map(channel).collect();
        let state = followed_whole(vec![(all.clone(), None)]);
        let unread = TwitchHelixBroadcaster {
            id: "77".to_owned(),
            login: "unread".to_owned(),
            name: "Channel 0999".to_owned(),
            live: None,
        };
        // Channel 2's stream twice: listed once.
        let streams = vec![all[2].clone(), unread.clone(), all[2].clone()];
        let listed = live_read(state, vec![(streams, None)]);
        assert_eq!(
            listed,
            vec![
                as_live(&all[2], true),
                as_live(&unread, true),
                as_live(&all[1], false),
                as_live(&all[0], false),
            ]
        );
    }

    #[test]
    fn live_channels_beyond_500_follows_replace_the_oldest_offline_ones() {
        let all: Vec<_> = (0..550).map(channel).collect();
        let pages: Vec<_> = pages_of(&all)
            .into_iter()
            .zip(["c1", "c2", "c3", "c4", "c5", "c6"])
            .map(|(page, cursor)| (page, Some(cursor)))
            .collect();
        let state = followed_whole(pages);
        assert_eq!(state.channels.len(), 501);
        // Followed channels 0 and 530 to 539 are live: ten not read.
        let live: Vec<_> = [&all[..1], &all[530..540]].concat();
        let listed = live_read(state, vec![(live.clone(), None)]);
        assert_eq!(listed.len(), 501);
        let mut expected: Vec<_> = live.iter().map(|channel| as_live(channel, true)).collect();
        expected.extend(all[1..490].iter().map(|channel| as_live(channel, false)));
        let expected = twitch_following_order(expected);
        assert_eq!(listed[..500], expected[..]);
        // The oldest offline follow shown is 489; 490 is withheld first.
        assert_eq!(listed[500], as_live(&all[490], false));
    }

    #[test]
    fn live_streams_are_read_until_more_than_500_are_known() {
        let followed = vec![channel(0)];
        let live: Vec<_> = (1..700).map(channel).collect();
        let state = followed_whole(vec![(followed.clone(), None)]);
        let mut pages = paged(&live);
        // The sixth page reaches 501; its cursor is not followed.
        assert!(pages[5].1.is_some());
        pages.truncate(6);
        let listed = live_read(state, pages);
        assert_eq!(listed.len(), 501);
        assert!(listed.iter().all(|channel| channel.live == Some(true)));
        let expected =
            twitch_following_order(live[..500].iter().map(|c| as_live(c, true)).collect());
        assert_eq!(listed[..500], expected[..]);
        assert_eq!(listed[500], as_live(&live[500], true));
    }

    #[test]
    fn a_live_read_stops_at_the_last_page_with_everything_listed() {
        let followed: Vec<_> = (0..10).map(channel).collect();
        let others: Vec<_> = (10..160).map(channel).collect();
        let state = followed_whole(vec![(followed.clone(), None)]);
        // Every read channel is live on the first page; the second still
        // lists channels not read.
        let live = [&followed[..], &others[..]].concat();
        let listed = live_read(state, paged(&live));
        assert_eq!(listed.len(), 160);
        assert!(listed.iter().all(|channel| channel.live == Some(true)));
    }
}
