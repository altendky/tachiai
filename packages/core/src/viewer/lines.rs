//! The viewer's diagnostic lines (#1380): which `TachiaiPrototype` line an
//! event writes and with which closed values. Hosts pass what happened as a
//! [`ViewerDiagnostic`] and write the returned line to their own sink; the
//! core picks the event, the keys, the constant values and the conditional
//! fields, as Android's viewer wrote them.

use serde::Serialize;

use crate::{
    DiagnosticField, DiagnosticKey, DiagnosticTag, DiagnosticValue, FeedPlaybackKind, FeedProvider,
    FeedSide, PlaybackHealthRecord, RouteDiagnostic, RouteSwitchEnd, RouteSwitchReason,
    SkipHoldRefusal, ViewerStatus, diagnostic_event_line, diagnostic_line, export,
};

/// Which pair transport action a `transport=` line reports.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTransportMove {
    Skip,
    Live,
    StartOverReplay,
}

/// What went wrong with the saved replay positions.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerReplayPositionsProblem {
    /// They could not be read.
    Unavailable,
    /// A position could not be saved.
    SaveFailed,
    /// A position could not be forgotten.
    ForgetFailed,
}

/// One feed's movement in an alignment plan.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerSideMovement {
    pub side: FeedSide,
    pub movement_ms: i64,
}

/// A viewer event and the facts its line reports. Names of host enums
/// (feed events, seek outcomes, pair offset origins, timeline consistency)
/// are passed as their names and written only when closed. A player state is
/// Media3's number (`1` idle to `4` ended).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViewerDiagnostic {
    /// A feed session's event.
    FeedEvent {
        slot: FeedSide,
        source: String,
        event: String,
    },
    /// The Status panel's playback line changed; only its variant is written.
    TimingStatus { status: Option<ViewerStatus> },
    /// A pending seek's target and how far the player's clock is from it.
    TimingTarget {
        side: FeedSide,
        target_clock_ms: i64,
        actual_clock_ms: Option<i64>,
        live_clock: bool,
        state: Option<i32>,
    },
    /// A building delay is still waiting.
    DelayBuildWait { side: FeedSide, remaining_ms: i64 },
    /// A feed's periodic sample.
    FeedSample {
        slot: FeedSide,
        state: i32,
        playing: bool,
        position_ms: Option<i64>,
        duration_ms: Option<i64>,
    },
    /// A skip, Live or Start over and its plan.
    Transport {
        action: ViewerTransportMove,
        delta_ms: Option<i64>,
        movement_ms: i64,
        keeps_offset: Option<bool>,
        outcome: String,
        blocked_by: Option<FeedSide>,
        refusal: Option<SkipHoldRefusal>,
    },
    /// The saved replay positions failed.
    ReplayPositions {
        problem: ViewerReplayPositionsProblem,
    },
    /// Back to live for one feed or both.
    BackToLive {
        side: Option<FeedSide>,
        outcome: String,
    },
    /// A marked alignment and each feed's movement.
    MarkAlignment {
        delta_ms: i64,
        movements: Vec<ViewerSideMovement>,
        outcome: String,
    },
    /// A relative timing adjustment.
    RelativeTiming {
        delta_ms: i64,
        side: Option<FeedSide>,
        movement_ms: Option<i64>,
        outcome: String,
    },
    /// A delay started building.
    DelayBuild {
        side: FeedSide,
        total_ms: i64,
        remaining_ms: i64,
    },
    /// A building delay ended.
    DelayBuildEnd {
        side: FeedSide,
        completed: bool,
        canceled: bool,
        restored: bool,
    },
    /// A building delay was adjusted.
    DelayBuildAdjust {
        delta_ms: i64,
        outcome: String,
        total_ms: Option<i64>,
        remaining_ms: Option<i64>,
    },
    /// The saved pair offset was not restored because a replay resumed.
    OffsetRestoreSkipped,
    /// The pair offset is being recovered.
    OffsetRecovery { delta_ms: i64 },
    /// A retry restores the pair offset from the marked timeline, the
    /// previous playback's estimate or the saved seconds.
    RetryOffset {
        timeline: String,
        timeline_restore: bool,
        estimated: bool,
        delta_ms: i64,
    },
    /// A pair offset was applied.
    PairOffset {
        origin: String,
        delta_ms: i64,
        outcome: String,
    },
    /// A pair offset waits until both feeds play.
    PairOffsetDeferred { origin: String, delta_ms: i64 },
    /// The timing evidence could not be read.
    TimingEvidenceUnavailable,
    /// The playback health journal could not be written.
    PlaybackHealthJournalUnavailable,
    /// The playback health could not be observed.
    PlaybackHealthUnavailable,
    /// A feed's health sample as the app sees the feed (#1320).
    PlaybackHealth { record: PlaybackHealthRecord },
    /// The same sample's player and its feed's last transport failure.
    PlaybackHealthPlayer { record: PlaybackHealthRecord },
    /// A feed's timing snapshot at a named phase.
    TimingSnapshot {
        phase: String,
        slot: FeedSide,
        state: i32,
        playing: bool,
        play_when_ready: bool,
        position_ms: Option<i64>,
        duration_ms: Option<i64>,
        buffered_ms: Option<i64>,
        seekable: bool,
        playing_ad: bool,
    },
    /// A replay resumes from its saved or retried position.
    ReplayResumeSeeking { slot: FeedSide, saved: bool },
    /// Playback resumed from the oldest feed.
    OldestResume {
        stale: Vec<FeedSide>,
        kept_offset: bool,
    },
    /// A route switch ended.
    RouteSwitch {
        diagnostic: RouteDiagnostic,
        slots: Vec<FeedSide>,
    },
    /// The debug route faults were cleared.
    RouteFaultCleared,
    /// A debug route fault for a feed: its route's ordinal, or none.
    RouteFault { slot: FeedSide, route: Option<i64> },
    /// Releasing the viewer's feeds failed to clean up.
    CleanupFailed,
}

