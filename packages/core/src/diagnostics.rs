//! Diagnostic lines (#1206): one redacted line per provider, playback, route
//! or feed event, in the vocabulary of Android's logcat lines, so the same
//! search finds the same event on every platform.
//!
//! A line is its tag followed by `key=value` fields in the caller's order:
//! `TachiaiPrototypeTwitch phase=ACCESS http=200`. Hosts write it to their
//! own sink (logcat, the desktop's diagnostics file, the browser console) and
//! add their own timestamp.
//!
//! Redaction is built in. Tags and keys are closed sets, each key takes one
//! kind of value, and only closed values pass: enum-like names, bounded
//! numbers and flags. Any other value is written `REDACTED`, so a URL, query
//! string, token, cookie, key, account identifier, password, license payload
//! or text derived from frames or audio cannot reach a line even when a host
//! passes one by mistake. Hosts and paths are never written.

use crate::export;

/// A line's source, named as Android's logcat tag for the same events.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DiagnosticTag {
    /// The viewer: a slot's feed events and failures and route switches
    /// (`TachiaiPrototype`).
    Viewer,
    /// ABEMA playback preparation: account, startup, program, manifest,
    /// media and license steps (`TachiaiCachedAbema`).
    AbemaPlayback,
    /// Twitch playback preparation: phases and their HTTP status
    /// (`TachiaiPrototypeTwitch`).
    TwitchPlayback,
    /// ABEMA account steps (`TachiaiAbemaAccount`).
    AbemaAccount,
    /// Twitch account steps (`TachiaiTwitchAuth`).
    TwitchAccount,
    /// Catalog reads (`TachiaiCatalog`).
    Catalog,
    /// The route engine and its route processes (`TachiaiRouteEngine`).
    RouteEngine,
    /// Android's debug WebView page lifecycle (`TachiaiPage`).
    Page,
    /// Android's native player release timeouts (`TachiaiNativeRelease`).
    NativeRelease,
    /// Android's native media transport failures (`TachiaiNativeTransport`).
    NativeTransport,
    /// Android's retired provider startup scopes (`TachiaiStartupCleanup`).
    StartupCleanup,
    /// Android's ABEMA approval browser (`TachiaiAbemaApproval`).
    AbemaApproval,
    /// Android's failure journal writer (`TachiaiFailure`).
    FailureJournal,
    /// Android's store lock and route owner counters (`TachiaiStoreReads`).
    StoreReads,
    /// Android's ABEMA account renewal (`TachiaiAbemaRenewal`).
    AbemaRenewal,
    /// Android's pair offset drift samples (`TachiaiPairOffset`).
    PairOffset,
    /// Android's viewer main-thread step timings (`TachiaiViewerMain`).
    ViewerMain,
    /// Android's live rewind buffer (`TachiaiLiveRewind`).
    LiveRewind,
    /// Android's ABEMA guest metadata runtime (`TachiaiAbemaGuestRuntime`).
    AbemaGuestRuntime,
    /// Android's ABEMA series metadata runtime (`TachiaiAbemaSeriesRuntime`).
    AbemaSeriesRuntime,
    /// Android's ABEMA schedule metadata runtime (`TachiaiAbemaScheduleRuntime`).
    AbemaScheduleRuntime,
    /// Android's ABEMA search metadata runtime (`TachiaiAbemaSearchRuntime`).
    AbemaSearchRuntime,
    /// Android's ABEMA replay metadata runtime (`TachiaiAbemaReplayRuntime`).
    AbemaReplayRuntime,
    /// Android's ABEMA episode metadata runtime (`TachiaiAbemaEpisodeRuntime`).
    AbemaEpisodeRuntime,
}

impl DiagnosticTag {
    /// The tag as written at the start of a line.
    pub fn name(self) -> &'static str {
        match self {
            Self::Viewer => "TachiaiPrototype",
            Self::AbemaPlayback => "TachiaiCachedAbema",
            Self::TwitchPlayback => "TachiaiPrototypeTwitch",
            Self::AbemaAccount => "TachiaiAbemaAccount",
            Self::TwitchAccount => "TachiaiTwitchAuth",
            Self::Catalog => "TachiaiCatalog",
            Self::RouteEngine => "TachiaiRouteEngine",
            Self::Page => "TachiaiPage",
            Self::NativeRelease => "TachiaiNativeRelease",
            Self::NativeTransport => "TachiaiNativeTransport",
            Self::StartupCleanup => "TachiaiStartupCleanup",
            Self::AbemaApproval => "TachiaiAbemaApproval",
            Self::FailureJournal => "TachiaiFailure",
            Self::StoreReads => "TachiaiStoreReads",
            Self::AbemaRenewal => "TachiaiAbemaRenewal",
            Self::PairOffset => "TachiaiPairOffset",
            Self::ViewerMain => "TachiaiViewerMain",
            Self::LiveRewind => "TachiaiLiveRewind",
            Self::AbemaGuestRuntime => "TachiaiAbemaGuestRuntime",
            Self::AbemaSeriesRuntime => "TachiaiAbemaSeriesRuntime",
            Self::AbemaScheduleRuntime => "TachiaiAbemaScheduleRuntime",
            Self::AbemaSearchRuntime => "TachiaiAbemaSearchRuntime",
            Self::AbemaReplayRuntime => "TachiaiAbemaReplayRuntime",
            Self::AbemaEpisodeRuntime => "TachiaiAbemaEpisodeRuntime",
        }
    }
}

