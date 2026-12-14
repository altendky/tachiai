//! Automatic feed recovery: the retry burst after eligible failures during
//! actual playback.
//!
//! Scheduling only. The host must still prove exact slot, lifecycle,
//! cleanup, route and account admission and playback-intent ownership at
//! dispatch. Observations never trigger recovery without an explicit failure.
//! Members (the player sessions a feed plays through) are compared by
//! host-unique ids; requests carry host-unique ids too.

use crate::timing::TimingSample;
use crate::{TransportExceptionKind, TransportRecord, export};

use super::failure::{
    FeedFailure, FeedFailureReason, PlayerFailureCategory, authorization_denied, transient_http,
};

const BACKOFF_MS: [i64; 3] = [1_000, 3_000, 10_000];
/// Automatic attempts in one burst, as the viewer names them ("attempt 1 of 3").
pub(crate) const AUTOMATIC_RECOVERY_ATTEMPTS: i32 = BACKOFF_MS.len() as i32;
const RECENT_MS: i64 = 5_000;
const HEALTHY_MS: i64 = 60_000;
const PROGRESS_GAP_MS: i64 = 2_000;
const ROLLING_MS: i64 = 600_000;
const ROLLING_ATTEMPTS: usize = 6;
/// #722: a live source error this soon after a period boundary.
const PERIOD_BOUNDARY_MS: i64 = 60_000;

/// The automatic recovery decision for a failure.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedAutoRecoveryDecision {
    Skipped,
    Scheduled,
    Exhausted,
}

/// A scheduled automatic attempt. `attempt` counts from 1 within the burst;
/// a route switch's first attempt is 0 and spends no budget.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedAutoRecoveryRequest {
    pub id: i64,
    pub attempt: i32,
    pub restore_offset: bool,
    pub due_ms: i64,
}

/// A player's activity. `Idle` includes any state the host doesn't know.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlayerActivity {
    Idle,
    Buffering,
    Ready,
    Ended,
}

/// One normalized sample of a feed's player, taken by the host.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedPlaybackSample {
    /// When the sample was observed, on the elapsed clock.
    pub observed_at_ms: i64,
    /// 0 for a sample taken now.
    pub sample_age_ms: i64,
    pub released: bool,
    pub activity: PlayerActivity,
    pub playing: bool,
    pub play_when_ready: bool,
    /// Playback is suppressed (for example by audio focus).
    pub suppressed: bool,
    /// The player holds an error.
    pub error: bool,
    /// The feed's content clock.
    pub clock_ms: Option<i64>,
    /// Whether the clock is a live clock, when known.
    pub live_clock: Option<bool>,
    pub rendered_frames: Option<i64>,
    pub decoder_generation: Option<i64>,
}

/// A feed's player as automatic recovery samples it now, from what the viewer
/// reads of it. `ended` and `failed` are the player's own; a live feed's clock
/// is its content's, a replay's its position. Drawn frames are not counted.
#[export]
pub fn feed_playback_sample(
    sample: Option<TimingSample>,
    ended: bool,
    failed: bool,
    now_ms: i64,
) -> FeedPlaybackSample {
    FeedPlaybackSample {
        observed_at_ms: now_ms,
        sample_age_ms: 0,
        released: false,
        activity: match sample {
            _ if ended => PlayerActivity::Ended,
            None => PlayerActivity::Idle,
            Some(sample) if sample.ready => PlayerActivity::Ready,
            Some(_) => PlayerActivity::Buffering,
        },
        playing: sample.is_some_and(|sample| sample.playing),
        play_when_ready: sample.is_some_and(|sample| sample.play_requested),
        suppressed: false,
        error: failed,
        clock_ms: sample.and_then(|sample| {
            if sample.live || sample.dynamic {
                sample.content_time_ms()
            } else {
                sample.position_ms.filter(|position| *position >= 0)
            }
        }),
        live_clock: sample.map(|sample| sample.live || sample.dynamic),
        rendered_frames: None,
        decoder_generation: None,
    }
}

/// Where a media request failed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MediaFailureStage {
    RequestOpen,
    RequestRead,
    Other,
}