/// The `source` a configured feed's events name (Android's
/// `ConfiguredPlaybackFeed.diagnosticName`, #1500): ABEMA's slot, channel or
/// episode, or Twitch's broadcaster or video.
#[export]
pub fn configured_feed_source_name(
    provider: FeedProvider,
    kind: FeedPlaybackKind,
    resource_kind: String,
) -> String {
    match (provider, kind) {
        (FeedProvider::Abema, _) if resource_kind == "slot" => "ABEMA_CONFIGURED_SLOT",
        (FeedProvider::Abema, FeedPlaybackKind::Live) => "ABEMA_CONFIGURED_CHANNEL",
        (FeedProvider::Abema, FeedPlaybackKind::Replay) => "ABEMA_CONFIGURED_EPISODE",
        (FeedProvider::Twitch, FeedPlaybackKind::Live) => "TWITCH_CONFIGURED_BROADCASTER",
        (FeedProvider::Twitch, FeedPlaybackKind::Replay) => "TWITCH_CONFIGURED_VIDEO",
    }
    .to_owned()
}

/// The viewer's line for an event: `TachiaiPrototype key=value …`, or led by
/// an event name for timing targets and route faults.
#[export]
pub fn viewer_diagnostic_line(diagnostic: ViewerDiagnostic) -> String {
    let mut line = Fields::default();
    let event = match diagnostic {
        ViewerDiagnostic::FeedEvent {
            slot,
            source,
            event,
        } => {
            line.side(DiagnosticKey::Slot, Some(slot))
                .name(DiagnosticKey::Source, Some(source))
                .name(DiagnosticKey::Event, Some(event));
            None
        }
        ViewerDiagnostic::TimingStatus { status } => {
            line.name(
                DiagnosticKey::TimingStatus,
                status.as_ref().and_then(variant),
            );
            None
        }
        ViewerDiagnostic::TimingTarget {
            side,
            target_clock_ms,
            actual_clock_ms,
            live_clock,
            state,
        } => {
            line.side(DiagnosticKey::Side, Some(side))
                .number(
                    DiagnosticKey::ErrorMs,
                    actual_clock_ms.and_then(|actual| actual.checked_sub(target_clock_ms)),
                )
                .flag(DiagnosticKey::LiveClock, Some(live_clock))
                .state(state);
            Some("TIMING_TARGET")
        }
        ViewerDiagnostic::DelayBuildWait { side, remaining_ms } => {
            line.constant(DiagnosticKey::Timing, "DELAY_BUILD_WAIT")
                .side(DiagnosticKey::Side, Some(side))
                .number(DiagnosticKey::RemainingMs, Some(remaining_ms));
            None
        }
        ViewerDiagnostic::FeedSample {
            slot,
            state,
            playing,
            position_ms,
            duration_ms,
        } => {
            line.side(DiagnosticKey::Slot, Some(slot))
                .state(Some(state))
                .flag(DiagnosticKey::Playing, Some(playing))
                .number(DiagnosticKey::PositionMs, position_ms)
                .number(DiagnosticKey::DurationMs, duration_ms);
            None
        }
        ViewerDiagnostic::Transport {
            action,
            delta_ms,
            movement_ms,
            keeps_offset,
            outcome,
            blocked_by,
            refusal,
        } => {
            line.name(DiagnosticKey::Transport, variant(&action))
                .number(DiagnosticKey::DeltaMs, delta_ms)
                .number(DiagnosticKey::MovementMs, Some(movement_ms))
                .flag(DiagnosticKey::KeepsOffset, keeps_offset)
                .name(DiagnosticKey::Outcome, Some(outcome))
                .side(DiagnosticKey::BlockedBy, blocked_by)
                .name(DiagnosticKey::Refusal, refusal.as_ref().and_then(variant))
                .side(DiagnosticKey::RefusalSide, refusal.and_then(refusal_side));
            None
        }
        ViewerDiagnostic::ReplayPositions { problem } => {
            line.name(DiagnosticKey::ReplayPositions, variant(&problem));
            None
        }
        ViewerDiagnostic::BackToLive { side, outcome } => {
            line.constant(DiagnosticKey::Timing, "BACK_TO_LIVE")
                .side(DiagnosticKey::Side, side)
                .name(DiagnosticKey::Outcome, Some(outcome));
            None
        }
        ViewerDiagnostic::MarkAlignment {
            delta_ms,
            movements,
            outcome,
        } => {
            let movement = |side| {
                movements
                    .iter()
                    .find(|movement| movement.side == side)
                    .map(|movement| movement.movement_ms)
            };
            line.constant(DiagnosticKey::Timing, "MARK_ALIGNMENT")
                .number(DiagnosticKey::DeltaMs, Some(delta_ms))
                .number(DiagnosticKey::MovementAMs, movement(FeedSide::A))
                .number(DiagnosticKey::MovementBMs, movement(FeedSide::B))
                .name(DiagnosticKey::Outcome, Some(outcome));
            None
        }
        ViewerDiagnostic::RelativeTiming {
            delta_ms,
            side,
            movement_ms,
            outcome,
        } => {
            line.constant(DiagnosticKey::Timing, "RELATIVE")
                .number(DiagnosticKey::DeltaMs, Some(delta_ms))
                .side(DiagnosticKey::Side, side)
                .number(DiagnosticKey::MovementMs, movement_ms)
                .name(DiagnosticKey::Outcome, Some(outcome));
            None
        }
        ViewerDiagnostic::DelayBuild {
            side,
            total_ms,
            remaining_ms,
        } => {
            line.constant(DiagnosticKey::Timing, "DELAY_BUILD")
                .side(DiagnosticKey::Side, Some(side))
                .number(DiagnosticKey::TotalMs, Some(total_ms))
                .number(DiagnosticKey::RemainingMs, Some(remaining_ms));
            None
        }
        ViewerDiagnostic::DelayBuildEnd {
            side,
            completed,
            canceled,
            restored,
        } => {
            line.constant(DiagnosticKey::Timing, "DELAY_BUILD_END")
                .side(DiagnosticKey::Side, Some(side))
                .flag(DiagnosticKey::Completed, Some(completed))
                .flag(DiagnosticKey::Canceled, Some(canceled))
                .flag(DiagnosticKey::Restored, Some(restored));
            None
        }
        ViewerDiagnostic::DelayBuildAdjust {
            delta_ms,
            outcome,
            total_ms,
            remaining_ms,
        } => {
            line.constant(DiagnosticKey::Timing, "DELAY_BUILD_ADJUST")
                .number(DiagnosticKey::DeltaMs, Some(delta_ms))
                .name(DiagnosticKey::Outcome, Some(outcome))
                .number(DiagnosticKey::TotalMs, total_ms)
                .number(DiagnosticKey::RemainingMs, remaining_ms);
            None
        }
        ViewerDiagnostic::OffsetRestoreSkipped => {
            line.constant(DiagnosticKey::Timing, "OFFSET_RESTORE_SKIPPED")
                .constant(DiagnosticKey::Reason, "REPLAY_RESUMED");
            None
        }
        ViewerDiagnostic::OffsetRecovery { delta_ms } => {
            line.constant(DiagnosticKey::Timing, "OFFSET_RECOVERY")
                .number(DiagnosticKey::DeltaMs, Some(delta_ms));
            None
        }
        ViewerDiagnostic::RetryOffset {
            timeline,
            timeline_restore,
            estimated,
            delta_ms,
        } => {
            let source = if timeline_restore {
                "MARKED"
            } else if estimated {
                "PREVIOUS_PLAYBACK"
            } else {
                "SAVED_SECONDS"
            };
            line.constant(DiagnosticKey::Timing, "RETRY_OFFSET")
                .name(DiagnosticKey::Timeline, Some(timeline))
                .constant(DiagnosticKey::Source, source)
                .number(DiagnosticKey::DeltaMs, Some(delta_ms));
            None
        }
        ViewerDiagnostic::PairOffset {
            origin,
            delta_ms,
            outcome,
        } => {
            line.constant(DiagnosticKey::Timing, "PAIR_OFFSET")
                .name(DiagnosticKey::Origin, Some(origin))
                .number(DiagnosticKey::DeltaMs, Some(delta_ms))
                .name(DiagnosticKey::Outcome, Some(outcome));
            None
        }
        ViewerDiagnostic::PairOffsetDeferred { origin, delta_ms } => {
            line.constant(DiagnosticKey::Timing, "PAIR_OFFSET")
                .name(DiagnosticKey::Origin, Some(origin))
                .number(DiagnosticKey::DeltaMs, Some(delta_ms))
                .constant(DiagnosticKey::Outcome, "DEFERRED_UNTIL_PLAYING");
            None
        }
        ViewerDiagnostic::TimingEvidenceUnavailable => {
            line.constant(DiagnosticKey::TimingEvidence, "UNAVAILABLE");
            None
        }
        ViewerDiagnostic::PlaybackHealthJournalUnavailable => {
            line.constant(DiagnosticKey::PlaybackHealthJournal, "UNAVAILABLE");
            None
        }
        ViewerDiagnostic::PlaybackHealthUnavailable => {
            line.constant(DiagnosticKey::PlaybackHealth, "UNAVAILABLE");
            None
        }
        ViewerDiagnostic::TimingSnapshot {
            phase,
            slot,
            state,
            playing,
            play_when_ready,
            position_ms,
            duration_ms,
            buffered_ms,
            seekable,
            playing_ad,
        } => {
            line.name(DiagnosticKey::TimingSnapshot, Some(phase))
                .side(DiagnosticKey::Slot, Some(slot))
                .state(Some(state))
                .flag(DiagnosticKey::Playing, Some(playing))
                .flag(DiagnosticKey::PlayWhenReady, Some(play_when_ready))
                .number(DiagnosticKey::PositionMs, position_ms)
                .number(DiagnosticKey::DurationMs, duration_ms)
                .number(DiagnosticKey::BufferedMs, buffered_ms)
                .flag(DiagnosticKey::Seekable, Some(seekable))
                .flag(DiagnosticKey::PlayingAd, Some(playing_ad));
            None
        }
        ViewerDiagnostic::ReplayResumeSeeking { slot, saved } => {
            line.side(DiagnosticKey::Slot, Some(slot))
                .constant(DiagnosticKey::ReplayResume, "SEEKING")
                .flag(DiagnosticKey::Saved, Some(saved));
            None
        }
        ViewerDiagnostic::OldestResume { stale, kept_offset } => {
            line.constant(DiagnosticKey::Timing, "OLDEST_RESUME")
                .name(DiagnosticKey::Sides, side_names(stale))
                .flag(DiagnosticKey::KeptOffset, Some(kept_offset));
            None
        }
        ViewerDiagnostic::RouteSwitch { diagnostic, slots } => {
            line.0.extend(viewer_route_switch_fields(diagnostic, slots));
            None
        }
        ViewerDiagnostic::RouteFaultCleared => Some("ROUTE_FAULT_CLEARED"),
        ViewerDiagnostic::RouteFault { slot, route } => {
            line.side(DiagnosticKey::Slot, Some(slot))
                .number(DiagnosticKey::Route, route)
                .constant(
                    DiagnosticKey::Result,
                    if route.is_some() {
                        "APPLIED"
                    } else {
                        "NO_ROUTE"
                    },
                );
            Some("ROUTE_FAULT")
        }
        ViewerDiagnostic::PlaybackHealth { record } => {
            line.name(DiagnosticKey::Slot, variant(&record.slot))
                .name(DiagnosticKey::Health, variant(&record.health))
                .name(DiagnosticKey::Intent, variant(&record.intent))
                .number(DiagnosticKey::IntentRevision, Some(record.intent_revision))
                .flag(DiagnosticKey::Desired, Some(record.app_desired_playing))
                .flag(DiagnosticKey::Prepared, Some(record.prepared))
                .flag(DiagnosticKey::Retrying, Some(record.retrying))
                .flag(DiagnosticKey::TimingBusy, Some(record.timing_busy));
            Some("PLAYBACK_HEALTH")
        }
        ViewerDiagnostic::PlaybackHealthPlayer { record } => {
            let player = record.player.as_ref();
            let evidence = record
                .transport
                .as_ref()
                .map(|transport| &transport.evidence);
            line.name(DiagnosticKey::Slot, variant(&record.slot))
                .flag(
                    DiagnosticKey::Pwr,
                    player.map(|player| player.play_when_ready),
                )
                .flag(DiagnosticKey::Playing, player.map(|player| player.playing))
                .state(player.map(|player| player.state))
                .number(
                    DiagnosticKey::Suppression,
                    player.map(|player| i64::from(player.suppression_reason)),
                )
                .number(
                    DiagnosticKey::ErrorCode,
                    player.and_then(|player| player.error_code).map(i64::from),
                )
                .number(
                    DiagnosticKey::ClockAgeMs,
                    player.and_then(|player| player.clock_progress_age_ms),
                )
                .number(
                    DiagnosticKey::RenderAgeMs,
                    player.and_then(|player| player.render_progress_age_ms),
                )
                .number(
                    DiagnosticKey::Rendered,
                    player.and_then(|player| player.rendered_frames),
                )
                .name(
                    DiagnosticKey::Transport,
                    evidence.and_then(|evidence| variant(&evidence.failure)),
                )
                .name(
                    DiagnosticKey::Operation,
                    evidence.and_then(|evidence| variant(&evidence.operation)),
                )
                .name(
                    DiagnosticKey::Exception,
                    evidence.and_then(|evidence| variant(&evidence.exception_kind)),
                );
            Some("PLAYBACK_HEALTH_PLAYER")
        }
        ViewerDiagnostic::CleanupFailed => {
            line.constant(DiagnosticKey::Cleanup, "FAILED");
            None
        }
    };
    match event {
        Some(event) => diagnostic_event_line(DiagnosticTag::Viewer, event.to_owned(), line.0),
        None => diagnostic_line(DiagnosticTag::Viewer, line.0),
    }
}

