//! The route ownership engine: one pure, synchronous state machine (design:
//! `docs/src/project/core-route-ownership.md`). A host keeps its
//! [`RouteEngineState`], applies steps of `{ now_ms, event }` with
//! [`route_engine_apply`], carries out the returned effects in order and
//! answers their completions with further events. [`route_for`] answers the
//! read-only queries a host makes where it checks a route today.
//!
//! Ids are host-unique numbers: scopes, bindings, runs and feeds are the
//! host's and must be nonnegative. The engine allocates attempt, switch and
//! record ids from its own counter, and negative scope ids for the startup
//! walks of route switches.

mod binding;
mod core;
mod query;
mod run;
mod scope;
mod switch;

use crate::export;
use crate::feed::{
    FailureRoute, FeedAutoRecoveryDecision, FeedFailure, FeedFailureReason, ProviderStartupFailure,
};

use super::pool::{RouteCandidate, RouteChoice, RoutePool, RouteService, RouteSettings};
use super::presentation::{RouteChangeNotice, RouteNotice, RouteStartupProgress, RouteStatusLine};
use super::recovery::{RouteFeedTransport, RouteRecoveryPasses};
use super::transport::StartupRejection;

pub use self::core::*;
pub use query::*;
pub use scope::{route_startup_stop_replaces, route_startup_terminal_phase};

/// How a service's routes are chosen.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Granularity {
    /// Each provider instance walks its own routes (Android, plain web).
    PerInstance,
    /// One route per service for the whole app (desktop, UX-014).
    PerService,
}

/// A service's routing capabilities.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ServiceRouting {
    pub granularity: Granularity,
    /// Instances of this service in one viewer must resolve to one identical
    /// route configuration (Android's process-wide ABEMA WebView proxy).
    pub shared_effective_route: bool,
}

/// The platform's routing capabilities: the only platform switches.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RoutingCapabilities {
    pub abema: ServiceRouting,
    pub twitch: ServiceRouting,
}

impl RoutingCapabilities {
    pub(crate) fn of(&self, service: RouteService) -> ServiceRouting {
        match service {
            RouteService::Abema => self.abema,
            RouteService::Twitch => self.twitch,
        }
    }
}

/// A native owner read: a fresh snapshot, "unchanged since the last
/// snapshot", a failed read (including an inconsistent double read) or a
/// cancelled one. A cancelled read is not evidence of a change.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum OwnerRead {
    Snapshot { settings: RouteSettings },
    Unchanged,
    Failed,
    Cancelled,
}

/// How a startup scope selects.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WalkMode {
    /// Walk the configured routes with provider attempts.
    ReadOnly,
    /// Hold the selected or first configured route for sign-in, without a
    /// provider read.
    HoldFirst,
    /// Hold an exact candidate from a matched handoff, without a provider read.
    HoldExact { proof: String },
}

/// A provider attempt's result. A thrown attempt is the host's to map:
/// Android maps any exception to a `Transport` rejection with its evidence.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AttemptOutcome {
    Admitted,
    Rejected {
        rejection: StartupRejection,
    },
    /// The provider needs sign-in first: the route is held, not admitted.
    RequiresMutation,
}

/// A previous startup scope's cleanup before a switch walks an instance.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CleanupAdmission {
    Ready,
    CleanupUnconfirmed,
    Cancelled,
}

/// One feed of a playback run.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteFeedSlot {
    pub feed: i64,
    pub instance_id: String,
    pub service: RouteService,
}

/// The startup scope that selected an instance's route for a run.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RunScope {
    pub instance_id: String,
    pub scope: i64,
}

/// A feed failure, normalized, with the feed engine's automatic recovery
/// decision for it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteFeedFailureInput {
    pub failure: FeedFailure,
    pub transport: Option<RouteFeedTransport>,
    /// The feed engine's decision (`feed_auto_recovery_apply`); a paused or
    /// held viewer is never exhausted.
    pub decision: FeedAutoRecoveryDecision,
    pub waiting: bool,
    /// The feed can still be retried and the viewer is not disposing.
    pub retryable: bool,
}