/// A transport failure's class.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportFailure {
    Dns,
    Connect,
    Timeout,
    Tls,
    Cancelled,
    Unknown,
}

/// A transport failure's underlying exception kind, as far as recovery uses
/// it ([`media_transport_evidence`]).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportCause {
    Io,
    /// Tachiai's own loopback route refused the connection.
    RouteRefused,
    Tls,
    Interrupted,
    /// The connection broke or ended early.
    ConnectionLost,
    Other,
}

/// The latest media transport failure of a feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct MediaTransportEvidence {
    pub stage: MediaFailureStage,
    pub age_ms: i64,
    pub failure: TransportFailure,
    pub cause: TransportCause,
    pub local_cancellation: bool,
}

/// A failed request's record as the feed's recovery takes it, `age_ms` after
/// it failed (Android's `FeedAutoRecoveryState`).
#[export]
pub fn media_transport_evidence(
    record: TransportRecord,
    stage: MediaFailureStage,
    age_ms: i64,
) -> MediaTransportEvidence {
    use TransportExceptionKind as K;
    MediaTransportEvidence {
        stage,
        age_ms,
        failure: record.failure,
        cause: match record.exception_kind {
            K::Io => TransportCause::Io,
            K::RouteRefused => TransportCause::RouteRefused,
            K::TlsHandshake | K::TlsPeer | K::TlsOther => TransportCause::Tls,
            K::InterruptedIo => TransportCause::Interrupted,
            // Protocol: how a body shorter than declared is reported.
            K::Socket | K::Eof | K::Protocol => TransportCause::ConnectionLost,
            _ => TransportCause::Other,
        },
        local_cancellation: record.local_cancellation,
    }
}

/// The latest media HTTP failure of a feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct MediaHttpEvidence {
    pub stage: MediaFailureStage,
    pub age_ms: i64,
    pub status: i32,
}

/// The player's own failure record.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PlayerFailureEvidence {
    pub category: PlayerFailureCategory,
    /// The failure came from the media source.
    pub source_error: bool,
    /// A refreshed live manifest was refused as out of sync with, or older
    /// than, the previous one more times in a row than the player reloads it.
    pub manifest_stale: bool,
}

/// What the host knows about a failure beyond its reason.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedFailureEvidence {
    pub transport: Option<MediaTransportEvidence>,
    pub http: Option<MediaHttpEvidence>,
    pub player: Option<PlayerFailureEvidence>,
    /// How long ago the live stream crossed a period boundary (an ad break).
    pub period_boundary_age_ms: Option<i64>,
}

/// A feed's automatic recovery. Start from `None`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FeedAutoRecoveryState {
    pub pending: Option<FeedAutoRecoveryRequest>,
    pub attempt_count: i32,
    pub exhausted: bool,
    pub automatic_attempt_active: bool,
    pub issued: Option<FeedAutoRecoveryRequest>,
    pub incident_restore_offset: Option<bool>,
    pub authorization_refresh_used: bool,
    /// When attempts were taken within the rolling interval, oldest first.
    pub history: Vec<i64>,
    pub last_now_ms: Option<i64>,
    pub played_member: Option<i64>,
    pub played_at_ms: Option<i64>,
    pub sample_member: Option<i64>,
    pub previous: Option<FeedPlaybackSample>,
    pub healthy_since_ms: Option<i64>,
    pub clock_advanced_at_ms: Option<i64>,
    pub frames_advanced_at_ms: Option<i64>,
}