/// A field's key. Each takes one kind of value ([`DiagnosticValue`]).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DiagnosticKey {
    // Names.
    /// The provider (`ABEMA`, `TWITCH`).
    Provider,
    /// The playback kind (`LIVE`, `REPLAY`) or a route kind.
    Kind,
    /// The viewer slot (`A`, `B`).
    Slot,
    /// A provider phase or request step.
    Phase,
    /// A preparation's stage.
    Stage,
    /// The provider helper's state (`FAILED`, …).
    Helper,
    /// A playback preparation step's outcome.
    Startup,
    /// A manifest step's outcome.
    Manifest,
    /// A license exchange step's outcome.
    License,
    /// A media event.
    Media,
    /// A feed or account event.
    Event,
    /// A state.
    State,
    /// An outcome.
    Outcome,
    /// A failure reason.
    Failure,
    /// A reason.
    Reason,
    /// A failure or response category.
    Category,
    /// A status.
    Status,
    /// A catalog read (`SERIES`, `SEARCH`, …).
    Read,
    /// A media source's policy decision (`ALLOWED`, `REFUSED`).
    Source,
    /// A route switch or route walk step.
    RouteSwitch,
    /// A route process (`SIDECAR`, `DISPATCHER`, …).
    Process,
    /// A failed feed's automatic recovery decision.
    AutoRecovery,
    /// The step ABEMA's provider worker refused in on desktop and web
    /// (`SOURCE`, `GUEST_DTO`, …). Android has no such worker.
    Worker,
    /// A browser's probe role (`WEB`, `LOGIN`, …).
    Role,
    /// How a browser answers script dialogs (`CANCELLED`, `DEFAULT`).
    Dialogs,
    /// A request type (`MANIFEST`, `MEDIA`, `OTHER`).
    Type,
    /// A retired startup scope's state (`POISONED`).
    StartupCleanup,
    /// A cause.
    Cause,
    /// The part of a startup scope whose cleanup is uncertain.
    Scope,
    /// A player error code's constant name.
    Name,
    /// A cleanup check that failed.
    Check,
    /// The step a failed cleanup check stopped at.
    Detail,
    /// How far an ABEMA approval got.
    Progress,
    /// An ABEMA approval's region check failure.
    Region,
    /// An ABEMA account failure.
    Account,
    /// A transport failure category.
    Transport,
    /// The phase a transport failure happened in.
    TransportPhase,
    /// A cleanup verdict.
    Cleanup,
    /// The screen an event happened on.
    Screen,
    /// A provider service (`ABEMA`, `TWITCH`).
    Service,
    /// A gate's admission (`READY`, `DEADLINE`, …).
    Admission,
    // Numbers.
    /// An HTTP status, 0 when none was received.
    Http,
    /// A route's ordinal in the saved routes, 0 for a direct connection.
    Route,
    /// The route a switch left.
    From,
    /// The route a switch reached.
    To,
    /// An attempt number.
    Attempt,
    /// A count.
    Count,
    /// An elapsed time in milliseconds.
    ElapsedMs,
    /// A platform error code: a Media3 error code, an HTTP status, or a
    /// WebView network error (negative).
    Code,
    /// A browser's local number in this process, not a provider value.
    Browser,
    /// A browser's width in pixels.
    WidthPx,
    /// A browser's height in pixels.
    HeightPx,
    /// A wait in milliseconds.
    WaitedMs,
    /// The milliseconds since the player crossed a period boundary.
    PeriodBoundaryAgeMs,
    /// The number of retired scopes.
    Retired,
    /// The number of poisoned scopes.
    Poisoned,
    // Flags.
    /// Whether the step is a retry.
    Retry,
    /// Whether no configured route was working.
    Exhausted,
    /// Whether a wait completed.
    Completed,
    /// Whether a transport failure's phase was observed.
    PhaseAvailable,
    /// Whether an HTTP proxy was configured.
    ProxyPresent,
    /// Whether a local disconnect was requested.
    LocalCancellationRequested,
    /// Whether the route was seen inactive.
    RouteInactiveObserved,
    /// Whether live manifest refreshes kept being refused.
    ManifestStale,
    /// Whether a renderer crashed (false: the system ended it).
    Crashed,
    /// Whether an ABEMA approval returns automatically.
    Automatic,
    /// Whether an ABEMA approval succeeded.
    Success,
    /// Whether a transport failure followed a local cancellation.
    TransportCancelled,
    // Names, for Android's remaining lines (#1320).
    /// The ABEMA account owner's event, or its counters (`CHECK_STATS`).
    Owner,
    /// The ABEMA account client's event, or its counters (`CHECK_STATS`).
    Client,
    /// A store whose lock counters a line holds (`PROVIDER_INSTANCES`, …).
    Store,
    /// The route owner's verdict counters (`VERDICT_STATS`).
    RouteOwner,
    /// The failure journal writer's counters (`FAILURE_WRITER`).
    Journal,
    /// A counter in a counters line (`CHECK`, `REFUSED`, …).
    Stat,
    /// A page's load state (`STARTED`, `COMMITTED`, …).
    Page,
    /// A result.
    Result,
    /// A renewal job's disposition.
    Disposition,
    /// A page resource's admission (`REFUSED`).
    Resource,
    /// Where a prepared ABEMA bundle came from.
    Cache,
    /// Where the ABEMA support bundle came from.
    Support,
    /// Where the ABEMA legacy bundle came from.
    Legacy,
    /// Where the ABEMA utilities bundle came from.
    Utilities,
    /// The ABEMA helper metadata's admission (`REFUSED`).
    Metadata,
    /// A native player's event.
    Native,
    /// A media CDN review state (`PENDING`, `UNAVAILABLE`).
    CdnReview,
    /// A refused replay source's policy category.
    SourcePolicy,
    /// A refused source's shape category.
    Shape,
    /// The cached ABEMA feed's cleanup verdict.
    CachedCleanup,
    /// The part of a cleanup that was not confirmed.
    Part,
    /// A DASH initialization parse's outcome.
    Initialization,
    /// A multi-period manifest's protection transition.
    Transition,
    /// The viewer's cleanup verdict.
    ViewerCleanup,
    /// The viewer's playback status, as its kind (`FEED_PREPARED`, …).
    TimingStatus,
    /// A feed side (`A`, `B`).
    Side,
    /// Feed sides (`A`, `B`, `A_B`).
    Sides,
    /// Viewer slots (`A`, `B`, `A_B`).
    Slots,
    /// A pair timing step.
    Timing,
    /// When a timing snapshot was taken (`BEFORE`, `CHECK`, …).
    TimingSnapshot,
    /// The timing evidence journal's state.
    TimingEvidence,
    /// The saved replay positions' state.
    ReplayPositions,
    /// A replay resume's state.
    ReplayResume,
    /// The feed side that held a transport step back.
    BlockedBy,
    /// Why a held transport step was refused.
    Refusal,
    /// The feed side a refusal names.
    RefusalSide,
    /// A pair timeline's consistency.
    Timeline,
    /// A pair timeline anchor's consistency.
    Consistency,
    /// Where a pair offset command came from.
    Origin,
    /// A feed's playback health.
    Health,
    /// Why the viewer's play intent last changed.
    Intent,
    /// A transport failure's operation.
    Operation,
    /// A transport failure's exception kind, never its class or message.
    Exception,
    /// The playback health sampler's state.
    PlaybackHealth,
    /// The playback health journal's state.
    PlaybackHealthJournal,
    /// A quality line: the track kind (`VIDEO`, `AUDIO`) or `BANDWIDTH`.
    Quality,
    /// A track's codec (`AVC`, `AAC`, …).
    Codec,
    /// The ABEMA helper isolate's state.
    Isolate,
    /// A missing platform feature.
    Feature,
    /// What was refused.
    Refused,
    /// The viewer part an event belongs to (`MAIN_STEP`).
    Viewer,
    /// A timed main-thread step.
    Step,
    /// How a start position was chosen.
    By,
    /// Why a live playlist rewrite stopped retaining segments.
    Stop,
    /// Why a live playlist rewrite started over.
    Reset,
    /// A Twitch manifest rejection's category.
    Rejection,
    /// A Twitch token endpoint.
    Endpoint,
    /// A Twitch token's lifetime category.
    Lifetime,
    /// A Twitch token's scope category.
    Scopes,
    /// A Twitch token's refresh category.
    Refresh,
    // Flags, for Android's remaining lines (#1320).
    /// Whether cleanup was confirmed.
    CleanupConfirmed,
    /// Whether a renewal job ran early.
    Early,
    /// Whether the selection still stood.
    Selection,
    /// Whether the route was still current.
    RouteCurrent,
    /// Whether the media budget was still active.
    Budget,
    /// Whether something was still active.
    Active,
    /// Whether its deadline had not yet passed.
    Deadline,
    /// Whether a manifest is dynamic (live).
    Dynamic,
    /// Whether a period is an advertisement.
    Ad,
    /// Whether a period declares DRM.
    Drm,
    /// Whether a target uses the live clock.
    LiveClock,
    /// Whether a player is playing.
    Playing,
    /// Whether a player plays when ready.
    PlayWhenReady,
    /// Whether a player plays when ready, in a health line.
    Pwr,
    /// Whether a player is playing an advertisement.
    PlayingAd,
    /// Whether a player can seek.
    Seekable,
    /// Whether a transport step keeps the pair offset.
    KeepsOffset,
    /// Whether a resume kept the pair offset.
    KeptOffset,
    /// Whether a step was canceled.
    Canceled,
    /// Whether a held feed was restored.
    Restored,
    /// Whether the app wants a feed to play.
    Desired,
    /// Whether a feed is prepared.
    Prepared,
    /// Whether a feed is retrying.
    Retrying,
    /// Whether pair timing is busy.
    TimingBusy,
    /// Whether something is enabled.
    Enabled,
    /// Whether a value came from saved state.
    Saved,
    /// Whether something is available.
    Available,
    /// Whether a bandwidth estimate is from samples.
    Sampled,
    /// Whether a helper is callable.
    Callable,
    /// Whether a recorded rendition is pinned.
    Pinned,
    /// Whether the retained segments shrank.
    Shrank,
    // Counts, for Android's remaining lines (#1320).
    /// A counter's largest sampled value in its window.
    Peak,
    /// Main-frame requests still pending.
    PendingMain,
    /// Region checks still pending.
    PendingRegion,
    /// Requests admitted.
    Admitted,
    /// Requests refused by policy.
    PolicyRefused,
    /// Requests refused while inactive.
    InactiveRefused,
    /// Request errors.
    Errors,
    /// The ABEMA helper's loaded modules.
    Modules,
    /// The ABEMA helper's last module number.
    LastModule,
    /// A manifest's periods.
    Periods,
    /// A manifest's periods that declare DRM.
    DrmPeriods,
    /// A manifest's adaptation sets.
    Adaptations,
    /// A manifest's content protections.
    Protections,
    /// A manifest's default key ID declarations.
    DefaultIdDeclarations,
    /// A manifest's `cenc` protections.
    Cenc,
    /// A manifest's `cbcs` protections.
    Cbcs,
    /// A manifest's other protections.
    Other,
    /// The viewer's play intent revision.
    IntentRevision,
    /// Media3's playback suppression reason.
    Suppression,
    /// Rendered video frames.
    Rendered,
    /// The viewer's local run number, not a provider value.
    Run,
    /// A drift observation segment number.
    Segment,
    /// An audio track's channels.
    Channels,
    /// An audio track's sample rate.
    SampleRateHz,
    /// Progress observations.
    ProgressCount,
    /// A live rendition number.
    Rendition,
    /// A provider playlist's segments.
    ProviderSegments,
    /// A provider playlist's segments already cached.
    ProviderCached,
    /// Segments retained.
    Retained,
    /// Cached segment bodies.
    CacheBodies,
    /// Segments recorded.
    Recorded,
    /// Segments not recorded.
    RecordSkipped,
    /// Segment recordings whose fetch failed.
    RecordFetchFailed,
    /// Segment recordings not stored.
    RecordNotStored,
    /// Segments evicted past the rewind horizon.
    EvictedHorizon,
    /// Segment fetches in flight.
    InFlight,
    // Elapsed times, for Android's remaining lines (#1320).
    /// The time a counters line covers.
    WindowMs,
    /// A step's time in milliseconds.
    Ms,
    /// A timed counter's longest time in its window.
    MaxMs,
    /// How late a deadline callback ran.
    LateMs,
    /// The time since the last progress.
    SinceProgressMs,
    /// The time remaining.
    RemainingMs,
    /// A value's age.
    AgeMs,
    /// The time since a player's clock last advanced.
    ClockAgeMs,
    /// The time since a player last rendered a frame.
    RenderAgeMs,
    /// The time since the last progress observation.
    ProgressAgeMs,
    // Totals, for Android's remaining lines (#1320).
    /// A timed counter's total time, or a delay's total.
    TotalMs,
    // Signed times, for Android's remaining lines (#1320).
    /// A requested change in milliseconds.
    DeltaMs,
    /// A movement in milliseconds.
    MovementMs,
    /// Feed A's movement in milliseconds.
    MovementAMs,
    /// Feed B's movement in milliseconds.
    MovementBMs,
    /// A position's change across a discontinuity.
    JumpMs,
    /// A target's error in milliseconds.
    ErrorMs,
    /// A drift in milliseconds.
    DriftMs,
    /// A target offset in milliseconds.
    TargetMs,
    /// An applied offset in milliseconds.
    AppliedMs,
    /// A timeline anchor's error in milliseconds.
    AnchorErrorMs,
    // Media times, for Android's remaining lines (#1320).
    /// A player's position.
    PositionMs,
    /// A player's duration.
    DurationMs,
    /// A player's buffered position.
    BufferedMs,
    /// A player's default position.
    DefaultMs,
    /// A chosen start position.
    StartMs,
    /// The time the retained segments span.
    RetainedMs,
    /// The live rewind buffer's span.
    SpanMs,
    /// How far behind the live edge playback is.
    BehindMs,
    // Rates, for Android's remaining lines (#1320).
    /// A track's bitrate.
    BitrateBps,
    /// A bandwidth estimate.
    EstimateBps,
    /// Feed A's playback speed in parts per million.
    ASpeedPpm,
    /// Feed B's playback speed in parts per million.
    BSpeedPpm,
    /// A rendition's declared bandwidth.
    Bandwidth,
    /// A playlist's first media sequence number.
    FirstSeq,
    /// A playlist's discontinuity sequence number.
    DiscSeq,
    /// Cached segment bytes.
    CacheBytes,
    /// Bytes of segments evicted to stay within the byte limit.
    EvictedBytes,
    // Codes, for Android's remaining lines (#1320).
    /// A player's error code.
    ErrorCode,
}

