//! Play's checks (#1377), Android's `NativeMixedPair.play` and
//! `PrototypePlaybackController.play`: every feed the transport controls must
//! be ready; a live feed paused past its oldest recorded point resumes there;
//! one still outside its window fails as `LIVE_WINDOW_EXPIRED`. The host
//! seeks, plays and words the result.

use super::{
    FeedSample, FeedSide, OldestResumePlan, distinct, oldest_resume_plan, outside_live_window,
};
use crate::export;

/// What Play does with the feeds the transport controls.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayPlan {
    /// No feed to play (`NoPlayableFeeds`).
    NoFeeds,
    /// A feed can't be read, isn't ready or is in an advertisement
    /// (`NotReadyForPlay`); nothing changes.
    NotReady,
    /// Seek each target, exactly, then play every feed. A refused seek
    /// refuses the Play (`OldestResumeRefused`); afterwards Play reports
    /// `OldestResumed`.
    ResumeOldest { plan: OldestResumePlan },
    /// These live feeds are outside their windows in a way the oldest-point
    /// resume can't repair: they fail as `LIVE_WINDOW_EXPIRED` (or the view
    /// holds with `PlayStaleLive`), and any other feed plays on.
    Stale { sides: Vec<FeedSide> },
    /// Play every feed.
    Play,
}

/// Play's plan for the feeds its transport controls, in A, B order.
/// `check_live_window` is the live window check; only a pair formed outside
/// the viewer (a diagnostic) skips it.
#[export]
pub fn play_plan(feeds: Vec<FeedSample>, check_live_window: bool) -> PlayPlan {
    let feeds = distinct(&feeds);
    if feeds.is_empty() {
        return PlayPlan::NoFeeds;
    }
    if feeds.iter().any(|feed| {
        feed.sample
            .is_none_or(|sample| !sample.ready || sample.playing_ad)
    }) {
        return PlayPlan::NotReady;
    }
    if !check_live_window {
        return PlayPlan::Play;
    }
    let stale: Vec<FeedSide> = FeedSide::BOTH
        .into_iter()
        .filter(|side| {
            feeds
                .iter()
                .any(|feed| feed.side == *side && feed.sample.is_some_and(outside_live_window))
        })
        .collect();
    if stale.is_empty() {
        return PlayPlan::Play;
    }
    match oldest_resume_plan(feeds) {
        Some(plan) => PlayPlan::ResumeOldest { plan },
        None => PlayPlan::Stale { sides: stale },
    }
}