/// One input to a feed's automatic recovery. Times are elapsed milliseconds.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedAutoRecoveryEvent {
    /// A player sample. `blocked`: a pair operation holds playback.
    Observe {
        member: Option<i64>,
        sample: Option<FeedPlaybackSample>,
        now_ms: i64,
        blocked: bool,
        playing_ad: bool,
    },
    /// A feed failure. `allow_recovery`: the viewer is neither paused nor
    /// held. `request` identifies the attempt this may schedule.
    /// `authorization_refresh_supported`: the provider has a verified,
    /// non-interactive renewal path. `transient_account_readiness`: the
    /// provider's account readiness failed temporarily or hit its deadline.
    Failed {
        member: Option<i64>,
        failure: FeedFailure,
        evidence: FeedFailureEvidence,
        live: bool,
        allow_recovery: bool,
        restore_offset: bool,
        now_ms: i64,
        authorization_refresh_supported: bool,
        transient_account_readiness: bool,
        request: i64,
    },
    /// Take the pending attempt once due.
    TakeDue {
        now_ms: i64,
    },
    /// Whether `request` is the automatic attempt in progress.
    Current {
        request: i64,
    },
    /// #271: whether a minute of sustained progress was observed, the same
    /// evidence that resets the burst. A route switch's recovery pass ends
    /// only then.
    Sustained {
        now_ms: i64,
    },
    /// #271: after a route switch, the feed's first attempt on the new route
    /// is an automatic attempt that spends no burst or rolling budget. If it
    /// fails, the new route gets a fresh burst, still within the rolling
    /// limit.
    RouteSwitched {
        restore_offset: bool,
        now_ms: i64,
        request: i64,
    },
    Cancel,
}

/// The result of one [`FeedAutoRecoveryEvent`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedAutoRecoveryOutcome {
    Done,
    Decision {
        decision: FeedAutoRecoveryDecision,
    },
    Request {
        request: Option<FeedAutoRecoveryRequest>,
    },
    Answer {
        value: bool,
    },
}

/// An automatic recovery state after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedAutoRecoveryApplied {
    pub state: FeedAutoRecoveryState,
    pub outcomes: Vec<FeedAutoRecoveryOutcome>,
}

fn within(age_ms: i64, limit_ms: i64) -> bool {
    (0..=limit_ms).contains(&age_ms)
}

fn request_stage(stage: MediaFailureStage) -> bool {
    matches!(
        stage,
        MediaFailureStage::RequestOpen | MediaFailureStage::RequestRead
    )
}

fn recent_transport(evidence: &FeedFailureEvidence) -> Option<MediaTransportEvidence> {
    evidence
        .transport
        .filter(|transport| within(transport.age_ms, RECENT_MS))
}

/// TLS, cancellation and interrupted I/O never start an automatic retry.
fn refusing_transport(transport: &MediaTransportEvidence) -> bool {
    transport.local_cancellation
        || matches!(
            transport.failure,
            TransportFailure::Tls | TransportFailure::Cancelled
        )
        || matches!(
            transport.cause,
            TransportCause::Tls | TransportCause::Interrupted
        )
}

/// A connection that breaks is a network failure only on a live feed and once
/// the answer had started (#1665).
fn network_failure(evidence: &FeedFailureEvidence, live: bool) -> bool {
    recent_transport(evidence).is_some_and(|transport| {
        request_stage(transport.stage)
            && (matches!(
                transport.failure,
                TransportFailure::Dns | TransportFailure::Connect | TransportFailure::Timeout
            ) || transport.failure == TransportFailure::Unknown
                && match transport.cause {
                    TransportCause::Io | TransportCause::RouteRefused => true,
                    TransportCause::ConnectionLost => {
                        live && transport.stage == MediaFailureStage::RequestRead
                    }
                    _ => false,
                })
    })
}

fn retryable_http_failure(evidence: &FeedFailureEvidence, live: bool) -> bool {
    evidence.http.is_some_and(|http| {
        within(http.age_ms, RECENT_MS)
            && request_stage(http.stage)
            && (transient_http(Some(http.status)) || live && http.status == 404)
    })
}

/// An HTTP refusal of the request's authority: 401 or 403.
fn protected_status(status: i32) -> bool {
    matches!(status, 401 | 403)
}

fn protected_http_failure(evidence: &FeedFailureEvidence) -> bool {
    evidence
        .http
        .is_some_and(|http| within(http.age_ms, RECENT_MS) && protected_status(http.status))
}

