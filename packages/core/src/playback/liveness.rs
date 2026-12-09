//! Native playback liveness (#1380, from Android's
//! `NativePlaybackDiagnostics.kt`): what a player's sampled state says about
//! whether its clock and its rendered frames are moving. Observations only,
//! never fault attribution, recovery authority or a watchdog. Fixed scalars
//! only: no identity, format, URL or error text.

use crate::export;

/// How long the clock or the rendered frames may stand still before a
/// playing player is reported as not progressing.
const STALL_MS: i64 = 5_000;

/// What a native player's latest sample says about its playback.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NativePlaybackLivenessState {
    /// No usable sample.
    Unavailable,
    /// The sample is not fresh.
    Cached,
    Released,
    Error,
    Idle,
    Buffering,
    Ended,
    /// Not asked to play.
    Held,
    /// Playback suppressed, such as by audio focus.
    Suppressed,
    ReadyNotPlaying,
    ClockUnavailable,
    /// Playing, with no stall and no progress of both kinds yet seen.
    Observing,
    Progressing,
    /// The clock advances and no frame count is available.
    ClockProgressOnly,
    NoClockProgress,
    NoRenderProgress,
}

/// One sample of a native player, as the tracker reads it. Times are the
/// device's elapsed clock; `clock_ms` is an in-memory own-clock comparison
/// input, never a provider timestamp to keep.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NativePlaybackLivenessSample {
    pub observed_at_elapsed_ms: i64,
    pub sample_age_ms: i64,
    pub released: bool,
    pub play_when_ready: bool,
    pub playing: bool,
    /// Media3's player state, 1 to 4.
    pub state: i32,
    pub suppression_reason: i32,
    /// Whether the player holds an error.
    pub error: bool,
    pub clock_ms: Option<i64>,
    pub live_clock: Option<bool>,
    pub rendered_frames: Option<i64>,
    pub decoder_generation: Option<i64>,
}

/// The last playing sample's comparison values.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NativePlaybackLivenessPrevious {
    pub observed_at_elapsed_ms: i64,
    pub clock_ms: i64,
    pub live_clock: bool,
    pub rendered_frames: Option<i64>,
    pub decoder_generation: Option<i64>,
}

/// What the tracker remembers between samples of one player. The default is
/// a fresh tracker; a host starts again from it when the member changes.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct NativePlaybackLivenessTracker {
    pub previous: Option<NativePlaybackLivenessPrevious>,
    pub last_clock_progress_ms: Option<i64>,
    pub last_render_progress_ms: Option<i64>,
    pub clock_advanced: bool,
    pub render_advanced: bool,
}

/// The state, and how long ago the clock and the frames last moved.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NativePlaybackLivenessObservation {
    pub state: NativePlaybackLivenessState,
    pub clock_progress_age_ms: Option<i64>,
    pub render_progress_age_ms: Option<i64>,
}

/// The tracker after a sample, and what the sample showed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NativePlaybackLivenessStep {
    pub tracker: NativePlaybackLivenessTracker,
    pub observation: NativePlaybackLivenessObservation,
}

/// A fresh tracker.
#[export]
pub fn native_playback_liveness_tracker() -> NativePlaybackLivenessTracker {
    NativePlaybackLivenessTracker::default()
}

/// Reads one sample (none when the player gave none). A player that is not
/// playing resets the tracker. A decoder replacement, a clock that went back
/// or changed kind, or frames that went back start a fresh grace interval.
/// A clock or frame count that stands still for 5 s is reported.
#[export]
pub fn native_playback_liveness_observe(
    tracker: NativePlaybackLivenessTracker,
    sample: Option<NativePlaybackLivenessSample>,
) -> NativePlaybackLivenessStep {
    use NativePlaybackLivenessState as S;
    let inactive = |state| NativePlaybackLivenessStep {
        tracker: NativePlaybackLivenessTracker::default(),
        observation: NativePlaybackLivenessObservation {
            state,
            clock_progress_age_ms: None,
            render_progress_age_ms: None,
        },
    };
    let Some(value) = sample else {
        return inactive(S::Unavailable);
    };
    if value.observed_at_elapsed_ms < 0 || value.sample_age_ms < 0 {
        return inactive(S::Unavailable);
    }
    if value.released {
        return inactive(S::Released);
    }
    if value.error {
        return inactive(S::Error);
    }
    if value.sample_age_ms != 0 {
        return inactive(S::Cached);
    }
    match value.state {
        1 => return inactive(S::Idle),
        2 => return inactive(S::Buffering),
        4 => return inactive(S::Ended),
        3 => {}
        _ => return inactive(S::Unavailable),
    }
    if !value.play_when_ready {
        return inactive(S::Held);
    }
    if value.suppression_reason > 0 {
        return inactive(S::Suppressed);
    }
    if !value.playing {
        return inactive(S::ReadyNotPlaying);
    }
    let (Some(clock), Some(live_clock)) = (value.clock_ms, value.live_clock) else {
        return inactive(S::ClockUnavailable);
    };
    if clock < 0 {
        return inactive(S::ClockUnavailable);
    }
    let mut next = tracker;
    let now = value.observed_at_elapsed_ms;
    let fresh = match &next.previous {
        None => true,
        Some(before) => {
            now < before.observed_at_elapsed_ms
                || before.live_clock != live_clock
                || clock < before.clock_ms
                || before.decoder_generation != value.decoder_generation
                || matches!((before.rendered_frames, value.rendered_frames),
                    (Some(before), Some(after)) if after < before)
        }
    };
    if fresh {
        next.last_clock_progress_ms = Some(now);
        next.last_render_progress_ms = value.rendered_frames.map(|_| now);
        next.clock_advanced = false;
        next.render_advanced = false;
    } else if let Some(before) = &next.previous {
        if clock > before.clock_ms {
            next.last_clock_progress_ms = Some(now);
            next.clock_advanced = true;
        }
        match (before.rendered_frames, value.rendered_frames) {
            (_, None) => {
                next.last_render_progress_ms = None;
                next.render_advanced = false;
            }
            (None, Some(_)) => next.last_render_progress_ms = Some(now),
            (Some(before), Some(after)) if after > before => {
                next.last_render_progress_ms = Some(now);
                next.render_advanced = true;
            }
            _ => {}
        }
    }
    next.previous = Some(NativePlaybackLivenessPrevious {
        observed_at_elapsed_ms: now,
        clock_ms: clock,
        live_clock,
        rendered_frames: value.rendered_frames,
        decoder_generation: value.decoder_generation,
    });
    let clock_age = native_diagnostic_age(now, next.last_clock_progress_ms);
    let render_age = native_diagnostic_age(now, next.last_render_progress_ms);
    let state = if clock_age.is_some_and(|age| age >= STALL_MS) {
        S::NoClockProgress
    } else if render_age.is_some_and(|age| age >= STALL_MS) {
        S::NoRenderProgress
    } else if next.clock_advanced && value.rendered_frames.is_none() {
        S::ClockProgressOnly
    } else if next.clock_advanced && next.render_advanced {
        S::Progressing
    } else {
        S::Observing
    };
    NativePlaybackLivenessStep {
        tracker: next,
        observation: NativePlaybackLivenessObservation {
            state,
            clock_progress_age_ms: clock_age,
            render_progress_age_ms: render_age,
        },
    }
}