/// A route switch's fields in the viewer's `routeSwitch` line, as every
/// platform writes it under the viewer's tag (#1380): its end, the 1-based
/// ordinals, the feeds' slots and the reason, never route names. An unknown
/// origin route is left out; the new route only after a switch, the startup
/// failure only when the switch stopped.
#[export]
pub fn viewer_route_switch_fields(
    diagnostic: RouteDiagnostic,
    slots: Vec<FeedSide>,
) -> Vec<DiagnosticField> {
    let reason = match diagnostic.reason {
        RouteSwitchReason::Feed { reason } => variant(&reason),
        other => variant(&other),
    };
    let mut line = Fields::default();
    line.name(DiagnosticKey::RouteSwitch, variant(&diagnostic.end))
        .number(DiagnosticKey::From, diagnostic.from_ordinal.map(i64::from))
        .number(
            DiagnosticKey::To,
            diagnostic
                .to_ordinal
                .filter(|_| diagnostic.end == RouteSwitchEnd::Switched)
                .map(i64::from),
        )
        .name(DiagnosticKey::Slots, side_names(slots))
        .name(DiagnosticKey::Reason, reason)
        .name(
            DiagnosticKey::Startup,
            diagnostic
                .startup
                .filter(|_| diagnostic.end == RouteSwitchEnd::Stopped)
                .as_ref()
                .and_then(variant),
        );
    line.0
}