/// How a key's value is checked.
enum ValueKind {
    Name,
    /// An integer in `min..=max`.
    Number(i64, i64),
    Flag,
}

impl DiagnosticKey {
    fn name(self) -> &'static str {
        match self {
            Self::Provider => "provider",
            Self::Kind => "kind",
            Self::Slot => "slot",
            Self::Phase => "phase",
            Self::Stage => "stage",
            Self::Helper => "helper",
            Self::Startup => "startup",
            Self::Manifest => "manifest",
            Self::License => "license",
            Self::Media => "media",
            Self::Event => "event",
            Self::State => "state",
            Self::Outcome => "outcome",
            Self::Failure => "failure",
            Self::Reason => "reason",
            Self::Category => "category",
            Self::Status => "status",
            Self::Read => "read",
            Self::Source => "source",
            Self::RouteSwitch => "routeSwitch",
            Self::Process => "process",
            Self::AutoRecovery => "autoRecovery",
            Self::Worker => "worker",
            Self::Role => "role",
            Self::Dialogs => "dialogs",
            Self::Type => "type",
            Self::StartupCleanup => "startupCleanup",
            Self::Cause => "cause",
            Self::Scope => "scope",
            Self::Name => "name",
            Self::Check => "check",
            Self::Detail => "detail",
            Self::Progress => "progress",
            Self::Region => "region",
            Self::Account => "account",
            Self::Transport => "transport",
            Self::TransportPhase => "transportPhase",
            Self::Cleanup => "cleanup",
            Self::Screen => "screen",
            Self::Service => "service",
            Self::Admission => "admission",
            Self::Http => "http",
            Self::Route => "route",
            Self::From => "from",
            Self::To => "to",
            Self::Attempt => "attempt",
            Self::Count => "count",
            Self::ElapsedMs => "elapsedMs",
            Self::Code => "code",
            Self::Browser => "browser",
            Self::WidthPx => "widthPx",
            Self::HeightPx => "heightPx",
            Self::WaitedMs => "waitedMs",
            Self::PeriodBoundaryAgeMs => "periodBoundaryAgeMs",
            Self::Retired => "retired",
            Self::Poisoned => "poisoned",
            Self::Retry => "retry",
            Self::Exhausted => "exhausted",
            Self::Completed => "completed",
            Self::PhaseAvailable => "phaseAvailable",
            Self::ProxyPresent => "proxyPresent",
            Self::LocalCancellationRequested => "localCancellationRequested",
            Self::RouteInactiveObserved => "routeInactiveObserved",
            Self::ManifestStale => "manifestStale",
            Self::Crashed => "crashed",
            Self::Automatic => "automatic",
            Self::Success => "success",
            Self::TransportCancelled => "transportCancelled",
            Self::Owner => "owner",
            Self::Client => "client",
            Self::Store => "store",
            Self::RouteOwner => "routeOwner",
            Self::Journal => "journal",
            Self::Stat => "stat",
            Self::Page => "page",
            Self::Result => "result",
            Self::Disposition => "disposition",
            Self::Resource => "resource",
            Self::Cache => "cache",
            Self::Support => "support",
            Self::Legacy => "legacy",
            Self::Utilities => "utilities",
            Self::Metadata => "metadata",
            Self::Native => "native",
            Self::CdnReview => "cdnReview",
            Self::SourcePolicy => "sourcePolicy",
            Self::Shape => "shape",
            Self::CachedCleanup => "cachedCleanup",
            Self::Part => "part",
            Self::Initialization => "initialization",
            Self::Transition => "transition",
            Self::ViewerCleanup => "viewerCleanup",
            Self::TimingStatus => "timingStatus",
            Self::Side => "side",
            Self::Sides => "sides",
            Self::Slots => "slots",
            Self::Timing => "timing",
            Self::TimingSnapshot => "timingSnapshot",
            Self::TimingEvidence => "timingEvidence",
            Self::ReplayPositions => "replayPositions",
            Self::ReplayResume => "replayResume",
            Self::BlockedBy => "blockedBy",
            Self::Refusal => "refusal",
            Self::RefusalSide => "refusalSide",
            Self::Timeline => "timeline",
            Self::Consistency => "consistency",
            Self::Origin => "origin",
            Self::Health => "health",
            Self::Intent => "intent",
            Self::Operation => "operation",
            Self::Exception => "exception",
            Self::PlaybackHealth => "playbackHealth",
            Self::PlaybackHealthJournal => "playbackHealthJournal",
            Self::Quality => "quality",
            Self::Codec => "codec",
            Self::Isolate => "isolate",
            Self::Feature => "feature",
            Self::Refused => "refused",
            Self::CleanupConfirmed => "cleanupConfirmed",
            Self::Early => "early",
            Self::Selection => "selection",
            Self::RouteCurrent => "routeCurrent",
            Self::Budget => "budget",
            Self::Active => "active",
            Self::Deadline => "deadline",
            Self::Dynamic => "dynamic",
            Self::Ad => "ad",
            Self::Drm => "drm",
            Self::LiveClock => "liveClock",
            Self::Playing => "playing",
            Self::PlayWhenReady => "playWhenReady",
            Self::Pwr => "pwr",
            Self::PlayingAd => "playingAd",
            Self::Seekable => "seekable",
            Self::KeepsOffset => "keepsOffset",
            Self::KeptOffset => "keptOffset",
            Self::Canceled => "canceled",
            Self::Restored => "restored",
            Self::Desired => "desired",
            Self::Prepared => "prepared",
            Self::Retrying => "retrying",
            Self::TimingBusy => "timingBusy",
            Self::Enabled => "enabled",
            Self::Saved => "saved",
            Self::Available => "available",
            Self::Sampled => "sampled",
            Self::Callable => "callable",
            Self::Peak => "peak",
            Self::PendingMain => "pendingMain",
            Self::PendingRegion => "pendingRegion",
            Self::Admitted => "admitted",
            Self::PolicyRefused => "policyRefused",
            Self::InactiveRefused => "inactiveRefused",
            Self::Errors => "errors",
            Self::Modules => "modules",
            Self::LastModule => "lastModule",
            Self::Periods => "periods",
            Self::DrmPeriods => "drmPeriods",
            Self::Adaptations => "adaptations",
            Self::Protections => "protections",
            Self::DefaultIdDeclarations => "defaultIdDeclarations",
            Self::Cenc => "cenc",
            Self::Cbcs => "cbcs",
            Self::Other => "other",
            Self::IntentRevision => "intentRevision",
            Self::Suppression => "suppression",
            Self::Rendered => "rendered",
            Self::Run => "run",
            Self::Segment => "segment",
            Self::Channels => "channels",
            Self::SampleRateHz => "sampleRateHz",
            Self::ProgressCount => "progressCount",
            Self::WindowMs => "windowMs",
            Self::Ms => "ms",
            Self::MaxMs => "maxMs",
            Self::LateMs => "lateMs",
            Self::SinceProgressMs => "sinceProgressMs",
            Self::RemainingMs => "remainingMs",
            Self::AgeMs => "ageMs",
            Self::ClockAgeMs => "clockAgeMs",
            Self::RenderAgeMs => "renderAgeMs",
            Self::ProgressAgeMs => "progressAgeMs",
            Self::TotalMs => "totalMs",
            Self::DeltaMs => "deltaMs",
            Self::MovementMs => "movementMs",
            Self::MovementAMs => "movementAMs",
            Self::MovementBMs => "movementBMs",
            Self::JumpMs => "jumpMs",
            Self::ErrorMs => "errorMs",
            Self::DriftMs => "driftMs",
            Self::TargetMs => "targetMs",
            Self::AppliedMs => "appliedMs",
            Self::AnchorErrorMs => "anchorErrorMs",
            Self::PositionMs => "positionMs",
            Self::DurationMs => "durationMs",
            Self::BufferedMs => "bufferedMs",
            Self::BitrateBps => "bitrateBps",
            Self::EstimateBps => "estimateBps",
            Self::ASpeedPpm => "aSpeedPpm",
            Self::BSpeedPpm => "bSpeedPpm",
            Self::ErrorCode => "errorCode",
            Self::Viewer => "viewer",
            Self::Step => "step",
            Self::By => "by",
            Self::Stop => "stop",
            Self::Reset => "reset",
            Self::Rejection => "rejection",
            Self::Endpoint => "endpoint",
            Self::Lifetime => "lifetime",
            Self::Scopes => "scopes",
            Self::Refresh => "refresh",
            Self::Pinned => "pinned",
            Self::Shrank => "shrank",
            Self::Rendition => "rendition",
            Self::ProviderSegments => "providerSegments",
            Self::ProviderCached => "providerCached",
            Self::Retained => "retained",
            Self::CacheBodies => "cacheBodies",
            Self::Recorded => "recorded",
            Self::RecordSkipped => "recordSkipped",
            Self::RecordFetchFailed => "recordFetchFailed",
            Self::RecordNotStored => "recordNotStored",
            Self::EvictedHorizon => "evictedHorizon",
            Self::InFlight => "inFlight",
            Self::DefaultMs => "defaultMs",
            Self::StartMs => "startMs",
            Self::RetainedMs => "retainedMs",
            Self::SpanMs => "spanMs",
            Self::BehindMs => "behindMs",
            Self::Bandwidth => "bandwidth",
            Self::FirstSeq => "firstSeq",
            Self::DiscSeq => "discSeq",
            Self::CacheBytes => "cacheBytes",
            Self::EvictedBytes => "evictedBytes",
        }
    }

    fn kind(self) -> ValueKind {
        match self {
            Self::Http => ValueKind::Number(0, 999),
            Self::Route | Self::From | Self::To => ValueKind::Number(0, MAX_ORDINAL),
            Self::Attempt | Self::Count | Self::Browser | Self::Retired | Self::Poisoned => {
                ValueKind::Number(0, MAX_COUNT)
            }
            Self::ElapsedMs | Self::WaitedMs | Self::PeriodBoundaryAgeMs => {
                ValueKind::Number(0, MAX_ELAPSED_MS)
            }
            Self::Code => ValueKind::Number(MIN_CODE, MAX_CODE),
            Self::WidthPx | Self::HeightPx => ValueKind::Number(0, MAX_PIXELS),
            Self::Retry
            | Self::Exhausted
            | Self::Completed
            | Self::PhaseAvailable
            | Self::ProxyPresent
            | Self::LocalCancellationRequested
            | Self::RouteInactiveObserved
            | Self::ManifestStale
            | Self::Crashed
            | Self::Automatic
            | Self::Success
            | Self::TransportCancelled => ValueKind::Flag,
            Self::Peak
            | Self::PendingMain
            | Self::PendingRegion
            | Self::Admitted
            | Self::PolicyRefused
            | Self::InactiveRefused
            | Self::Errors
            | Self::Modules
            | Self::LastModule
            | Self::Periods
            | Self::DrmPeriods
            | Self::Adaptations
            | Self::Protections
            | Self::DefaultIdDeclarations
            | Self::Cenc
            | Self::Cbcs
            | Self::Other
            | Self::IntentRevision
            | Self::Suppression
            | Self::Rendered
            | Self::Run
            | Self::Segment
            | Self::Channels
            | Self::SampleRateHz
            | Self::ProgressCount
            | Self::Rendition
            | Self::ProviderSegments
            | Self::ProviderCached
            | Self::Retained
            | Self::CacheBodies
            | Self::Recorded
            | Self::RecordSkipped
            | Self::RecordFetchFailed
            | Self::RecordNotStored
            | Self::EvictedHorizon
            | Self::InFlight => ValueKind::Number(0, MAX_COUNT),
            Self::WindowMs
            | Self::Ms
            | Self::MaxMs
            | Self::LateMs
            | Self::SinceProgressMs
            | Self::RemainingMs
            | Self::AgeMs
            | Self::ClockAgeMs
            | Self::RenderAgeMs
            | Self::ProgressAgeMs => ValueKind::Number(0, MAX_ELAPSED_MS),
            Self::TotalMs => ValueKind::Number(0, MAX_TOTAL_MS),
            Self::DeltaMs
            | Self::MovementMs
            | Self::MovementAMs
            | Self::MovementBMs
            | Self::JumpMs
            | Self::ErrorMs
            | Self::DriftMs
            | Self::TargetMs
            | Self::AppliedMs
            | Self::AnchorErrorMs => ValueKind::Number(-MAX_ELAPSED_MS, MAX_ELAPSED_MS),
            Self::PositionMs
            | Self::DurationMs
            | Self::BufferedMs
            | Self::DefaultMs
            | Self::StartMs
            | Self::RetainedMs
            | Self::SpanMs
            | Self::BehindMs => ValueKind::Number(0, MAX_MEDIA_MS),
            Self::BitrateBps
            | Self::EstimateBps
            | Self::ASpeedPpm
            | Self::BSpeedPpm
            | Self::Bandwidth
            | Self::FirstSeq
            | Self::DiscSeq
            | Self::CacheBytes
            | Self::EvictedBytes => ValueKind::Number(0, MAX_RATE),
            Self::ErrorCode => ValueKind::Number(MIN_CODE, MAX_CODE),
            Self::CleanupConfirmed
            | Self::Early
            | Self::Selection
            | Self::RouteCurrent
            | Self::Budget
            | Self::Active
            | Self::Deadline
            | Self::Dynamic
            | Self::Ad
            | Self::Drm
            | Self::LiveClock
            | Self::Playing
            | Self::PlayWhenReady
            | Self::Pwr
            | Self::PlayingAd
            | Self::Seekable
            | Self::KeepsOffset
            | Self::KeptOffset
            | Self::Canceled
            | Self::Restored
            | Self::Desired
            | Self::Prepared
            | Self::Retrying
            | Self::TimingBusy
            | Self::Enabled
            | Self::Saved
            | Self::Available
            | Self::Sampled
            | Self::Callable
            | Self::Pinned
            | Self::Shrank => ValueKind::Flag,
            _ => ValueKind::Name,
        }
    }
}