/// Whether a media failure after the player's first fatal error replaces
/// the transport and HTTP evidence that error recorded: only an HTTP 401 or
/// 403, or a TLS failure the host did not cancel itself, both of which
/// refuse automatic recovery (Android's `NativePlayerDiagnostics`, #1498).
/// Any other later failure keeps the fatal error's own evidence.
#[export]
pub fn media_failure_replaces_fatal_evidence(
    http_status: Option<i32>,
    transport: Option<TransportRecord>,
) -> bool {
    use TransportExceptionKind as Kind;
    http_status.is_some_and(protected_status)
        || transport.is_some_and(|transport| {
            !transport.local_cancellation
                && (transport.failure == TransportFailure::Tls
                    || matches!(
                        transport.exception_kind,
                        Kind::TlsHandshake | Kind::TlsPeer | Kind::TlsOther
                    ))
        })
}

/// #722: a live feed's unspecified I/O source error at a DASH period boundary
/// (an ad break), or after its manifest was refused as out of sync. Neither
/// names a network cause, so no transport or HTTP evidence of any age may
/// refuse recovery.
fn period_boundary_failure(failure: &FeedFailure, evidence: &FeedFailureEvidence) -> bool {
    let Some(player) = evidence.player else {
        return false;
    };
    if failure.player_category() != Some(PlayerFailureCategory::IoUnspecified)
        || player.category != PlayerFailureCategory::IoUnspecified
        || !player.source_error
    {
        return false;
    }
    if !player.manifest_stale
        && !evidence
            .period_boundary_age_ms
            .is_some_and(|age| within(age, PERIOD_BOUNDARY_MS))
    {
        return false;
    }
    if evidence
        .transport
        .is_some_and(|transport| refusing_transport(&transport))
    {
        return false;
    }
    evidence.http.is_none_or(|http| {
        !matches!(http.status, 401 | 403) && matches!(http.status, 404 | 408 | 429 | 500..=599)
    })
}

fn eligible(
    failure: &FeedFailure,
    evidence: &FeedFailureEvidence,
    live: bool,
    continuation: bool,
) -> bool {
    use FeedFailureReason as R;
    if authorization_denied(failure.http_status) || protected_http_failure(evidence) {
        return false;
    }
    if recent_transport(evidence).is_some_and(|transport| refusing_transport(&transport)) {
        return false;
    }
    let category = failure.player_category();
    match failure.reason {
        R::NetworkFailed => network_failure(evidence, live),
        R::HttpRejected => transient_http(failure.http_status),
        R::MediaNotFound | R::LiveWindowExpired | R::LivePositionFailed => live,
        R::PlayerFailed => {
            live && category == Some(PlayerFailureCategory::BehindLiveWindow)
                || category == Some(PlayerFailureCategory::IoUnspecified)
                    && (network_failure(evidence, live) || retryable_http_failure(evidence, live))
                || live && period_boundary_failure(failure, evidence)
        }
        R::PreparationTimeout => continuation,
        _ => false,
    }
}

impl FeedAutoRecoveryState {
    fn reset_observation(&mut self) {
        self.sample_member = None;
        self.previous = None;
        self.healthy_since_ms = None;
        self.clock_advanced_at_ms = None;
        self.frames_advanced_at_ms = None;
    }

    fn retire(&mut self) {
        self.pending = None;
        self.issued = None;
        self.automatic_attempt_active = false;
        self.incident_restore_offset = None;
        self.played_member = None;
        self.played_at_ms = None;
        self.reset_observation();
    }

    fn time(&mut self, now_ms: i64) -> bool {
        if now_ms < 0 || self.last_now_ms.is_some_and(|last| now_ms < last) {
            self.retire();
            return false;
        }
        self.last_now_ms = Some(now_ms);
        let expired = self
            .history
            .iter()
            .take_while(|at| now_ms.wrapping_sub(**at) >= ROLLING_MS)
            .count();
        self.history.drain(..expired);
        true
    }

    fn budget_spent(&self) -> bool {
        self.attempt_count as usize >= BACKOFF_MS.len() || self.history.len() >= ROLLING_ATTEMPTS
    }

    fn recently_played(&self, member: Option<i64>, now_ms: i64) -> bool {
        member.is_some()
            && self.played_member == member
            && self
                .played_at_ms
                .is_some_and(|at| within(now_ms.wrapping_sub(at), RECENT_MS))
    }

