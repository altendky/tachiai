//! A playback run's events as a page reports them to a host that does not
//! trust it (the desktop's main process, #1379), and a run's feed limits.

use serde_json::{Map, Value};

use crate::{
    FeedFailure, PlayerActivity, PlayerFailureCategory, PlayerFailureEvidence, export,
    feed_failure_is_valid,
};

/// A run's feed limits: a run plays at most two feeds, A (0) and B (1), and
/// Watch starts at most one provider instance for each.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteRunLimits {
    pub max_feeds: i32,
}

/// A run's feed limits.
#[export]
pub fn route_run_limits() -> RouteRunLimits {
    RouteRunLimits { max_feeds: 2 }
}

/// A feed's player as the page observed it, for its retry burst; the host
/// stamps it with its own clock.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RunFeedSample {
    pub activity: PlayerActivity,
    pub playing: bool,
    pub play_when_ready: bool,
    pub error: bool,
    /// The feed's own clock.
    pub clock_ms: Option<i64>,
    pub live_clock: Option<bool>,
}

/// One playback event from a page (the web's `RunEvent`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PageRunEvent {
    FeedReady {
        feed: i64,
    },
    /// The feed's own failure: the page never names routes or a startup
    /// refusal, which are the engine's, nor a player's own error code; it
    /// may name the player failure's category. With it, the player's own
    /// failure record and how long ago the live stream crossed a period
    /// boundary, for the retry burst's evidence (#722); a page that sends
    /// neither knows neither.
    FeedFailed {
        feed: i64,
        failure: FeedFailure,
        waiting: bool,
        retryable: bool,
        live: bool,
        player_failure: Option<PlayerFailureEvidence>,
        period_boundary_age_ms: Option<i64>,
    },
    /// Each observation of a feed's player (`None`: no player for its
    /// current attempt); `blocked`: a pair operation holds playback.
    FeedObserved {
        feed: i64,
        sample: Option<RunFeedSample>,
        blocked: bool,
    },
    UserRetry {
        feed: i64,
    },
    ManualRetry {
        feed: i64,
    },
    Paused {
        paused: bool,
    },
    BurstsCancelled,
    StreamRemoved {
        feed: i64,
    },
    FeedsRetired {
        switch: i64,
        confirmed: bool,
    },
}

/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// An object with exactly these keys.
fn exactly<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    let object = value.as_object()?;
    (object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key)))
        .then_some(object)
}

/// A safe integer of at least 0, as JavaScript's `Number.isSafeInteger`.
fn count(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER).contains(&number)).then_some(number as i64)
}

/// A feed of the run: 0 or 1.
fn feed(value: &Value) -> Option<i64> {
    count(value).filter(|feed| *feed < i64::from(route_run_limits().max_feeds))
}

fn flag(value: &Value) -> Option<bool> {
    value.as_bool()
}

/// A feed's own failure: exactly the record's keys, no player code, routes
/// or startup refusal, and the record's own rules.
fn failure(value: &Value) -> Option<FeedFailure> {
    let object = exactly(
        value,
        &[
            "reason",
            "httpStatus",
            "player",
            "transientPreparation",
            "scheduledStartEpochMs",
            "routes",
            "startup",
        ],
    )?;
    let player = &object["player"];
    let page_owned = (player.is_null()
        || exactly(player, &["category", "code"]).is_some_and(|player| player["code"].is_null()))
        && object["routes"].as_array().is_some_and(Vec::is_empty)
        && object["startup"].is_null();
    if !page_owned {
        return None;
    }
    let failure: FeedFailure = serde_json::from_value(value.clone()).ok()?;
    feed_failure_is_valid(failure.clone()).then_some(failure)
}

/// A player's own failure record: exactly its keys, a known category and
/// two flags.
fn player_failure(value: &Value) -> Option<Option<PlayerFailureEvidence>> {
    if value.is_null() {
        return Some(None);
    }
    let object = exactly(value, &["category", "sourceError", "manifestStale"])?;
    let category: PlayerFailureCategory =
        serde_json::from_value(object["category"].clone()).ok()?;
    Some(Some(PlayerFailureEvidence {
        category,
        source_error: flag(&object["sourceError"])?,
        manifest_stale: flag(&object["manifestStale"])?,
    }))
}