/// A field's value as the host has it; [`diagnostic_line`] checks it against
/// its key.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DiagnosticValue {
    /// An enum-like name, `SCREAMING_SNAKE_CASE` or `camelCase`; written in
    /// `SCREAMING_SNAKE_CASE`, as Android writes an enum's name.
    Name {
        value: String,
    },
    Number {
        value: i64,
    },
    Flag {
        value: bool,
    },
}

/// One `key=value` field.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DiagnosticField {
    pub key: DiagnosticKey,
    pub value: DiagnosticValue,
}

/// What replaces a value that is not closed, or not of its key's kind.
const REDACTED: &str = "REDACTED";

const MAX_ORDINAL: i64 = 999;
const MAX_COUNT: i64 = 1_000_000;
/// One day.
const MAX_ELAPSED_MS: i64 = 86_400_000;
/// WebView's network errors are small negative numbers; Media3's codes and
/// HTTP statuses are positive.
const MIN_CODE: i64 = -999;
const MAX_CODE: i64 = 9_999_999;
const MAX_PIXELS: i64 = 100_000;
/// A counter's total: as many one-day times as its count allows.
const MAX_TOTAL_MS: i64 = MAX_COUNT * MAX_ELAPSED_MS;
/// Thirty days: a player's position, duration or buffered position.
const MAX_MEDIA_MS: i64 = 30 * MAX_ELAPSED_MS;
/// A bitrate, byte count, sequence number or speed in parts per million.
const MAX_RATE: i64 = 100_000_000_000;
/// Fields after this many are left out.
const MAX_FIELDS: usize = 16;
const MAX_NAME_LENGTH: usize = 40;
const MAX_NAME_WORDS: usize = 6;
const MAX_WORD_LENGTH: usize = 20;
const MAX_NAME_DIGITS: usize = 4;

