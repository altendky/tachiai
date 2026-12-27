//! The time limits a feed's preparation and the viewer's own waits run
//! under (#1381): Android's `CatalogTwitchPreparation` and Twitch catalog
//! runs, and the browser's player, catalog and runtime checks, which copied
//! them; the viewer's live catch-up, route install, original-player pause
//! and authorization re-check (#1498); the viewer's tick and health
//! sample cadences (#1543); its periodic diagnostic lines (#1557); and the
//! wait for a pair's shared start (#1637).

use crate::{abema_preparation_limits, export};

use super::FeedProvider;

/// One feed's source preparation and media load together: Android's Twitch
/// source deadline, and each of its checks of the stored source.
const PREPARATION_MS: i32 = 30_000;
/// One catalog listing, search or page request (Android's Twitch catalog
/// run budget).
const CATALOG_REQUEST_MS: i32 = 30_000;
/// How many more times the browser checks for ABEMA's pinned runtime after a
/// failed check while ABEMA stays configured, and the wait before each.
const RUNTIME_PROBE_RETRIES: i32 = 3;
const RUNTIME_PROBE_RETRY_MS: i32 = 30_000;
/// The longest a seek waits to settle before it is a failure.
const SEEK_SETTLE_MS: i32 = 5_000;
/// How far from its target a seek may land and still have arrived; a short
/// move uses half its length instead.
const SEEK_TOLERANCE_MS: i32 = 100;
/// The longest a fresh feed waits for its media before its remembered
/// position is restored.
const RESTORE_READY_MS: i32 = 10_000;
/// The longest a live feed's initial move to its live position may take
/// before the feed fails with `LIVE_POSITION_FAILED` (Android's viewer).
const LIVE_CATCH_UP_MS: i32 = 8_000;
/// The longest a shared route's proxy install may take before it is a
/// failure (Android's process-wide WebView route).
const ROUTE_INSTALL_MS: i32 = 3_000;
/// The longest the viewer waits for each provider's original player to
/// pause before that feed fails with `ORIGINAL_PLAYER_NOT_PAUSED`.
const ORIGINAL_PAUSE_MS: i32 = 3_000;
/// How often a playing feed's provider authorization is checked again; one
/// check runs at a time.
const AUTHORIZATION_POLL_MS: i32 = 5_000;
/// How often the viewer looks at its feeds: their readiness, failures and
/// the retry burst's sustained progress (Android's viewer tick).
const VIEWER_TICK_MS: i32 = 200;
/// How often each feed's player is sampled for its health and its retry
/// burst's evidence (Android's playback health sample).
const HEALTH_SAMPLE_MS: i32 = 1_000;
/// How often the viewer writes its feeds' timing snapshots and pending
/// targets while a move holds the pair (Android's `CHECK` lines).
const TIMING_CHECK_MS: i32 = 1_000;
/// How often the viewer writes a building delay's remaining wait (#618),
/// which can last minutes.
const DELAY_BUILD_WAIT_MS: i32 = 10_000;
/// How often the viewer writes each feed's sample, its quality and the pair
/// offset drift.
const FEED_SAMPLE_MS: i32 = 5_000;
/// The longest feeds that are told to play together wait to have loaded what
/// they start with (iPhone's shared start, #1637).
const JOINT_START_MS: i32 = 1_000;

/// The time limits of a feed's preparation and the viewer's waits.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PlaybackLimits {
    /// One feed's source preparation and media load together.
    pub preparation_ms: i32,
    /// One catalog listing, search or page request.
    pub catalog_request_ms: i32,
    /// Further checks for a provider's runtime after a failed one.
    pub runtime_probe_retries: i32,
    /// The wait before each further runtime check.
    pub runtime_probe_retry_ms: i32,
    /// The longest a seek waits to settle.
    pub seek_settle_ms: i32,
    /// How far from its target a seek may land; a shorter move allows half
    /// its length.
    pub seek_tolerance_ms: i32,
    /// The longest a fresh feed waits for its media before its remembered
    /// position is restored.
    pub restore_ready_ms: i32,
    /// The longest a live feed's initial move to its live position may
    /// take before it fails with `LIVE_POSITION_FAILED`.
    pub live_catch_up_ms: i32,
    /// The longest a shared route's install may take.
    pub route_install_ms: i32,
    /// The longest the viewer waits for an original player to pause before
    /// that feed fails with `ORIGINAL_PLAYER_NOT_PAUSED`.
    pub original_pause_ms: i32,
    /// How often a playing feed's provider authorization is checked again;
    /// one check runs at a time.
    pub authorization_poll_ms: i32,
    /// How often the viewer looks at its feeds.
    pub viewer_tick_ms: i32,
    /// How often each feed's player is sampled for its health.
    pub health_sample_ms: i32,
    /// How often the feeds' timing snapshots and pending targets are written
    /// while a move holds the pair.
    pub timing_check_ms: i32,
    /// How often a building delay's remaining wait is written.
    pub delay_build_wait_ms: i32,
    /// How often each feed's sample, its quality and the pair offset drift
    /// are written.
    pub feed_sample_ms: i32,
    /// The longest feeds that are told to play together wait to start at one
    /// moment before each starts by itself.
    pub joint_start_ms: i32,
}

/// The longest a feed of `provider` may take from the start of its
/// preparation until its player has its media, in milliseconds. Twitch's is
/// [`PlaybackLimits`]' `preparation_ms`; ABEMA's is the time its page has to
/// be ready and one read of the source it chose
/// ([`crate::AbemaPreparationLimits`]), as Android's cached playback waits.
#[export]
pub fn feed_preparation_ms(provider: FeedProvider) -> i64 {
    match provider {
        FeedProvider::Twitch => i64::from(PREPARATION_MS),
        FeedProvider::Abema => {
            let limits = abema_preparation_limits();
            limits.readiness_ms + limits.source_selection_ms
        }
    }
}

/// The time limits of a feed's preparation and the viewer's waits.
#[export]
pub fn playback_limits() -> PlaybackLimits {
    PlaybackLimits {
        preparation_ms: PREPARATION_MS,
        catalog_request_ms: CATALOG_REQUEST_MS,
        runtime_probe_retries: RUNTIME_PROBE_RETRIES,
        runtime_probe_retry_ms: RUNTIME_PROBE_RETRY_MS,
        seek_settle_ms: SEEK_SETTLE_MS,
        seek_tolerance_ms: SEEK_TOLERANCE_MS,
        restore_ready_ms: RESTORE_READY_MS,
        live_catch_up_ms: LIVE_CATCH_UP_MS,
        route_install_ms: ROUTE_INSTALL_MS,
        original_pause_ms: ORIGINAL_PAUSE_MS,
        authorization_poll_ms: AUTHORIZATION_POLL_MS,
        viewer_tick_ms: VIEWER_TICK_MS,
        health_sample_ms: HEALTH_SAMPLE_MS,
        timing_check_ms: TIMING_CHECK_MS,
        delay_build_wait_ms: DELAY_BUILD_WAIT_MS,
        feed_sample_ms: FEED_SAMPLE_MS,
        joint_start_ms: JOINT_START_MS,
    }
}