/// A line's fields in order; an absent value is left out.
#[derive(Default)]
struct Fields(Vec<DiagnosticField>);

impl Fields {
    fn push(&mut self, key: DiagnosticKey, value: Option<DiagnosticValue>) -> &mut Self {
        if let Some(value) = value {
            self.0.push(DiagnosticField { key, value });
        }
        self
    }

    fn name(&mut self, key: DiagnosticKey, value: Option<String>) -> &mut Self {
        self.push(key, value.map(|value| DiagnosticValue::Name { value }))
    }

    fn constant(&mut self, key: DiagnosticKey, value: &str) -> &mut Self {
        self.name(key, Some(value.to_owned()))
    }

    fn number(&mut self, key: DiagnosticKey, value: Option<i64>) -> &mut Self {
        self.push(key, value.map(|value| DiagnosticValue::Number { value }))
    }

    fn flag(&mut self, key: DiagnosticKey, value: Option<bool>) -> &mut Self {
        self.push(key, value.map(|value| DiagnosticValue::Flag { value }))
    }

    fn side(&mut self, key: DiagnosticKey, side: Option<FeedSide>) -> &mut Self {
        self.name(key, side.as_ref().and_then(variant))
    }

    /// Media3's player state as a name rather than its number.
    fn state(&mut self, state: Option<i32>) -> &mut Self {
        let name = state.map(|state| match state {
            1 => "IDLE",
            2 => "BUFFERING",
            3 => "READY",
            4 => "ENDED",
            _ => "UNKNOWN",
        });
        self.name(DiagnosticKey::State, name.map(str::to_owned))
    }
}