/// The line for an event: `tag key=value …`, every value checked against its
/// key and anything else written `REDACTED`. At most 16 fields are written.
#[export]
pub fn diagnostic_line(tag: DiagnosticTag, fields: Vec<DiagnosticField>) -> String {
    let mut line = String::from(tag.name());
    push_fields(&mut line, &fields);
    line
}

/// The line for a named event (#1320): `tag EVENT key=value …`, as
/// Android's renewal lines write `TachiaiAbemaRenewal BROWSER_STALL
/// lateMs=…`. The event is checked as a name and written `REDACTED` when it
/// is not closed; the fields are checked as in [`diagnostic_line`], at most
/// 16 of them after the event.
#[export]
pub fn diagnostic_event_line(
    tag: DiagnosticTag,
    event: String,
    fields: Vec<DiagnosticField>,
) -> String {
    let mut line = String::from(tag.name());
    line.push(' ');
    line.push_str(&name(&event).unwrap_or_else(|| REDACTED.to_owned()));
    push_fields(&mut line, &fields);
    line
}

fn push_fields(line: &mut String, fields: &[DiagnosticField]) {
    for field in fields.iter().take(MAX_FIELDS) {
        line.push(' ');
        line.push_str(field.key.name());
        line.push('=');
        line.push_str(&value_text(field.key, &field.value));
    }
}