/// One input to the engine.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteEvent {
    // Configuration
    SettingsObserved {
        read: OwnerRead,
    },
    /// The same as a snapshot with that saved route's profile missing.
    ProfileDeleted {
        route_id: String,
    },

    // Startup scopes
    /// Captures the instance's pool from the last settings. `deadline_ms`
    /// defaults to 45 s from now.
    ScopeOpened {
        scope: i64,
        instance_id: String,
        service: RouteService,
        deadline_ms: Option<i64>,
        /// Route identities a walk skips.
        skip: Vec<String>,
    },
    /// Start a walk or hold, gated by the read. One walk runs at a time per
    /// scope; the host serializes them.
    ScopeWalk {
        scope: i64,
        mode: WalkMode,
        read: OwnerRead,
    },
    /// An extra gate, for example just before a host runs a `TryRoute`.
    ScopeGate {
        scope: i64,
        read: OwnerRead,
    },
    AttemptResult {
        scope: i64,
        attempt: i64,
        outcome: AttemptOutcome,
        read: OwnerRead,
    },
    ScopeCancelled {
        scope: i64,
    },
    /// The host could not confirm an attempt's cleanup, or the instance is
    /// quarantined.
    ScopeCleanupUnconfirmed {
        scope: i64,
    },
    ScopeClosed {
        scope: i64,
    },

    // Bindings
    /// An account, catalog or playback operation's claim on one candidate,
    /// pinned to `expected` or to the first candidate of the first good read.
    BindingOpened {
        binding: i64,
        instance_id: String,
        service: RouteService,
        expected: Option<String>,
    },
    BindingChecked {
        binding: i64,
        read: OwnerRead,
        /// False while the operation's foreground is paused: this check
        /// refuses without recording a refusal.
        remain_active: bool,
    },
    BindingClosed {
        binding: i64,
    },

    // Playback
    PlaybackStarted {
        run: i64,
        feeds: Vec<RouteFeedSlot>,
        scopes: Vec<RunScope>,
        read: OwnerRead,
    },
    /// A paused or held viewer starts no switch; changes wait for resume.
    PlaybackPaused {
        run: i64,
        paused: bool,
    },
    FeedReady {
        run: i64,
        feed: i64,
    },
    FeedFailed {
        run: i64,
        feed: i64,
        failure: RouteFeedFailureInput,
    },
    FeedHealthy {
        run: i64,
        feed: i64,
        /// A minute of sustained playback (the feed engine's `Sustained`).
        sustained: bool,
    },
    UserRetry {
        run: i64,
        feed: i64,
    },
    /// The feed's stream left its instance's list.
    StreamRemoved {
        run: i64,
        feed: i64,
    },
    PlaybackStopped {
        run: i64,
    },

    // Completions of effects
    FeedsRetired {
        run: i64,
        switch: i64,
        confirmed: bool,
    },
    RouteStopped {
        route: String,
        confirmed: bool,
    },
    RouteStarted {
        route: String,
        ok: bool,
    },
    ScopeCleanupReady {
        switch: i64,
        instance_id: String,
        admission: CleanupAdmission,
    },
    SharedRouteApplied {
        run: i64,
        switch: Option<i64>,
        ok: bool,
    },

    Tick,
}

/// A startup scope's result.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ScopeOutcome {
    Ready {
        candidate: RouteCandidate,
    },
    HeldForMutation {
        candidate: RouteCandidate,
    },
    Failed {
        rejection: StartupRejection,
        exhausted: bool,
        /// The route last tried, or the first configured route; for the
        /// feed's failure text.
        route: Option<FailureRoute>,
    },
}

/// Why a binding refused, first cause only (Android's
/// `ProviderRouteRefusal`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteRefusal {
    PoolChanged,
    ReadFailed,
    OwnerChanged,
    InvalidProof,
}

/// How moved feeds retry after a switch.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RetryKind {
    /// An automatic first attempt that spends no burst or rolling budget
    /// (the feed engine's `RouteSwitched`).
    RouteSwitched,
    /// The user's Retry after exhaustion.
    Manual,
}

/// Why a whole viewer stops.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ViewerStop {
    CleanupUnconfirmed,
    /// Instances of a shared-route service resolved to different routes.
    RoutesIncompatible,
    /// A scope stopped after it had selected a route.
    ProviderConnectionStopped,
}

/// What started a route switch.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteSwitchReason {
    Feed { reason: FeedFailureReason },
    Retry,
    RouteEdited,
    RouteRemoved,
}

/// How a route switch ended.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteSwitchEnd {
    Switched,
    Exhausted,
    Stopped,
}

/// Android's closed `routeSwitch` log line: ordinals and feeds, never names.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteDiagnostic {
    pub end: RouteSwitchEnd,
    pub from_ordinal: Option<i32>,
    pub to_ordinal: Option<i32>,
    pub feeds: Vec<i64>,
    pub reason: RouteSwitchReason,
    pub startup: Option<ProviderStartupFailure>,
}