    fn observe(
        &mut self,
        member: Option<i64>,
        sample: Option<FeedPlaybackSample>,
        now_ms: i64,
        blocked: bool,
        playing_ad: bool,
    ) {
        if !self.time(now_ms) {
            return;
        }
        if self.sample_member != member {
            self.played_member = None;
            self.played_at_ms = None;
            self.reset_observation();
        }
        let fresh = sample.is_some_and(|sample| {
            sample.sample_age_ms == 0
                && (0..=now_ms).contains(&sample.observed_at_ms)
                && now_ms.wrapping_sub(sample.observed_at_ms) < PROGRESS_GAP_MS
                && !sample.released
        });
        let usable = member.is_some() && fresh && !blocked && !playing_ad;
        let playing = usable
            && sample.is_some_and(|sample| {
                sample.activity == PlayerActivity::Ready
                    && sample.playing
                    && sample.play_when_ready
                    && !sample.suppressed
                    && !sample.error
            });
        let Some(value) = sample.filter(|_| playing) else {
            // A failure may expose idle or error before the failure is
            // delivered. Fresh buffering can maintain already-established
            // playing intent, but cannot establish it or bridge an unobserved
            // interval. Keep terminal idle or error delivery's short receipt
            // window.
            let buffering = usable
                && sample.is_some_and(|sample| {
                    sample.activity == PlayerActivity::Buffering
                        && sample.play_when_ready
                        && !sample.suppressed
                        && !sample.error
                });
            let lost_intent = blocked
                || playing_ad
                || member.is_none()
                || sample.is_none_or(|sample| {
                    sample.activity == PlayerActivity::Ended
                        || sample.activity == PlayerActivity::Buffering && !sample.error
                        || !sample.error
                            && (sample.activity == PlayerActivity::Ready && !sample.playing
                                || matches!(
                                    sample.activity,
                                    PlayerActivity::Buffering | PlayerActivity::Ready
                                ) && !sample.play_when_ready)
                });
            if buffering && self.recently_played(member, now_ms) {
                self.played_at_ms = Some(now_ms);
            } else if lost_intent {
                self.played_member = None;
                self.played_at_ms = None;
            }
            self.reset_observation();
            self.sample_member = member;
            return;
        };
        self.played_member = member;
        self.played_at_ms = Some(now_ms);
        let clock = value.clock_ms;
        let frames = value.rendered_frames;
        let valid_clock = clock.is_some_and(|clock| clock >= 0) && value.live_clock.is_some();
        let valid_frames = frames.is_none_or(|frames| {
            frames >= 0
                && value
                    .decoder_generation
                    .is_some_and(|generation| generation >= 0)
        });
        let same = match (self.previous, clock) {
            (Some(prior), Some(clock)) => {
                self.healthy_since_ms.is_some()
                    && self.sample_member == member
                    && valid_clock
                    && valid_frames
                    && prior.clock_ms.is_some_and(|prior| clock >= prior)
                    && value.live_clock == prior.live_clock
                    && value.decoder_generation == prior.decoder_generation
                    && frames.is_none() == prior.rendered_frames.is_none()
                    && frames.is_none_or(|frames| {
                        prior.rendered_frames.is_some_and(|prior| frames >= prior)
                    })
                    && value.observed_at_ms >= prior.observed_at_ms
                    && now_ms.wrapping_sub(prior.observed_at_ms) < PROGRESS_GAP_MS
            }
            _ => false,
        };
        if !same {
            self.healthy_since_ms = (valid_clock && valid_frames).then_some(now_ms);
            self.clock_advanced_at_ms = Some(now_ms);
            self.frames_advanced_at_ms = Some(now_ms);
        } else {
            let prior = self.previous.expect("a same sample has a previous one");
            if clock > prior.clock_ms {
                self.clock_advanced_at_ms = Some(now_ms);
            }
            if frames.is_some() && frames > prior.rendered_frames {
                self.frames_advanced_at_ms = Some(now_ms);
            }
            let stalled =
                |at: Option<i64>| at.is_none_or(|at| now_ms.wrapping_sub(at) >= PROGRESS_GAP_MS);
            if stalled(self.clock_advanced_at_ms)
                || frames.is_some() && stalled(self.frames_advanced_at_ms)
            {
                self.healthy_since_ms = Some(now_ms);
                self.clock_advanced_at_ms = Some(now_ms);
                self.frames_advanced_at_ms = Some(now_ms);
            }
        }
        self.sample_member = member;
        self.previous = Some(value);
        if self.sustained(now_ms) {
            // Reset only the consecutive burst. Rolling history survives both
            // sustained recovery and explicit cancellation in this viewer.
            self.attempt_count = 0;
            self.exhausted = false;
            self.authorization_refresh_used = false;
            self.pending = None;
            self.issued = None;
            self.automatic_attempt_active = false;
            self.incident_restore_offset = None;
        }
    }