fn sample(value: &Value) -> Option<Option<RunFeedSample>> {
    if value.is_null() {
        return Some(None);
    }
    let object = exactly(
        value,
        &[
            "activity",
            "playing",
            "playWhenReady",
            "error",
            "clockMs",
            "liveClock",
        ],
    )?;
    let activity = match object["activity"].as_str()? {
        "idle" => PlayerActivity::Idle,
        "buffering" => PlayerActivity::Buffering,
        "ready" => PlayerActivity::Ready,
        "ended" => PlayerActivity::Ended,
        _ => return None,
    };
    let clock = &object["clockMs"];
    let live = &object["liveClock"];
    Some(Some(RunFeedSample {
        activity,
        playing: flag(&object["playing"])?,
        play_when_ready: flag(&object["playWhenReady"])?,
        error: flag(&object["error"])?,
        clock_ms: if clock.is_null() {
            None
        } else {
            Some(count(clock)?)
        },
        live_clock: if live.is_null() {
            None
        } else {
            Some(flag(live)?)
        },
    }))
}

/// A page's playback event, decoded strictly from its JSON text: exactly the
/// event's keys, a feed of 0 or 1, counts that are safe integers of at least
/// 0, and a feed failure that is the feed's own (see [`PageRunEvent`]).
/// Anything else is refused.
#[export]
pub fn page_run_event(text: String) -> Option<PageRunEvent> {
    let value: Value = serde_json::from_str(&text).ok()?;
    let kind = value.as_object()?.get("kind")?.as_str()?;
    let event = |keys: &[&str]| exactly(&value, keys);
    Some(match kind {
        "feedReady" | "userRetry" | "manualRetry" | "streamRemoved" => {
            let feed = feed(&event(&["kind", "feed"])?["feed"])?;
            match kind {
                "feedReady" => PageRunEvent::FeedReady { feed },
                "userRetry" => PageRunEvent::UserRetry { feed },
                "manualRetry" => PageRunEvent::ManualRetry { feed },
                _ => PageRunEvent::StreamRemoved { feed },
            }
        }
        "feedObserved" => {
            let object = event(&["kind", "feed", "sample", "blocked"])?;
            PageRunEvent::FeedObserved {
                feed: feed(&object["feed"])?,
                sample: sample(&object["sample"])?,
                blocked: flag(&object["blocked"])?,
            }
        }
        "paused" => PageRunEvent::Paused {
            paused: flag(&event(&["kind", "paused"])?["paused"])?,
        },
        "burstsCancelled" => {
            event(&["kind"])?;
            PageRunEvent::BurstsCancelled
        }
        "feedsRetired" => {
            let object = event(&["kind", "switch", "confirmed"])?;
            PageRunEvent::FeedsRetired {
                switch: count(&object["switch"])?,
                confirmed: flag(&object["confirmed"])?,
            }
        }
        "feedFailed" => {
            const KEYS: [&str; 6] = ["kind", "feed", "failure", "waiting", "retryable", "live"];
            // The player's evidence is sent whole or not at all.
            let object = event(&KEYS).or_else(|| {
                event(&[KEYS.as_slice(), &["playerFailure", "periodBoundaryAgeMs"]].concat())
            })?;
            let age = object.get("periodBoundaryAgeMs").unwrap_or(&Value::Null);
            PageRunEvent::FeedFailed {
                feed: feed(&object["feed"])?,
                failure: failure(&object["failure"])?,
                waiting: flag(&object["waiting"])?,
                retryable: flag(&object["retryable"])?,
                live: flag(&object["live"])?,
                player_failure: player_failure(
                    object.get("playerFailure").unwrap_or(&Value::Null),
                )?,
                period_boundary_age_ms: if age.is_null() {
                    None
                } else {
                    Some(count(age)?)
                },
            }
        }
        _ => return None,
    })
}