fn value_text(key: DiagnosticKey, value: &DiagnosticValue) -> String {
    let text = match (key.kind(), value) {
        (ValueKind::Name, DiagnosticValue::Name { value }) => name(value),
        (ValueKind::Number(min, max), DiagnosticValue::Number { value }) => {
            (min..=max).contains(value).then(|| value.to_string())
        }
        (ValueKind::Flag, DiagnosticValue::Flag { value }) => Some(value.to_string()),
        _ => None,
    };
    text.unwrap_or_else(|| REDACTED.to_owned())
}

/// An enum-like name in `SCREAMING_SNAKE_CASE`, or `None`.
///
/// Only short names of a few short words with few digits pass: a token, key,
/// hash or identifier is one long run of letters and digits, or (mixed case)
/// splits into many short words, and a URL, JWT, base64 or UUID holds
/// punctuation.
fn name(value: &str) -> Option<String> {
    let words = words(value)?;
    let digits = value.bytes().filter(u8::is_ascii_digit).count();
    let fits = !words.is_empty()
        && words.len() <= MAX_NAME_WORDS
        && words.iter().all(|word| word.len() <= MAX_WORD_LENGTH)
        && digits <= MAX_NAME_DIGITS;
    let joined = words.join("_");
    (fits && joined.len() <= MAX_NAME_LENGTH).then_some(joined)
}

/// The upper-case words of a `SCREAMING_SNAKE_CASE` or `camelCase` name that
/// starts with a letter, or `None` for any other shape.
fn words(value: &str) -> Option<Vec<String>> {
    let first = value.chars().next()?;
    if !first.is_ascii_alphabetic() || !value.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return None;
    }
    if first.is_ascii_uppercase() {
        // SCREAMING_SNAKE_CASE: no lower case, no empty word.
        if value.chars().any(|c| c.is_ascii_lowercase()) {
            return None;
        }
        let words: Vec<String> = value.split('_').map(str::to_owned).collect();
        return words.iter().all(|word| !word.is_empty()).then_some(words);
    }
    // camelCase: a new word at each upper-case letter.
    if value.contains('_') {
        return None;
    }
    let mut words = Vec::new();
    let mut word = String::new();
    for c in value.chars() {
        if c.is_ascii_uppercase() && !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
        word.push(c.to_ascii_uppercase());
    }
    words.push(word);
    Some(words)
}
