//! The Twitch Following listing: which Helix pages it reads and the order it
//! shows (user decision, 2026-12-05: live channels first, then offline ones,
//! each group by name).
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
/// Live-stream pages one listing reads.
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
    /// The IDs of those channels found live so far.
    pub live: Vec<String>,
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
    /// The listing, each channel saying whether it is live: the first 500
    /// followed channels in [`twitch_following_order`], then, when the user
    /// follows more, the next followed channel. The catalog listing withholds
    /// that one and shows the listing as truncated (`catalog_page_apply`).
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
/// every read channel is found live or no page follows. A live stream of a
/// channel not read (followed meanwhile, or past the first 501) is ignored.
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
                let id = stream.broadcaster.id;
                if state.channels.iter().any(|channel| channel.id == id)
                    && !state.live.contains(&id)
                {
                    state.live.push(id);
                }
            }
            match page.next_cursor {
                Some(after) if state.live.len() < state.channels.len() => {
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
    let live = state.live;
    let mut channels: Vec<TwitchHelixBroadcaster> = state
        .channels
        .into_iter()
        .map(|channel| TwitchHelixBroadcaster {
            live: Some(live.contains(&channel.id)),
            ..channel
        })
        .collect();
    let more = (channels.len() > MAX_CHANNELS).then(|| channels.split_off(MAX_CHANNELS));
    let mut channels = order(channels);
    channels.extend(more.into_iter().flatten().take(1));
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

    fn no_live() -> TwitchFollowingAnswer {
        TwitchFollowingAnswer::LiveFollowed {
            page: TwitchHelixStreamPage {
                items: Vec::new(),
                next_cursor: None,
            },
        }
    }

    /// Reads `pages` of followed channels, each a page answer, then an empty
    /// live read, and returns the listing.
    fn read(
        pages: Vec<(Vec<TwitchHelixBroadcaster>, Option<&str>)>,
    ) -> Vec<TwitchHelixBroadcaster> {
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
        match twitch_following_step(state, no_live()) {
            TwitchFollowingStep::Done { channels } => channels,
            other => panic!("unexpected {other:?}"),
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
}