/// One effect for the host to carry out, in order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteEffect {
    Progress {
        scope: i64,
        progress: RouteStartupProgress,
    },
    /// Run one provider attempt through the candidate, then send
    /// `AttemptResult`.
    TryRoute {
        scope: i64,
        attempt: i64,
        instance_id: String,
        candidate: RouteCandidate,
        deadline_ms: Option<i64>,
    },
    /// Signal the scope's attempts to stop; never waits.
    CancelAttempts {
        scope: i64,
    },
    ScopeResult {
        scope: i64,
        outcome: ScopeOutcome,
    },
    RefuseBinding {
        binding: i64,
        reason: RouteRefusal,
    },
    /// The route's first holder appeared: start its transport.
    StartRoute {
        route: String,
    },
    /// The route's last holder released it: stop its transport.
    StopRoute {
        route: String,
    },
    ApplySharedRoute {
        run: i64,
        switch: Option<i64>,
        route: String,
        deadline_ms: i64,
    },
    /// Stop these feeds and confirm their cleanup, then send `FeedsRetired`.
    RetireFeeds {
        run: i64,
        switch: i64,
        feeds: Vec<i64>,
        deadline_ms: i64,
    },
    /// Retire the run's startup scopes for these instances.
    RetireScopes {
        run: i64,
        instance_ids: Vec<String>,
    },
    /// Wait for a previous scope's cleanup, then send `ScopeCleanupReady`.
    AwaitScopeCleanup {
        switch: i64,
        instance_id: String,
        deadline_ms: i64,
    },
    /// Read the settings, then send `SettingsObserved`.
    ReadSettings {
        switch: i64,
    },
    RetryFeeds {
        run: i64,
        feeds: Vec<i64>,
        retry: RetryKind,
    },
    FailFeeds {
        run: i64,
        feeds: Vec<i64>,
        failure: FeedFailure,
    },
    StopViewer {
        run: i64,
        reason: ViewerStop,
    },
    /// A brief notice ("Now using …").
    Notice {
        run: i64,
        notice: RouteNotice,
    },
    Diagnostic {
        run: i64,
        diagnostic: RouteDiagnostic,
    },
    /// Deliver `Tick` at or after this time.
    ScheduleWake {
        at_ms: i64,
    },
}

/// A read-only question.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteQuery {
    /// The scope's selected candidate.
    Instance {
        scope: i64,
    },
    /// The service's one route, for `PerService` dispatchers.
    Service {
        service: RouteService,
    },
    Binding {
        binding: i64,
    },
    /// A feed's status line and pane.
    Feed {
        run: i64,
        feed: i64,
    },
}

/// Why a route is not yet known.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteWaitReason {
    Trying,
    Unchecked,
    NotSelected,
}

/// Why no route may be used.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteDenial {
    PoolChanged,
    ReadFailed,
    OwnerChanged,
    InvalidProof,
    /// This check's foreground was paused.
    Paused,
    /// The startup stopped.
    Stopped,
    /// The service's setups disagree on their first route (UX-014).
    Conflict,
}

/// The answer to a [`RouteQuery`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteAnswer {
    Use {
        candidate: RouteCandidate,
    },
    Wait {
        reason: RouteWaitReason,
    },
    Refuse {
        reason: RouteDenial,
    },
    Feed {
        status: Option<RouteStatusLine>,
        pane: Option<RouteNotice>,
    },
    /// Nothing is known by that id, or the service routes per instance.
    Unknown,
}

/// One step: the host's clock, an event and the queries to answer after it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteStep {
    pub now_ms: i64,
    pub event: RouteEvent,
    pub queries: Vec<RouteQuery>,
}

/// A step's effects and answers.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteStepResult {
    pub effects: Vec<RouteEffect>,
    pub answers: Vec<RouteAnswer>,
}

/// Who started a startup walk.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteScopeOwner {
    Host,
    Switch { run: i64, switch: i64 },
}

/// A walk in progress (Android's `runReadOnly` loop).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteWalkState {
    /// Candidate indices to try, in order.
    pub candidates: Vec<i32>,
    pub position: i32,
    pub current: Option<i32>,
    pub fixed: bool,
    pub skipped: bool,
    pub last: StartupRejection,
    pub attempt: Option<i64>,
    /// R12: an empty list is exhausted at once.
    pub empty_exhausts: bool,
}

/// One startup scope (Android's `ProviderRouteStartup`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteScopeState {
    pub scope: i64,
    pub owner: RouteScopeOwner,
    pub pool: RoutePool,
    pub deadline_ms: i64,
    pub skip: Vec<String>,
    pub selected: Option<i32>,
    pub admitted: bool,
    pub stopped: Option<StartupRejection>,
    pub exhausted: bool,
    pub progress: RouteStartupProgress,
    pub walk: Option<RouteWalkState>,
}

/// One binding (Android's `ProviderRouteAdmission`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteBindingState {
    pub binding: i64,
    pub instance_id: String,
    pub service: RouteService,
    pub pinned: Option<String>,
    pub refusal: Option<RouteRefusal>,
    /// Whether the last check passed.
    pub passed: bool,
}