/// How long ago `began` was at `now` on the device's elapsed clock: none
/// when either is unknown or negative, `began` is later, or the difference
/// overflows.
#[export]
pub fn native_diagnostic_age(now: i64, began: Option<i64>) -> Option<i64> {
    let began = began?;
    if now < 0 || began < 0 || now < began {
        return None;
    }
    now.checked_sub(began)
}

/// A video decoder's frame counts, kept across decoder replacements.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct NativeVideoCounterState {
    /// The current decoder's own counts at the last sample.
    pub rendered: i32,
    pub dropped: i32,
    /// App-monotonic totals across decoders.
    pub total_rendered: i64,
    pub total_dropped: i64,
    /// How many decoders have been seen.
    pub generation: i64,
    pub last_render_progress_ms: Option<i64>,
}

/// The totals a sample shows; none when it had no usable counts.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NativeVideoDiagnosticCounters {
    pub rendered_frames: Option<i64>,
    pub dropped_frames: Option<i64>,
    pub decoder_generation: Option<i64>,
    pub render_progress_age_ms: Option<i64>,
}

/// The counter state after a sample, and its totals.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NativeVideoCounterStep {
    pub state: NativeVideoCounterState,
    pub counters: NativeVideoDiagnosticCounters,
}

/// Reads one sample of a decoder's counters. `same_decoder` says whether the
/// host's decoder is the one it last sampled (the host compares identities).
/// A different decoder, or counts that went back, start a new generation; the
/// totals keep growing, saturating at the largest value. A sample with no
/// decoder or unusable counts changes nothing.
#[export]
pub fn native_video_counters_observe(
    state: NativeVideoCounterState,
    same_decoder: Option<bool>,
    rendered: Option<i32>,
    dropped: Option<i32>,
    now: i64,
) -> NativeVideoCounterStep {
    let (Some(same), Some(rendered), Some(dropped)) = (same_decoder, rendered, dropped) else {
        return NativeVideoCounterStep {
            state,
            counters: NativeVideoDiagnosticCounters {
                rendered_frames: None,
                dropped_frames: None,
                decoder_generation: None,
                render_progress_age_ms: None,
            },
        };
    };
    if rendered < 0 || dropped < 0 || now < 0 {
        return native_video_counters_observe(state, None, None, None, now);
    }
    let mut next = state;
    if !same || rendered < next.rendered || dropped < next.dropped {
        next.generation = saturated(next.generation, 1);
        next.rendered = 0;
        next.dropped = 0;
        next.last_render_progress_ms = None;
    }
    let rendered_delta = i64::from(rendered) - i64::from(next.rendered);
    next.total_rendered = saturated(next.total_rendered, rendered_delta);
    next.total_dropped = saturated(
        next.total_dropped,
        i64::from(dropped) - i64::from(next.dropped),
    );
    if rendered_delta > 0 {
        next.last_render_progress_ms = Some(now);
    }
    next.rendered = rendered;
    next.dropped = dropped;
    let counters = NativeVideoDiagnosticCounters {
        rendered_frames: Some(next.total_rendered),
        dropped_frames: Some(next.total_dropped),
        decoder_generation: Some(next.generation),
        render_progress_age_ms: native_diagnostic_age(now, next.last_render_progress_ms),
    };
    NativeVideoCounterStep {
        state: next,
        counters,
    }
}

/// Kotlin's `if (MAX - first < second) MAX else first + second`, for the
/// non-negative steps the counters take.
fn saturated(first: i64, second: i64) -> i64 {
    if i64::MAX - first < second {
        i64::MAX
    } else {
        first + second
    }
}

/// Fresh video counters, before any decoder was seen.
#[export]
pub fn native_video_counter_state() -> NativeVideoCounterState {
    NativeVideoCounterState::default()
}