/// An enum's variant name as serialized (`camelCase`), without the values
/// it carries; the diagnostic line writes it in capitals.
fn variant<T: Serialize>(value: &T) -> Option<String> {
    match serde_json::to_value(value).ok()? {
        serde_json::Value::String(name) => Some(name),
        serde_json::Value::Object(fields) => fields.get("kind")?.as_str().map(str::to_owned),
        _ => None,
    }
}

/// Feeds as one closed name in order, `A_B` for both; `None` for none.
fn side_names(mut sides: Vec<FeedSide>) -> Option<String> {
    sides.sort();
    sides.dedup();
    let names: Vec<String> = sides
        .iter()
        .filter_map(variant)
        .map(|name| name.to_uppercase())
        .collect();
    (!names.is_empty()).then(|| names.join("_"))
}

/// The feed a held skip's refusal names.
fn refusal_side(refusal: SkipHoldRefusal) -> Option<FeedSide> {
    match refusal {
        SkipHoldRefusal::NotReady { side }
        | SkipHoldRefusal::Changed { side }
        | SkipHoldRefusal::Advertisement { side }
        | SkipHoldRefusal::CannotSkip { side }
        | SkipHoldRefusal::OutsideWindow { side }
        | SkipHoldRefusal::Live { side }
        | SkipHoldRefusal::AtLimit { side } => side,
    }
}