    fn sustained(&self, now_ms: i64) -> bool {
        self.healthy_since_ms
            .is_some_and(|since| now_ms.wrapping_sub(since) >= HEALTHY_MS)
    }

    #[allow(clippy::too_many_arguments)]
    fn failed(
        &mut self,
        member: Option<i64>,
        failure: &FeedFailure,
        evidence: &FeedFailureEvidence,
        live: bool,
        allow_recovery: bool,
        restore_offset: bool,
        now_ms: i64,
        authorization_refresh_supported: bool,
        transient_account_readiness: bool,
        request: i64,
    ) -> FeedAutoRecoveryDecision {
        use FeedFailureReason as R;
        if !self.time(now_ms) {
            return FeedAutoRecoveryDecision::Skipped;
        }
        // A player failure and an HTTP or provider failure are separate
        // evidence; mixed or misattributed codes cannot grant retry authority.
        if failure.player.is_some()
            && (failure.reason != R::PlayerFailed || failure.http_status.is_some())
        {
            self.retire();
            return FeedAutoRecoveryDecision::Skipped;
        }
        let continuation = (self.automatic_attempt_active || self.pending.is_some())
            && self.incident_restore_offset.is_some();
        let played = self.recently_played(member, now_ms);
        // A provider may expose an existing verified, non-interactive renewal
        // path. At most one check per incident; refusal is never retried in a
        // loop.
        let protected_refusal = authorization_denied(failure.http_status)
            || protected_http_failure(evidence)
            || recent_transport(evidence).is_some_and(|transport| refusing_transport(&transport));
        let without_evidence = failure.http_status.is_none() && failure.player.is_none();
        let refresh = authorization_refresh_supported
            && !self.authorization_refresh_used
            && !protected_refusal
            && matches!(
                failure.reason,
                R::AbemaAccountUnavailable | R::LoginExpired | R::LoginUnavailable
            );
        // A transient account readiness result inside an already active
        // incident continues its bounded backoff. It never starts an incident
        // or overrides a refusal.
        let transient_account = transient_account_readiness
            && continuation
            && !protected_refusal
            && failure.reason == R::AbemaAccountUnavailable
            && without_evidence;
        // Likewise a temporary provider failure while a retry prepares (for
        // example its account check) continues the incident.
        let transient_preparation =
            failure.transient_preparation && continuation && !protected_refusal && without_evidence;
        if !allow_recovery
            || !refresh
                && !transient_account
                && !transient_preparation
                && !eligible(failure, evidence, live, continuation)
            || !continuation && !played
        {
            self.retire();
            return FeedAutoRecoveryDecision::Skipped;
        }
        if self.pending.is_some() {
            return FeedAutoRecoveryDecision::Skipped;
        }
        if self.budget_spent() {
            self.retire();
            self.exhausted = true;
            return FeedAutoRecoveryDecision::Exhausted;
        }
        let Some(due_ms) = now_ms.checked_add(BACKOFF_MS[self.attempt_count as usize]) else {
            self.retire();
            return FeedAutoRecoveryDecision::Skipped;
        };
        let restore = self.incident_restore_offset.unwrap_or(restore_offset);
        self.issued = None;
        self.automatic_attempt_active = false;
        self.incident_restore_offset = Some(restore);
        self.played_member = None;
        self.played_at_ms = None;
        self.reset_observation();
        self.exhausted = false;
        if refresh {
            self.authorization_refresh_used = true;
        }
        self.pending = Some(FeedAutoRecoveryRequest {
            id: request,
            attempt: self.attempt_count + 1,
            restore_offset: restore,
            due_ms,
        });
        FeedAutoRecoveryDecision::Scheduled
    }