/// A `PerService` service's one route for the whole app.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteServiceSelection {
    pub service: RouteService,
    /// The candidate it was selected on; its configuration is the route.
    pub candidate: RouteCandidate,
}

/// The route an instance of a run plays through.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteOwner {
    pub instance_id: String,
    pub pool: RoutePool,
    pub candidate: RouteCandidate,
}

/// A moved feed's route until it plays again.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteTry {
    pub from: Option<FailureRoute>,
    pub to: FailureRoute,
    pub change: Option<RouteChangeNotice>,
}

/// One feed of a run.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteRunFeed {
    pub feed: i64,
    pub instance_id: String,
    pub service: RouteService,
    pub failure: Option<FeedFailure>,
    pub waiting: bool,
    /// An automatic feed retry is pending or in progress.
    pub automatic_pending: bool,
    pub retryable: bool,
    /// A switch's retry is preparing the feed.
    pub retrying: bool,
    pub route_try: Option<RouteTry>,
    /// The exhausted switch whose Retry walks from the top again.
    pub exhausted: Option<i64>,
}

/// An exhausted switch, kept for Retry.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteExhaustedRecord {
    pub record: i64,
    pub service: RouteService,
    pub feeds: Vec<i64>,
    pub instances: Vec<String>,
    pub previous: Vec<RouteOwner>,
}

/// A configuration change kind (R12).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteChangeKind {
    Edited,
    Removed,
}

/// A configuration change a switch recovers from.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteChange {
    pub change: RouteChangeKind,
    /// The playing route's name from the previous settings.
    pub route: FailureRoute,
    pub choice: RouteChoice,
}

/// A feed waiting for the active switch to finish.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RoutePendingSwitch {
    pub feed: i64,
    pub change: Option<RouteChange>,
}

/// Where a switch is in its sequence (R10).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteSwitchStep {
    Retiring,
    Stopping,
    Reading,
    AwaitingCleanup,
    Walking,
    Starting,
    Applying,
}

/// A route switch in progress.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteSwitchState {
    pub switch: i64,
    pub service: RouteService,
    pub feeds: Vec<i64>,
    pub instances: Vec<String>,
    pub previous: Vec<RouteOwner>,
    pub from: Option<FailureRoute>,
    pub from_ordinal: Option<i32>,
    /// Configurations the walk skips.
    pub skip: Vec<String>,
    pub reason: RouteSwitchReason,
    pub manual: bool,
    pub change: Option<RouteChange>,
    pub edited_failed: bool,
    pub step: RouteSwitchStep,
    pub deadline_ms: Option<i64>,
    /// Routes whose stop or start this step waits for.
    pub awaiting: Vec<String>,
    /// The instance being walked, by index.
    pub instance: i32,
    pub scope: Option<i64>,
    pub chosen: Vec<RouteOwner>,
    /// The first instance's pool as walked.
    pub walked: Option<RoutePool>,
    pub trying: Option<FailureRoute>,
    /// Routes this switch started.
    pub started: Vec<String>,
}

/// A shared route being applied when a run starts.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteSharedApply {
    pub service: RouteService,
    pub route: String,
    pub deadline_ms: i64,
}

/// One playback run.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteRunState {
    pub run: i64,
    pub feeds: Vec<RouteRunFeed>,
    pub owners: Vec<RouteOwner>,
    /// Route configurations the run holds.
    pub holds: Vec<String>,
    pub paused: bool,
    pub released: bool,
    pub passes: RouteRecoveryPasses,
    pub switch: Option<RouteSwitchState>,
    pub pending: Vec<RoutePendingSwitch>,
    pub records: Vec<RouteExhaustedRecord>,
    pub applying: Vec<RouteSharedApply>,
}

/// A holder of a route's transport.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteHolder {
    Run { run: i64 },
    Selection { service: RouteService },
}

/// A started route transport and its holders.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteTransport {
    pub route: String,
    pub holders: Vec<RouteHolder>,
}

/// The engine's whole state. Start from `None`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteEngineState {
    pub capabilities: RoutingCapabilities,
    pub settings: Option<RouteSettings>,
    pub last_now_ms: Option<i64>,
    pub next_id: i64,
    pub wake_ms: Option<i64>,
    pub scopes: Vec<RouteScopeState>,
    pub bindings: Vec<RouteBindingState>,
    pub selections: Vec<RouteServiceSelection>,
    pub runs: Vec<RouteRunState>,
    pub transports: Vec<RouteTransport>,
}

/// An engine state after steps, with one result per step.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteEngineApplied {
    pub state: RouteEngineState,
    pub results: Vec<RouteStepResult>,
}