    fn take_due(&mut self, now_ms: i64) -> Option<FeedAutoRecoveryRequest> {
        if !self.time(now_ms) {
            return None;
        }
        let request = self.pending?;
        if now_ms < request.due_ms {
            return None;
        }
        if self.budget_spent() {
            self.retire();
            self.exhausted = true;
            return None;
        }
        self.pending = None;
        self.issued = Some(request);
        self.automatic_attempt_active = true;
        self.attempt_count += 1;
        self.history.push(now_ms);
        Some(request)
    }

    fn route_switched(
        &mut self,
        restore_offset: bool,
        now_ms: i64,
        request: i64,
    ) -> Option<FeedAutoRecoveryRequest> {
        if !self.time(now_ms) {
            return None;
        }
        self.retire();
        self.attempt_count = 0;
        self.exhausted = false;
        self.authorization_refresh_used = false;
        self.incident_restore_offset = Some(restore_offset);
        let request = FeedAutoRecoveryRequest {
            id: request,
            attempt: 0,
            restore_offset,
            due_ms: now_ms,
        };
        self.issued = Some(request);
        self.automatic_attempt_active = true;
        Some(request)
    }

    fn cancel(&mut self) {
        self.retire();
        self.attempt_count = 0;
        self.exhausted = false;
        self.authorization_refresh_used = false;
    }

    fn apply(&mut self, event: FeedAutoRecoveryEvent) -> FeedAutoRecoveryOutcome {
        match event {
            FeedAutoRecoveryEvent::Observe {
                member,
                sample,
                now_ms,
                blocked,
                playing_ad,
            } => self.observe(member, sample, now_ms, blocked, playing_ad),
            FeedAutoRecoveryEvent::Failed {
                member,
                failure,
                evidence,
                live,
                allow_recovery,
                restore_offset,
                now_ms,
                authorization_refresh_supported,
                transient_account_readiness,
                request,
            } => {
                return FeedAutoRecoveryOutcome::Decision {
                    decision: self.failed(
                        member,
                        &failure,
                        &evidence,
                        live,
                        allow_recovery,
                        restore_offset,
                        now_ms,
                        authorization_refresh_supported,
                        transient_account_readiness,
                        request,
                    ),
                };
            }
            FeedAutoRecoveryEvent::TakeDue { now_ms } => {
                return FeedAutoRecoveryOutcome::Request {
                    request: self.take_due(now_ms),
                };
            }
            FeedAutoRecoveryEvent::Current { request } => {
                return FeedAutoRecoveryOutcome::Answer {
                    value: self.automatic_attempt_active
                        && self.issued.is_some_and(|issued| issued.id == request),
                };
            }
            FeedAutoRecoveryEvent::Sustained { now_ms } => {
                return FeedAutoRecoveryOutcome::Answer {
                    value: self.sustained(now_ms),
                };
            }
            FeedAutoRecoveryEvent::RouteSwitched {
                restore_offset,
                now_ms,
                request,
            } => {
                return FeedAutoRecoveryOutcome::Request {
                    request: self.route_switched(restore_offset, now_ms, request),
                };
            }
            FeedAutoRecoveryEvent::Cancel => self.cancel(),
        }
        FeedAutoRecoveryOutcome::Done
    }
}

/// Apply events in order to a feed's automatic recovery (`None`: a new
/// viewer's).
#[export]
pub fn feed_auto_recovery_apply(
    state: Option<FeedAutoRecoveryState>,
    events: Vec<FeedAutoRecoveryEvent>,
) -> FeedAutoRecoveryApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events.into_iter().map(|event| state.apply(event)).collect();
    FeedAutoRecoveryApplied { state, outcomes }
}
