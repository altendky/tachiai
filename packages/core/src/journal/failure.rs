//! The failure journal (#757, #1380): a bounded, app-private record of each
//! run's first failure and the failures and blocked steps that followed it,
//! in closed vocabulary only. Android keeps it in
//! `no_backup/failure-diagnostics.tsv`; `scripts/failure-diagnostics.py`
//! validates a copy against this module's vocabulary.
//!
//! The journal's text is version 1 of Android's format, byte for byte, so
//! journals already on devices keep reading: a header line, then one
//! tab-separated row per record of 13 fields: timestamp, record, root and
//! session identifiers, stage, slot, relation, repeat count, thread,
//! category, causes (comma-separated), frames (`OWNER:METHOD:LINE`,
//! comma-separated) and feed failure reason (`NONE` for none). Every name is
//! written as the Kotlin enum's name (`ROUTE_CREATE`).
//!
//! No field holds a message, URL, host, class name, exception text or any
//! other free text: a record cannot carry a secret or frame-derived text.
//! The host maps its own errors onto [`FailureJournalCategory`] and its
//! stack frames through [`failure_journal_frames`], and does the file I/O.

use crate::export;
use crate::feed::{FeedFailureReason, MediaLoadFailure};
use crate::{
    AbemaAccountReadiness, ProviderStartupFailure, TransportExceptionKind, TransportFailure,
    TransportRecord,
};

/// The journal's first line.
const HEADER: &str = "tachiai-failure-diagnostics-v1";
const MAX_BYTES: usize = 64 * 1024;
const MAX_RECORDS: usize = 128;
/// A run whose first failure is older than this, before a new observation,
/// is dropped: seven days.
const RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1_000;
const MAX_CAUSES: usize = 4;
const MAX_FRAMES: usize = 8;
const MAX_COUNT: i32 = 65_535;
const MAX_LINE: i32 = 100_000;
/// Thirteen decimal digits: the year 2286.
const MAX_TIMESTAMP_MS: i64 = 9_999_999_999_999;
/// A capture reads at most this many errors of a cause chain, and at most
/// this many stack elements of each.
const MAX_STACK_ERRORS: usize = 5;
const MAX_STACK_FRAMES_PER_ERROR: usize = 64;
/// The most stack elements one capture passes: 64 for each of five errors.
const MAX_STACK_ELEMENTS: usize = MAX_STACK_ERRORS * MAX_STACK_FRAMES_PER_ERROR;

/// A closed enum's journal name, and its value from a name.
trait JournalName: Copy + PartialEq + 'static {
    const ALL: &'static [Self];
    fn name(self) -> &'static str;
    fn from_name(name: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|value| value.name() == name)
    }
    fn names() -> Vec<String> {
        Self::ALL
            .iter()
            .map(|value| value.name().to_owned())
            .collect()
    }
}

/// Each variant's journal name, in declaration order. The match in `name`
/// has no wildcard, so every variant must be listed.
macro_rules! journal_names {
    ($type:ident { $($variant:ident => $name:literal,)* }) => {
        impl JournalName for $type {
            const ALL: &'static [Self] = &[$(Self::$variant),*];
            fn name(self) -> &'static str {
                match self {
                    $(Self::$variant => $name,)*
                }
            }
        }
    };
}

/// Where a failure was observed: a closed step of the viewer, a feed, a route,
/// a provider or a player.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureJournalStage {
    ViewerOpen,
    ViewerBlocked,
    ViewerEndSession,
    ViewerDispose,
    FeedClose,
    PlaybackClose,
    AudioFocusClose,
    AudioFocusAcquire,
    AudioFocusRelease,
    SetupRead,
    SetupWrite,
    QualityRead,
    QualityWrite,
    RoutePreparation,
    RouteCancel,
    RouteCreate,
    RouteCreateRollback,
    RouteDisconnect,
    RouteCancelRequests,
    RouteConnectionPool,
    RouteExecutor,
    RouteBackendClose,
    WebRouteInstall,
    WebRouteClear,
    WebRouteClearTimeout,
    ProviderPrepare,
    ProviderPlayerCreate,
    ProviderRequestsClose,
    ProviderPlayerClose,
    ProviderExecutorClose,
    ProviderClose,
    PlayerCreate,
    PlayerError,
    PlayerRequestsClose,
    PlayerRelease,
    MediaRequest,
    MediaRequestClose,
    DrmClose,
    HelperClose,
    RouteBlocked,
    FeedConstruct,
    FeedPrepare,
    FeedPoll,
    FeedAuthorization,
    FeedFailure,
    ProviderSetupRead,
    StreamSettingsReset,
    QualitySettingsSave,
    OriginalPlayerPause,
    ViewerEnd,
    FeedCleanupUnconfirmed,
    RouteClearTimeout,
    RouteInstallTimeout,
    RouteClose,
    RouteCancelUnconfirmed,
    DisposingFeedFailed,
    CachedAbemaBundlePrepare,
    CachedAbemaSourcePrepare,
    CachedAbemaAccountPrepare,
    AbemaSourcePrepare,
    AbemaPlayerCreate,
    TwitchPrepare,
    TwitchPlayerCreate,
    BundleTransportClose,
    SourceRequestsClose,
    HelperStop,
    NativeHostClose,
    ScriptRegistrationRemove,
    WebviewStop,
    WebviewPause,
    WebviewDetach,
    WebviewDestroy,
    ResourcesClear,
    WorkerShutdown,
    TwitchPreparationClose,
    MediaRequestOpen,
    MediaRequestRead,
    MediaDisconnect,
    QualityRelease,
    BeforePlayerRelease,
    BundleDisconnect,
    DrmError,
    OpenvpnPrepare,
    OpenconnectPrepare,
    RecoveryRestart,
    ConfiguredSourcesRead,
    ConfiguredSourcesWrite,
    CatalogLoad,
    CatalogClose,
    CatalogAuthRequest,
    CatalogAuthStorage,
    CatalogAuthOwner,
    CatalogAuthCleanup,
    MediaRequestSetup,
    MediaConnectionOpen,
    MediaResponseOpen,
    MediaResponsePolicy,
    MediaInputOpen,
    StartupStatusIgnored,
    CachedAbemaResourceRefused,
    CachedAbemaConnectionRefused,
    CachedAbemaRendererGone,
    CachedAbemaCleanup,
}

journal_names!(FailureJournalStage {
    ViewerOpen => "VIEWER_OPEN",
    ViewerBlocked => "VIEWER_BLOCKED",
    ViewerEndSession => "VIEWER_END_SESSION",
    ViewerDispose => "VIEWER_DISPOSE",
    FeedClose => "FEED_CLOSE",
    PlaybackClose => "PLAYBACK_CLOSE",
    AudioFocusClose => "AUDIO_FOCUS_CLOSE",
    AudioFocusAcquire => "AUDIO_FOCUS_ACQUIRE",
    AudioFocusRelease => "AUDIO_FOCUS_RELEASE",
    SetupRead => "SETUP_READ",
    SetupWrite => "SETUP_WRITE",
    QualityRead => "QUALITY_READ",
    QualityWrite => "QUALITY_WRITE",
    RoutePreparation => "ROUTE_PREPARATION",
    RouteCancel => "ROUTE_CANCEL",
    RouteCreate => "ROUTE_CREATE",
    RouteCreateRollback => "ROUTE_CREATE_ROLLBACK",
    RouteDisconnect => "ROUTE_DISCONNECT",
    RouteCancelRequests => "ROUTE_CANCEL_REQUESTS",
    RouteConnectionPool => "ROUTE_CONNECTION_POOL",
    RouteExecutor => "ROUTE_EXECUTOR",
    RouteBackendClose => "ROUTE_BACKEND_CLOSE",
    WebRouteInstall => "WEB_ROUTE_INSTALL",
    WebRouteClear => "WEB_ROUTE_CLEAR",
    WebRouteClearTimeout => "WEB_ROUTE_CLEAR_TIMEOUT",
    ProviderPrepare => "PROVIDER_PREPARE",
    ProviderPlayerCreate => "PROVIDER_PLAYER_CREATE",
    ProviderRequestsClose => "PROVIDER_REQUESTS_CLOSE",
    ProviderPlayerClose => "PROVIDER_PLAYER_CLOSE",
    ProviderExecutorClose => "PROVIDER_EXECUTOR_CLOSE",
    ProviderClose => "PROVIDER_CLOSE",
    PlayerCreate => "PLAYER_CREATE",
    PlayerError => "PLAYER_ERROR",
    PlayerRequestsClose => "PLAYER_REQUESTS_CLOSE",
    PlayerRelease => "PLAYER_RELEASE",
    MediaRequest => "MEDIA_REQUEST",
    MediaRequestClose => "MEDIA_REQUEST_CLOSE",
    DrmClose => "DRM_CLOSE",
    HelperClose => "HELPER_CLOSE",
    RouteBlocked => "ROUTE_BLOCKED",
    FeedConstruct => "FEED_CONSTRUCT",
    FeedPrepare => "FEED_PREPARE",
    FeedPoll => "FEED_POLL",
    FeedAuthorization => "FEED_AUTHORIZATION",
    FeedFailure => "FEED_FAILURE",
    ProviderSetupRead => "PROVIDER_SETUP_READ",
    StreamSettingsReset => "STREAM_SETTINGS_RESET",
    QualitySettingsSave => "QUALITY_SETTINGS_SAVE",
    OriginalPlayerPause => "ORIGINAL_PLAYER_PAUSE",
    ViewerEnd => "VIEWER_END",
    FeedCleanupUnconfirmed => "FEED_CLEANUP_UNCONFIRMED",
    RouteClearTimeout => "ROUTE_CLEAR_TIMEOUT",
    RouteInstallTimeout => "ROUTE_INSTALL_TIMEOUT",
    RouteClose => "ROUTE_CLOSE",
    RouteCancelUnconfirmed => "ROUTE_CANCEL_UNCONFIRMED",
    DisposingFeedFailed => "DISPOSING_FEED_FAILED",
    CachedAbemaBundlePrepare => "CACHED_ABEMA_BUNDLE_PREPARE",
    CachedAbemaSourcePrepare => "CACHED_ABEMA_SOURCE_PREPARE",
    CachedAbemaAccountPrepare => "CACHED_ABEMA_ACCOUNT_PREPARE",
    AbemaSourcePrepare => "ABEMA_SOURCE_PREPARE",
    AbemaPlayerCreate => "ABEMA_PLAYER_CREATE",
    TwitchPrepare => "TWITCH_PREPARE",
    TwitchPlayerCreate => "TWITCH_PLAYER_CREATE",
    BundleTransportClose => "BUNDLE_TRANSPORT_CLOSE",
    SourceRequestsClose => "SOURCE_REQUESTS_CLOSE",
    HelperStop => "HELPER_STOP",
    NativeHostClose => "NATIVE_HOST_CLOSE",
    ScriptRegistrationRemove => "SCRIPT_REGISTRATION_REMOVE",
    WebviewStop => "WEBVIEW_STOP",
    WebviewPause => "WEBVIEW_PAUSE",
    WebviewDetach => "WEBVIEW_DETACH",
    WebviewDestroy => "WEBVIEW_DESTROY",
    ResourcesClear => "RESOURCES_CLEAR",
    WorkerShutdown => "WORKER_SHUTDOWN",
    TwitchPreparationClose => "TWITCH_PREPARATION_CLOSE",
    MediaRequestOpen => "MEDIA_REQUEST_OPEN",
    MediaRequestRead => "MEDIA_REQUEST_READ",
    MediaDisconnect => "MEDIA_DISCONNECT",
    QualityRelease => "QUALITY_RELEASE",
    BeforePlayerRelease => "BEFORE_PLAYER_RELEASE",
    BundleDisconnect => "BUNDLE_DISCONNECT",
    DrmError => "DRM_ERROR",
    OpenvpnPrepare => "OPENVPN_PREPARE",
    OpenconnectPrepare => "OPENCONNECT_PREPARE",
    RecoveryRestart => "RECOVERY_RESTART",
    ConfiguredSourcesRead => "CONFIGURED_SOURCES_READ",
    ConfiguredSourcesWrite => "CONFIGURED_SOURCES_WRITE",
    CatalogLoad => "CATALOG_LOAD",
    CatalogClose => "CATALOG_CLOSE",
    CatalogAuthRequest => "CATALOG_AUTH_REQUEST",
    CatalogAuthStorage => "CATALOG_AUTH_STORAGE",
    CatalogAuthOwner => "CATALOG_AUTH_OWNER",
    CatalogAuthCleanup => "CATALOG_AUTH_CLEANUP",
    MediaRequestSetup => "MEDIA_REQUEST_SETUP",
    MediaConnectionOpen => "MEDIA_CONNECTION_OPEN",
    MediaResponseOpen => "MEDIA_RESPONSE_OPEN",
    MediaResponsePolicy => "MEDIA_RESPONSE_POLICY",
    MediaInputOpen => "MEDIA_INPUT_OPEN",
    StartupStatusIgnored => "STARTUP_STATUS_IGNORED",
    CachedAbemaResourceRefused => "CACHED_ABEMA_RESOURCE_REFUSED",
    CachedAbemaConnectionRefused => "CACHED_ABEMA_CONNECTION_REFUSED",
    CachedAbemaRendererGone => "CACHED_ABEMA_RENDERER_GONE",
    CachedAbemaCleanup => "CACHED_ABEMA_CLEANUP",
});

/// The viewer slot a failure belongs to, or `None` for the viewer itself.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureJournalSlot {
    None,
    A,
    B,
}

journal_names!(FailureJournalSlot {
    None => "NONE",
    A => "A",
    B => "B",
});

/// The thread that observed a failure.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureJournalThread {
    Main,
    Worker,
}

journal_names!(FailureJournalThread {
    Main => "MAIN",
    Worker => "WORKER",
});

/// How a record relates to its run: the run's first failure, a later one, or
/// a blocked step. `Secondary` is chronological association with a run, not
/// inferred causality.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureJournalRelation {
    First,
    Secondary,
    Blocked,
}

journal_names!(FailureJournalRelation {
    First => "FIRST",
    Secondary => "SECONDARY",
    Blocked => "BLOCKED",
});

/// A failure's closed category: a typed app or provider failure, or the kind
/// of a platform exception. Never an exception's message or class name.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureJournalCategory {
    AbemaRendererCrashed,
    AbemaRendererKilled,
    AbemaBootstrapPolicy,
    AbemaBootstrapClosed,
    AbemaBootstrapSuperseded,
    AbemaBootstrapOwnerInactive,
    AbemaBootstrapBudgetInactive,
    AbemaBootstrapDeadline,
    AbemaBootstrapSelection,
    AbemaBootstrapRoute,
    AbemaBootstrapAccount,
    AbemaBootstrapAvailability,
    AbemaBootstrapPremium,
    AbemaBootstrapChase,
    None,
    NetworkOnMainThread,
    Io,
    IllegalState,
    IllegalArgument,
    Security,
    Cancelled,
    Other,
    AbemaChannelInvalidResponse,
    AbemaChannelResponseLimit,
    AbemaChannelPolicyRefused,
    AbemaChannelCookieHandlerRefused,
    AbemaChannelCancelled,
    AbemaChannelTimeLimitReached,
    AbemaChannelNetworkFailed,
    AbemaChannelCleanupFailed,
    TwitchCatalogAuthInvalidResponse,
    TwitchCatalogAuthRejected,
    TwitchCatalogAuthClientMismatch,
    TwitchCatalogAuthUserMismatch,
    TwitchCatalogAuthScopeMismatch,
    TwitchCatalogAuthExpired,
    TwitchCatalogAuthNetwork,
    TwitchHelixInvalidInput,
    TwitchHelixInvalidResponse,
    TwitchCatalogNetworkDns,
    TwitchCatalogNetworkTimeout,
    TwitchCatalogNetworkTls,
    TwitchCatalogNetworkConnection,
    TwitchCatalogNetworkInterrupted,
    TwitchCatalogNetworkBudget,
    TwitchCatalogNetworkBackground,
    TwitchCatalogNetworkIo,
    TwitchCatalogStoreStorage,
    TwitchCatalogStoreInvalidRecord,
    TwitchCatalogStoreClientMismatch,
    AbemaCachedTimerExpired,
    AbemaCachedOwnedCancelled,
    AbemaCachedFetchRejectedBeforeHttp,
    AbemaCachedHttpRefused,
    AbemaCachedResponseValidationRefused,
    AbemaCachedUnknown,
    AbemaAccountRefused,
    AbemaAccountNotVerified,
    AbemaAccountTemporary,
    AbemaAccountTimeLimitReached,
    AbemaAccountExpired,
    AbemaAccountCancelled,
    AbemaAccountCleanupFailed,
    AbemaAccountStorageFailed,
    AbemaReadinessFailure,
    AbemaReadinessTemporaryFailure,
    AbemaReadinessCleanupUnconfirmed,
    AbemaReadinessInteractionRequired,
    AbemaReadinessStorageFailure,
    TransportDns,
    TransportConnect,
    TransportTimeout,
    TransportTls,
    TransportCancelled,
    TransportUnknown,
    TransportRouteRefused,
    MediaRequestDeadline,
    MediaRequestAdmissionRefused,
    MediaPlaybackInactive,
    MediaHttpRejected,
    MediaRangeNotHonored,
    MediaResponseLimit,
    PlayerReleaseTimeout,
    CachedCleanupTransportReceipt,
    CachedCleanupBundleDisconnect,
    CachedCleanupBundleClose,
    CachedCleanupSlotProfileRead,
    CachedCleanupSlotProfileFinal,
    CachedCleanupSlotProfileCancelRejected,
    CachedCleanupSourceDisconnect,
    CachedCleanupSourceClose,
    CachedCleanupNativeReceipt,
    CachedCleanupNativeDispatch,
    CachedCleanupTransportCancel,
    CachedCleanupTransportCancelRejected,
    CachedCleanupTransportClose,
    CachedCleanupTransportCloseRejected,
    CachedCleanupHelperDispatch,
    CachedCleanupHelperDestroy,
    CachedCleanupAccountClient,
    CachedCleanupAccountCleanupRejected,
    CachedCleanupFinishStage,
    ViewerCleanupCancelPreparation,
    ViewerCleanupPreparationUnconfirmed,
    ViewerCleanupFeedClose,
    ViewerCleanupFeedKnownFailed,
    ViewerCleanupFeedUnconfirmed,
    ViewerCleanupHelperDestroy,
    ViewerCleanupHelperUnconfirmed,
    ViewerCleanupRouteRetire,
    ViewerCleanupRouteClose,
    ViewerCleanupProxyClear,
    ViewerCleanupTimeout,
    StartupTransport,
    StartupConfigurationUnavailable,
    StartupChoiceRequired,
    StartupAuthentication,
    StartupEntitlement,
    StartupDrm,
    StartupTls,
    StartupRegion,
    StartupHttp,
    StartupRateLimited,
    StartupMalformed,
    StartupUnknown,
    StartupCancelled,
    StartupDeadline,
    StartupRevoked,
    StartupCleanupUnconfirmed,
    TwitchPlaybackForbidden,
}

journal_names!(FailureJournalCategory {
    AbemaRendererCrashed => "ABEMA_RENDERER_CRASHED",
    AbemaRendererKilled => "ABEMA_RENDERER_KILLED",
    AbemaBootstrapPolicy => "ABEMA_BOOTSTRAP_POLICY",
    AbemaBootstrapClosed => "ABEMA_BOOTSTRAP_CLOSED",
    AbemaBootstrapSuperseded => "ABEMA_BOOTSTRAP_SUPERSEDED",
    AbemaBootstrapOwnerInactive => "ABEMA_BOOTSTRAP_OWNER_INACTIVE",
    AbemaBootstrapBudgetInactive => "ABEMA_BOOTSTRAP_BUDGET_INACTIVE",
    AbemaBootstrapDeadline => "ABEMA_BOOTSTRAP_DEADLINE",
    AbemaBootstrapSelection => "ABEMA_BOOTSTRAP_SELECTION",
    AbemaBootstrapRoute => "ABEMA_BOOTSTRAP_ROUTE",
    AbemaBootstrapAccount => "ABEMA_BOOTSTRAP_ACCOUNT",
    AbemaBootstrapAvailability => "ABEMA_BOOTSTRAP_AVAILABILITY",
    AbemaBootstrapPremium => "ABEMA_BOOTSTRAP_PREMIUM",
    AbemaBootstrapChase => "ABEMA_BOOTSTRAP_CHASE",
    None => "NONE",
    NetworkOnMainThread => "NETWORK_ON_MAIN_THREAD",
    Io => "IO",
    IllegalState => "ILLEGAL_STATE",
    IllegalArgument => "ILLEGAL_ARGUMENT",
    Security => "SECURITY",
    Cancelled => "CANCELLED",
    Other => "OTHER",
    AbemaChannelInvalidResponse => "ABEMA_CHANNEL_INVALID_RESPONSE",
    AbemaChannelResponseLimit => "ABEMA_CHANNEL_RESPONSE_LIMIT",
    AbemaChannelPolicyRefused => "ABEMA_CHANNEL_POLICY_REFUSED",
    AbemaChannelCookieHandlerRefused => "ABEMA_CHANNEL_COOKIE_HANDLER_REFUSED",
    AbemaChannelCancelled => "ABEMA_CHANNEL_CANCELLED",
    AbemaChannelTimeLimitReached => "ABEMA_CHANNEL_TIME_LIMIT_REACHED",
    AbemaChannelNetworkFailed => "ABEMA_CHANNEL_NETWORK_FAILED",
    AbemaChannelCleanupFailed => "ABEMA_CHANNEL_CLEANUP_FAILED",
    TwitchCatalogAuthInvalidResponse => "TWITCH_CATALOG_AUTH_INVALID_RESPONSE",
    TwitchCatalogAuthRejected => "TWITCH_CATALOG_AUTH_REJECTED",
    TwitchCatalogAuthClientMismatch => "TWITCH_CATALOG_AUTH_CLIENT_MISMATCH",
    TwitchCatalogAuthUserMismatch => "TWITCH_CATALOG_AUTH_USER_MISMATCH",
    TwitchCatalogAuthScopeMismatch => "TWITCH_CATALOG_AUTH_SCOPE_MISMATCH",
    TwitchCatalogAuthExpired => "TWITCH_CATALOG_AUTH_EXPIRED",
    TwitchCatalogAuthNetwork => "TWITCH_CATALOG_AUTH_NETWORK",
    TwitchHelixInvalidInput => "TWITCH_HELIX_INVALID_INPUT",
    TwitchHelixInvalidResponse => "TWITCH_HELIX_INVALID_RESPONSE",
    TwitchCatalogNetworkDns => "TWITCH_CATALOG_NETWORK_DNS",
    TwitchCatalogNetworkTimeout => "TWITCH_CATALOG_NETWORK_TIMEOUT",
    TwitchCatalogNetworkTls => "TWITCH_CATALOG_NETWORK_TLS", // gitleaks:allow closed enum name, not a token
    TwitchCatalogNetworkConnection => "TWITCH_CATALOG_NETWORK_CONNECTION",
    TwitchCatalogNetworkInterrupted => "TWITCH_CATALOG_NETWORK_INTERRUPTED",
    TwitchCatalogNetworkBudget => "TWITCH_CATALOG_NETWORK_BUDGET",
    TwitchCatalogNetworkBackground => "TWITCH_CATALOG_NETWORK_BACKGROUND",
    TwitchCatalogNetworkIo => "TWITCH_CATALOG_NETWORK_IO",
    TwitchCatalogStoreStorage => "TWITCH_CATALOG_STORE_STORAGE",
    TwitchCatalogStoreInvalidRecord => "TWITCH_CATALOG_STORE_INVALID_RECORD",
    TwitchCatalogStoreClientMismatch => "TWITCH_CATALOG_STORE_CLIENT_MISMATCH",
    AbemaCachedTimerExpired => "ABEMA_CACHED_TIMER_EXPIRED",
    AbemaCachedOwnedCancelled => "ABEMA_CACHED_OWNED_CANCELLED",
    AbemaCachedFetchRejectedBeforeHttp => "ABEMA_CACHED_FETCH_REJECTED_BEFORE_HTTP",
    AbemaCachedHttpRefused => "ABEMA_CACHED_HTTP_REFUSED",
    AbemaCachedResponseValidationRefused => "ABEMA_CACHED_RESPONSE_VALIDATION_REFUSED",
    AbemaCachedUnknown => "ABEMA_CACHED_UNKNOWN",
    AbemaAccountRefused => "ABEMA_ACCOUNT_REFUSED",
    AbemaAccountNotVerified => "ABEMA_ACCOUNT_NOT_VERIFIED",
    AbemaAccountTemporary => "ABEMA_ACCOUNT_TEMPORARY",
    AbemaAccountTimeLimitReached => "ABEMA_ACCOUNT_TIME_LIMIT_REACHED",
    AbemaAccountExpired => "ABEMA_ACCOUNT_EXPIRED",
    AbemaAccountCancelled => "ABEMA_ACCOUNT_CANCELLED",
    AbemaAccountCleanupFailed => "ABEMA_ACCOUNT_CLEANUP_FAILED",
    AbemaAccountStorageFailed => "ABEMA_ACCOUNT_STORAGE_FAILED",
    AbemaReadinessFailure => "ABEMA_READINESS_FAILURE",
    AbemaReadinessTemporaryFailure => "ABEMA_READINESS_TEMPORARY_FAILURE",
    AbemaReadinessCleanupUnconfirmed => "ABEMA_READINESS_CLEANUP_UNCONFIRMED",
    AbemaReadinessInteractionRequired => "ABEMA_READINESS_INTERACTION_REQUIRED",
    AbemaReadinessStorageFailure => "ABEMA_READINESS_STORAGE_FAILURE",
    TransportDns => "TRANSPORT_DNS",
    TransportConnect => "TRANSPORT_CONNECT",
    TransportTimeout => "TRANSPORT_TIMEOUT",
    TransportTls => "TRANSPORT_TLS",
    TransportCancelled => "TRANSPORT_CANCELLED",
    TransportUnknown => "TRANSPORT_UNKNOWN",
    TransportRouteRefused => "TRANSPORT_ROUTE_REFUSED",
    MediaRequestDeadline => "MEDIA_REQUEST_DEADLINE",
    MediaRequestAdmissionRefused => "MEDIA_REQUEST_ADMISSION_REFUSED",
    MediaPlaybackInactive => "MEDIA_PLAYBACK_INACTIVE",
    MediaHttpRejected => "MEDIA_HTTP_REJECTED",
    MediaRangeNotHonored => "MEDIA_RANGE_NOT_HONORED",
    MediaResponseLimit => "MEDIA_RESPONSE_LIMIT",
    PlayerReleaseTimeout => "PLAYER_RELEASE_TIMEOUT",
    CachedCleanupTransportReceipt => "CACHED_CLEANUP_TRANSPORT_RECEIPT",
    CachedCleanupBundleDisconnect => "CACHED_CLEANUP_BUNDLE_DISCONNECT",
    CachedCleanupBundleClose => "CACHED_CLEANUP_BUNDLE_CLOSE",
    CachedCleanupSlotProfileRead => "CACHED_CLEANUP_SLOT_PROFILE_READ",
    CachedCleanupSlotProfileFinal => "CACHED_CLEANUP_SLOT_PROFILE_FINAL",
    CachedCleanupSlotProfileCancelRejected => "CACHED_CLEANUP_SLOT_PROFILE_CANCEL_REJECTED",
    CachedCleanupSourceDisconnect => "CACHED_CLEANUP_SOURCE_DISCONNECT",
    CachedCleanupSourceClose => "CACHED_CLEANUP_SOURCE_CLOSE",
    CachedCleanupNativeReceipt => "CACHED_CLEANUP_NATIVE_RECEIPT",
    CachedCleanupNativeDispatch => "CACHED_CLEANUP_NATIVE_DISPATCH",
    CachedCleanupTransportCancel => "CACHED_CLEANUP_TRANSPORT_CANCEL",
    CachedCleanupTransportCancelRejected => "CACHED_CLEANUP_TRANSPORT_CANCEL_REJECTED",
    CachedCleanupTransportClose => "CACHED_CLEANUP_TRANSPORT_CLOSE",
    CachedCleanupTransportCloseRejected => "CACHED_CLEANUP_TRANSPORT_CLOSE_REJECTED",
    CachedCleanupHelperDispatch => "CACHED_CLEANUP_HELPER_DISPATCH",
    CachedCleanupHelperDestroy => "CACHED_CLEANUP_HELPER_DESTROY",
    CachedCleanupAccountClient => "CACHED_CLEANUP_ACCOUNT_CLIENT",
    CachedCleanupAccountCleanupRejected => "CACHED_CLEANUP_ACCOUNT_CLEANUP_REJECTED",
    CachedCleanupFinishStage => "CACHED_CLEANUP_FINISH_STAGE",
    ViewerCleanupCancelPreparation => "VIEWER_CLEANUP_CANCEL_PREPARATION",
    ViewerCleanupPreparationUnconfirmed => "VIEWER_CLEANUP_PREPARATION_UNCONFIRMED",
    ViewerCleanupFeedClose => "VIEWER_CLEANUP_FEED_CLOSE",
    ViewerCleanupFeedKnownFailed => "VIEWER_CLEANUP_FEED_KNOWN_FAILED",
    ViewerCleanupFeedUnconfirmed => "VIEWER_CLEANUP_FEED_UNCONFIRMED",
    ViewerCleanupHelperDestroy => "VIEWER_CLEANUP_HELPER_DESTROY",
    ViewerCleanupHelperUnconfirmed => "VIEWER_CLEANUP_HELPER_UNCONFIRMED",
    ViewerCleanupRouteRetire => "VIEWER_CLEANUP_ROUTE_RETIRE",
    ViewerCleanupRouteClose => "VIEWER_CLEANUP_ROUTE_CLOSE",
    ViewerCleanupProxyClear => "VIEWER_CLEANUP_PROXY_CLEAR",
    ViewerCleanupTimeout => "VIEWER_CLEANUP_TIMEOUT",
    StartupTransport => "STARTUP_TRANSPORT",
    StartupConfigurationUnavailable => "STARTUP_CONFIGURATION_UNAVAILABLE",
    StartupChoiceRequired => "STARTUP_CHOICE_REQUIRED",
    StartupAuthentication => "STARTUP_AUTHENTICATION",
    StartupEntitlement => "STARTUP_ENTITLEMENT",
    StartupDrm => "STARTUP_DRM",
    StartupTls => "STARTUP_TLS",
    StartupRegion => "STARTUP_REGION",
    StartupHttp => "STARTUP_HTTP",
    StartupRateLimited => "STARTUP_RATE_LIMITED",
    StartupMalformed => "STARTUP_MALFORMED",
    StartupUnknown => "STARTUP_UNKNOWN",
    StartupCancelled => "STARTUP_CANCELLED",
    StartupDeadline => "STARTUP_DEADLINE",
    StartupRevoked => "STARTUP_REVOKED",
    StartupCleanupUnconfirmed => "STARTUP_CLEANUP_UNCONFIRMED",
    TwitchPlaybackForbidden => "TWITCH_PLAYBACK_FORBIDDEN",
});

/// An app class a stack frame may name, from a closed allowlist (Android's
/// classes: [`failure_journal_frames`] matches them by name).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureJournalOwner {
    PrototypeActivity,
    CachedPrototypeActivity,
    NativePairViewer,
    CachedAbema,
    Abema,
    Twitch,
    RouteSession,
    RoutePreparation,
    WebRoute,
    OpenvpnRoute,
    OpenconnectRoute,
    RoutedHttps,
    NativePlayer,
    MediaRequests,
    MediaSource,
    NativeMixedPair,
    NativeReplayPair,
    Playback,
    AudioGroup,
    TwitchPreparation,
    AbemaPreparation,
    NativeDashPlayer,
    BundleHttp,
}

journal_names!(FailureJournalOwner {
    PrototypeActivity => "PROTOTYPE_ACTIVITY",
    CachedPrototypeActivity => "CACHED_PROTOTYPE_ACTIVITY",
    NativePairViewer => "NATIVE_PAIR_VIEWER",
    CachedAbema => "CACHED_ABEMA",
    Abema => "ABEMA",
    Twitch => "TWITCH",
    RouteSession => "ROUTE_SESSION",
    RoutePreparation => "ROUTE_PREPARATION",
    WebRoute => "WEB_ROUTE",
    OpenvpnRoute => "OPENVPN_ROUTE",
    OpenconnectRoute => "OPENCONNECT_ROUTE",
    RoutedHttps => "ROUTED_HTTPS",
    NativePlayer => "NATIVE_PLAYER",
    MediaRequests => "MEDIA_REQUESTS",
    MediaSource => "MEDIA_SOURCE",
    NativeMixedPair => "NATIVE_MIXED_PAIR",
    NativeReplayPair => "NATIVE_REPLAY_PAIR",
    Playback => "PLAYBACK",
    AudioGroup => "AUDIO_GROUP",
    TwitchPreparation => "TWITCH_PREPARATION",
    AbemaPreparation => "ABEMA_PREPARATION",
    NativeDashPlayer => "NATIVE_DASH_PLAYER",
    BundleHttp => "BUNDLE_HTTP",
});

/// A method a stack frame may name, from a closed allowlist.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureJournalMethod {
    Close,
    Dispose,
    Prepare,
    Create,
    Cancel,
    Disconnect,
    Open,
    Read,
    Start,
    Stop,
    Run,
    Invoke,
    Resolve,
    EndSession,
    ReleaseRoutes,
    CloseRoutes,
    CancelRoutePreparation,
    FailFeed,
    Install,
    Clear,
    RecordCleanupFailure,
    OnCancel,
    Release,
    Acquire,
    OnPlayerError,
    OnStop,
    OnDestroy,
    ConnectionResponse,
    Finish,
    CreateNative,
    PrepareNative,
    Watch,
}

journal_names!(FailureJournalMethod {
    Close => "CLOSE",
    Dispose => "DISPOSE",
    Prepare => "PREPARE",
    Create => "CREATE",
    Cancel => "CANCEL",
    Disconnect => "DISCONNECT",
    Open => "OPEN",
    Read => "READ",
    Start => "START",
    Stop => "STOP",
    Run => "RUN",
    Invoke => "INVOKE",
    Resolve => "RESOLVE",
    EndSession => "END_SESSION",
    ReleaseRoutes => "RELEASE_ROUTES",
    CloseRoutes => "CLOSE_ROUTES",
    CancelRoutePreparation => "CANCEL_ROUTE_PREPARATION",
    FailFeed => "FAIL_FEED",
    Install => "INSTALL",
    Clear => "CLEAR",
    RecordCleanupFailure => "RECORD_CLEANUP_FAILURE",
    OnCancel => "ON_CANCEL",
    Release => "RELEASE",
    Acquire => "ACQUIRE",
    OnPlayerError => "ON_PLAYER_ERROR",
    OnStop => "ON_STOP",
    OnDestroy => "ON_DESTROY",
    ConnectionResponse => "CONNECTION_RESPONSE",
    Finish => "FINISH",
    CreateNative => "CREATE_NATIVE",
    PrepareNative => "PREPARE_NATIVE",
    Watch => "WATCH",
});

impl FailureJournalOwner {
    /// The Android class whose frames this owner names.
    fn class_name(self) -> &'static str {
        match self {
            Self::PrototypeActivity => "net.fstab.tachiai.feature.presentation.PrototypeActivity",
            Self::CachedPrototypeActivity => {
                "net.fstab.tachiai.feature.presentation.CachedPrototypeActivity"
            }
            Self::NativePairViewer => "net.fstab.tachiai.feature.presentation.NativePairViewer",
            Self::CachedAbema => "net.fstab.tachiai.provider.abema.CachedPrototypeAbemaSession",
            Self::Abema => "net.fstab.tachiai.provider.abema.PrototypeAbemaSession",
            Self::Twitch => "net.fstab.tachiai.provider.twitch.PrototypeTwitchSession",
            Self::RouteSession => "net.fstab.tachiai.platform.network.RouteSession",
            Self::RoutePreparation => "net.fstab.tachiai.platform.network.RoutePreparation",
            Self::WebRoute => "net.fstab.tachiai.platform.network.AbemaWebViewRoute",
            Self::OpenvpnRoute => "net.fstab.tachiai.platform.network.OpenVpnRouteProtocol",
            Self::OpenconnectRoute => "net.fstab.tachiai.platform.network.OpenConnectRouteProtocol",
            Self::RoutedHttps => "net.fstab.tachiai.platform.network.RoutedHttpsConnection",
            Self::NativePlayer => "net.fstab.tachiai.platform.media.BoundedNativePlayer",
            Self::MediaRequests => "net.fstab.tachiai.platform.media.BoundedMediaRequests",
            Self::MediaSource => "net.fstab.tachiai.platform.media.BoundedMediaDataSource",
            Self::NativeMixedPair => "net.fstab.tachiai.platform.media.NativeMixedPair",
            Self::NativeReplayPair => "net.fstab.tachiai.platform.media.NativeReplayPair",
            Self::Playback => "net.fstab.tachiai.platform.media.PrototypePlaybackController",
            Self::AudioGroup => "net.fstab.tachiai.platform.media.NativePlaybackAudioGroup",
            Self::TwitchPreparation => {
                "net.fstab.tachiai.provider.twitch.NativePairTwitchPreparation"
            }
            Self::AbemaPreparation => "net.fstab.tachiai.provider.abema.NativePairAbemaPreparation",
            Self::NativeDashPlayer => "net.fstab.tachiai.platform.media.BoundedNativeDashPlayer",
            Self::BundleHttp => "net.fstab.tachiai.provider.abema.AbemaPublicBundleHttp",
        }
    }
}

impl FailureJournalMethod {
    /// The method name whose frames this method names.
    fn method_name(self) -> &'static str {
        match self {
            Self::Close => "close",
            Self::Dispose => "dispose",
            Self::Prepare => "prepare",
            Self::Create => "create",
            Self::Cancel => "cancel",
            Self::Disconnect => "disconnect",
            Self::Open => "open",
            Self::Read => "read",
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Run => "run",
            Self::Invoke => "invoke",
            Self::Resolve => "resolve",
            Self::EndSession => "endSession",
            Self::ReleaseRoutes => "releaseRoutes",
            Self::CloseRoutes => "closeRoutesAsync",
            Self::CancelRoutePreparation => "cancelRoutePreparation",
            Self::FailFeed => "failFeed",
            Self::Install => "install",
            Self::Clear => "clear",
            Self::RecordCleanupFailure => "recordCleanupFailure",
            Self::OnCancel => "onCancel",
            Self::Release => "release",
            Self::Acquire => "acquire",
            Self::OnPlayerError => "onPlayerError",
            Self::OnStop => "onStop",
            Self::OnDestroy => "onDestroy",
            Self::ConnectionResponse => "getResponseCode",
            Self::Finish => "finish",
            Self::CreateNative => "createNative",
            Self::PrepareNative => "prepareNative",
            Self::Watch => "watch",
        }
    }
}

/// One stack frame in closed vocabulary: an allowlisted class and method,
/// and its line (0 to 100 000).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FailureJournalFrame {
    pub owner: FailureJournalOwner,
    pub method: FailureJournalMethod,
    pub line: i32,
}

/// A failure's closed projection (Android's `SafeFailure`): its category,
/// the categories of at most 4 causes and at most 8 frames.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FailureJournalFailure {
    pub category: FailureJournalCategory,
    pub causes: Vec<FailureJournalCategory>,
    pub frames: Vec<FailureJournalFrame>,
}

/// One observation a reporter hands the journal.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FailureJournalObservation {
    /// Milliseconds since the epoch, 0 to 9 999 999 999 999.
    pub timestamp_ms: i64,
    /// The run's identifier: 32 lowercase hexadecimal digits.
    pub session_id: String,
    pub stage: FailureJournalStage,
    pub slot: FailureJournalSlot,
    pub thread: FailureJournalThread,
    /// A blocked step rather than a failure; its failure is `None` with no
    /// causes or frames, and it has no reason.
    pub blocked: bool,
    pub failure: FailureJournalFailure,
    pub reason: Option<FeedFailureReason>,
}

/// One journal record.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FailureJournalRecord {
    pub timestamp_ms: i64,
    /// 32 lowercase hexadecimal digits, unique in the journal.
    pub record_id: String,
    /// The record of its run's first failure; its own for that record.
    pub root_id: String,
    pub session_id: String,
    pub stage: FailureJournalStage,
    pub slot: FailureJournalSlot,
    pub relation: FailureJournalRelation,
    /// How many identical observations it stands for, 1 to 65 535.
    pub count: i32,
    pub thread: FailureJournalThread,
    pub failure: FailureJournalFailure,
    pub reason: Option<FeedFailureReason>,
}

/// One stack element as the host has it, for [`failure_journal_frames`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FailureJournalStackElement {
    /// The element's class name; an inner class (`Outer$Inner`) counts as
    /// its outer class.
    pub class_name: String,
    pub method_name: String,
    /// The element's line; negative when unknown.
    pub line: i32,
}

/// Why a journal or a record was refused. It never carries the input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureJournalError {
    /// Not a valid version 1 journal, or a record or observation outside
    /// its bounds or vocabulary.
    Invalid,
}

/// The journal's bounds.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FailureJournalLimits {
    pub bytes: i32,
    pub records: i32,
    pub retention_ms: i64,
    pub causes: i32,
    pub frames: i32,
    pub count: i32,
    pub line: i32,
    pub timestamp_ms: i64,
    /// A capture reads at most this many errors of a cause chain, and at
    /// most `stack_frames_per_error` stack elements of each.
    pub stack_errors: i32,
    pub stack_frames_per_error: i32,
}

/// The journal's bounds.
#[export]
pub fn failure_journal_limits() -> FailureJournalLimits {
    FailureJournalLimits {
        bytes: MAX_BYTES as i32,
        records: MAX_RECORDS as i32,
        retention_ms: RETENTION_MS,
        causes: MAX_CAUSES as i32,
        frames: MAX_FRAMES as i32,
        count: MAX_COUNT,
        line: MAX_LINE,
        timestamp_ms: MAX_TIMESTAMP_MS,
        stack_errors: MAX_STACK_ERRORS as i32,
        stack_frames_per_error: MAX_STACK_FRAMES_PER_ERROR as i32,
    }
}

/// A transport failure's journal category: a cancellation the host asked
/// for, the host's own loopback route refusing the connection, then the
/// failure itself (Android's `FailureJournal`, #1498).
#[export]
pub fn failure_journal_transport_category(transport: TransportRecord) -> FailureJournalCategory {
    use FailureJournalCategory as C;
    if transport.local_cancellation {
        return C::TransportCancelled;
    }
    if transport.exception_kind == TransportExceptionKind::RouteRefused {
        return C::TransportRouteRefused;
    }
    match transport.failure {
        TransportFailure::Dns => C::TransportDns,
        TransportFailure::Connect => C::TransportConnect,
        TransportFailure::Timeout => C::TransportTimeout,
        TransportFailure::Tls => C::TransportTls,
        TransportFailure::Cancelled => C::TransportCancelled,
        TransportFailure::Unknown => C::TransportUnknown,
    }
}

/// A media request failure's journal category (Android's `FailureJournal`,
/// #1560): a transport failure as its transport category, the request's own
/// refusals as media categories, and the exception kinds as themselves. The
/// failures a media request itself never reports (an out-of-sync manifest,
/// an unparsable or an unrecognized failure) are `Other`.
#[export]
pub fn failure_journal_media_category(failure: MediaLoadFailure) -> FailureJournalCategory {
    use FailureJournalCategory as C;
    use MediaLoadFailure as M;
    match failure {
        M::Dns => C::TransportDns,
        M::Connect => C::TransportConnect,
        M::Timeout => C::TransportTimeout,
        M::Tls => C::TransportTls,
        M::TransportCancelled => C::TransportCancelled,
        M::TransportUnknown => C::TransportUnknown,
        M::RequestDeadline => C::MediaRequestDeadline,
        M::RequestAdmissionRefused => C::MediaRequestAdmissionRefused,
        M::PlaybackInactive => C::MediaPlaybackInactive,
        M::HttpRejected => C::MediaHttpRejected,
        M::RangeNotHonored => C::MediaRangeNotHonored,
        M::ResponseLimit => C::MediaResponseLimit,
        M::Io => C::Io,
        M::IllegalState => C::IllegalState,
        M::IllegalArgument => C::IllegalArgument,
        M::Security => C::Security,
        M::Cancelled => C::Cancelled,
        M::NetworkOnMainThread => C::NetworkOnMainThread,
        M::Other | M::ManifestOutOfSync | M::Unparsable | M::Unrecognized => C::Other,
    }
}

/// A provider startup refusal's journal category.
#[export]
pub fn failure_journal_startup_category(startup: ProviderStartupFailure) -> FailureJournalCategory {
    use FailureJournalCategory as C;
    use ProviderStartupFailure as S;
    match startup {
        S::Transport => C::StartupTransport,
        S::ConfigurationUnavailable => C::StartupConfigurationUnavailable,
        S::ChoiceRequired => C::StartupChoiceRequired,
        S::Authentication => C::StartupAuthentication,
        S::Entitlement => C::StartupEntitlement,
        S::Drm => C::StartupDrm,
        S::Tls => C::StartupTls,
        S::Region => C::StartupRegion,
        S::Http => C::StartupHttp,
        S::RateLimited => C::StartupRateLimited,
        S::Malformed => C::StartupMalformed,
        S::Unknown => C::StartupUnknown,
        S::Cancelled => C::StartupCancelled,
        S::Deadline => C::StartupDeadline,
        S::Revoked => C::StartupRevoked,
        S::CleanupUnconfirmed => C::StartupCleanupUnconfirmed,
    }
}

/// The journal category of a feed retry's ABEMA account check that did not
/// find the account ready, or `None` when it is ready (Android's viewer,
/// #1498). A renewal still running counts as a failed check.
#[export]
pub fn abema_readiness_failure_category(
    readiness: AbemaAccountReadiness,
) -> Option<FailureJournalCategory> {
    use AbemaAccountReadiness as R;
    use FailureJournalCategory as C;
    match readiness {
        R::Ready => None,
        R::TemporaryFailure => Some(C::AbemaReadinessTemporaryFailure),
        R::StorageFailure => Some(C::AbemaReadinessStorageFailure),
        R::InteractionRequired => Some(C::AbemaReadinessInteractionRequired),
        R::CleanupUnconfirmed => Some(C::AbemaReadinessCleanupUnconfirmed),
        R::Handoff | R::Failure => Some(C::AbemaReadinessFailure),
    }
}

/// Every name each journal column may hold, in declaration order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FailureJournalVocabulary {
    pub header: String,
    pub stages: Vec<String>,
    pub slots: Vec<String>,
    pub threads: Vec<String>,
    pub relations: Vec<String>,
    pub categories: Vec<String>,
    pub owners: Vec<String>,
    pub methods: Vec<String>,
}

/// The journal's names. `scripts/failure-diagnostics.py` reads them from
/// this function's conformance vector; the reason column's names are
/// [`crate::feed_failure_reasons`]' and `NONE`.
#[export]
pub fn failure_journal_vocabulary() -> FailureJournalVocabulary {
    FailureJournalVocabulary {
        header: HEADER.to_owned(),
        stages: FailureJournalStage::names(),
        slots: FailureJournalSlot::names(),
        threads: FailureJournalThread::names(),
        relations: FailureJournalRelation::names(),
        categories: FailureJournalCategory::names(),
        owners: FailureJournalOwner::names(),
        methods: FailureJournalMethod::names(),
    }
}

/// The closed frames of an error and its causes' stack elements, in order:
/// each element whose class and method are both allowlisted, its line
/// clamped to 0 to 100 000, without repeats, at most 8. The host passes at
/// most 64 elements of each of at most five errors; elements past 320 are
/// ignored.
#[export]
pub fn failure_journal_frames(
    elements: Vec<FailureJournalStackElement>,
) -> Vec<FailureJournalFrame> {
    let mut frames: Vec<FailureJournalFrame> = Vec::new();
    for element in elements.iter().take(MAX_STACK_ELEMENTS) {
        let class = element
            .class_name
            .split_once('$')
            .map_or(element.class_name.as_str(), |(outer, _)| outer);
        let owner = FailureJournalOwner::ALL
            .iter()
            .copied()
            .find(|owner| owner.class_name() == class);
        let method = FailureJournalMethod::ALL
            .iter()
            .copied()
            .find(|method| method.method_name() == element.method_name);
        if let (Some(owner), Some(method)) = (owner, method) {
            let frame = FailureJournalFrame {
                owner,
                method,
                line: element.line.clamp(0, MAX_LINE),
            };
            if frames.len() < MAX_FRAMES && !frames.contains(&frame) {
                frames.push(frame);
            }
        }
    }
    frames
}

/// What makes two records the same observation: the same run, stage, slot,
/// blocked state, failure and reason. Different evidence at the same stage
/// stays distinct.
fn same_observation(record: &FailureJournalRecord, value: &FailureJournalObservation) -> bool {
    record.session_id == value.session_id
        && record.stage == value.stage
        && record.slot == value.slot
        && (record.relation == FailureJournalRelation::Blocked) == value.blocked
        && record.failure == value.failure
        && record.reason == value.reason
}

fn identifier(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_failure(failure: &FailureJournalFailure) -> bool {
    failure.causes.len() <= MAX_CAUSES
        && failure.frames.len() <= MAX_FRAMES
        && failure
            .frames
            .iter()
            .all(|frame| (0..=MAX_LINE).contains(&frame.line))
}

fn blank(failure: &FailureJournalFailure) -> bool {
    failure.category == FailureJournalCategory::None
        && failure.causes.is_empty()
        && failure.frames.is_empty()
}

/// Applies observations in order, each with a fresh record identifier for
/// it in `new_ids` (one per observation; used only when it starts a
/// record), exactly as Android's journal did one at a time:
///
/// - a run whose first record is older than seven days before the
///   observation is dropped;
/// - an observation identical to a record (the same run, stage, slot,
///   blocked state, failure and reason) adds to its count, at most 65 535;
/// - otherwise it becomes a new record: its run's first (`First`), a
///   blocked step (`Blocked`) or a later failure (`Secondary`), never
///   earlier than its run's first;
/// - while the journal is over 128 records or 64 KiB, the oldest other run
///   is dropped, or, with only this run left, its oldest record after the
///   first.
///
/// Refused when the records, an observation or an identifier is invalid.
#[export]
pub fn failure_journal_apply(
    records: Vec<FailureJournalRecord>,
    observations: Vec<FailureJournalObservation>,
    new_ids: Vec<String>,
) -> Result<Vec<FailureJournalRecord>, FailureJournalError> {
    validate(&records)?;
    if new_ids.len() != observations.len() {
        return Err(FailureJournalError::Invalid);
    }
    let mut records = records;
    for (value, id) in observations.into_iter().zip(new_ids) {
        let valid = (0..=MAX_TIMESTAMP_MS).contains(&value.timestamp_ms)
            && identifier(&value.session_id)
            && valid_failure(&value.failure)
            && (!value.blocked || (blank(&value.failure) && value.reason.is_none()));
        if !valid {
            return Err(FailureJournalError::Invalid);
        }
        let cutoff = (value.timestamp_ms - RETENTION_MS).max(0);
        let expired: Vec<String> = records
            .iter()
            .filter(|record| {
                record.relation == FailureJournalRelation::First && record.timestamp_ms < cutoff
            })
            .map(|record| record.session_id.clone())
            .collect();
        records.retain(|record| !expired.contains(&record.session_id));
        let root = records
            .iter()
            .find(|record| {
                record.session_id == value.session_id
                    && record.relation == FailureJournalRelation::First
            })
            .map(|record| (record.record_id.clone(), record.timestamp_ms));
        if let Some(duplicate) = records
            .iter_mut()
            .find(|record| same_observation(record, &value))
        {
            duplicate.count = (duplicate.count + 1).min(MAX_COUNT);
        } else {
            if !identifier(&id) || records.iter().any(|record| record.record_id == id) {
                return Err(FailureJournalError::Invalid);
            }
            let relation = match (&root, value.blocked) {
                (None, _) => FailureJournalRelation::First,
                (Some(_), true) => FailureJournalRelation::Blocked,
                (Some(_), false) => FailureJournalRelation::Secondary,
            };
            let (root_id, root_ms) = root.unwrap_or_else(|| (id.clone(), 0));
            records.push(FailureJournalRecord {
                timestamp_ms: value.timestamp_ms.max(root_ms),
                record_id: id,
                root_id,
                session_id: value.session_id.clone(),
                stage: value.stage,
                slot: value.slot,
                relation,
                count: 1,
                thread: value.thread,
                failure: value.failure,
                reason: value.reason,
            });
        }
        while records.len() > MAX_RECORDS || serialize(&records).len() > MAX_BYTES {
            let oldest = records
                .iter()
                .find(|record| record.session_id != value.session_id)
                .map(|record| record.session_id.clone());
            match oldest {
                Some(session) => records.retain(|record| record.session_id != session),
                None => {
                    // Keep this run's first record even when its later
                    // records fill the journal; the newest evidence stays.
                    let secondary = records
                        .iter()
                        .position(|record| record.relation != FailureJournalRelation::First)
                        .ok_or(FailureJournalError::Invalid)?;
                    records.remove(secondary);
                }
            }
        }
    }
    Ok(records)
}

fn serialize(records: &[FailureJournalRecord]) -> String {
    let mut text = String::from(HEADER);
    text.push('\n');
    for record in records {
        let causes: Vec<&str> = record
            .failure
            .causes
            .iter()
            .map(|cause| cause.name())
            .collect();
        let frames: Vec<String> = record
            .failure
            .frames
            .iter()
            .map(|frame| {
                format!(
                    "{}:{}:{}",
                    frame.owner.name(),
                    frame.method.name(),
                    frame.line
                )
            })
            .collect();
        let fields = [
            record.timestamp_ms.to_string(),
            record.record_id.clone(),
            record.root_id.clone(),
            record.session_id.clone(),
            record.stage.name().to_owned(),
            record.slot.name().to_owned(),
            record.relation.name().to_owned(),
            record.count.to_string(),
            record.thread.name().to_owned(),
            record.failure.category.name().to_owned(),
            causes.join(","),
            frames.join(","),
            record.reason.map_or("NONE", reason_name).to_owned(),
        ];
        text.push_str(&fields.join("\t"));
        text.push('\n');
    }
    text
}

/// A reason's journal name: the Kotlin enum's (`HTTP_REJECTED`).
fn reason_name(reason: FeedFailureReason) -> &'static str {
    use FeedFailureReason as R;
    match reason {
        R::LoginMissing => "LOGIN_MISSING",
        R::LoginExpired => "LOGIN_EXPIRED",
        R::LoginUnavailable => "LOGIN_UNAVAILABLE",
        R::LoginRejected => "LOGIN_REJECTED",
        R::AbemaAccountUnavailable => "ABEMA_ACCOUNT_UNAVAILABLE",
        R::CatalogConnectionRequired => "CATALOG_CONNECTION_REQUIRED",
        R::CatalogUnavailable => "CATALOG_UNAVAILABLE",
        R::CatalogRateLimited => "CATALOG_RATE_LIMITED",
        R::MediaNotFound => "MEDIA_NOT_FOUND",
        R::HttpRejected => "HTTP_REJECTED",
        R::NetworkFailed => "NETWORK_FAILED",
        R::NetworkSecurityFailed => "NETWORK_SECURITY_FAILED",
        R::RouteFailed => "ROUTE_FAILED",
        R::RouteSwitching => "ROUTE_SWITCHING",
        R::RoutesExhausted => "ROUTES_EXHAUSTED",
        R::MediaBlocked => "MEDIA_BLOCKED",
        R::MediaApprovalRequired => "MEDIA_APPROVAL_REQUIRED",
        R::UnsupportedMedia => "UNSUPPORTED_MEDIA",
        R::LicenseFailed => "LICENSE_FAILED",
        R::PreparationTimeout => "PREPARATION_TIMEOUT",
        R::PreparationFailed => "PREPARATION_FAILED",
        R::ChannelNotAiring => "CHANNEL_NOT_AIRING",
        R::ChannelNotOpen => "CHANNEL_NOT_OPEN",
        R::NotLiveYet => "NOT_LIVE_YET",
        R::PlayerFailed => "PLAYER_FAILED",
        R::ReplayEnded => "REPLAY_ENDED",
        R::BroadcastEnded => "BROADCAST_ENDED",
        R::PlaybackLimit => "PLAYBACK_LIMIT",
        R::LivePositionFailed => "LIVE_POSITION_FAILED",
        R::LiveWindowExpired => "LIVE_WINDOW_EXPIRED",
        R::OriginalPlayerNotPaused => "ORIGINAL_PLAYER_NOT_PAUSED",
        R::CleanupFailed => "CLEANUP_FAILED",
        R::Stopped => "STOPPED",
        R::ProviderRemoved => "PROVIDER_REMOVED",
        R::StreamRemoved => "STREAM_REMOVED",
        R::AbemaNotFree => "ABEMA_NOT_FREE",
        R::AbemaWindowEnded => "ABEMA_WINDOW_ENDED",
        R::AbemaRegionRefused => "ABEMA_REGION_REFUSED",
        R::AbemaRestricted => "ABEMA_RESTRICTED",
    }
}

fn reason_from_name(name: &str) -> Option<FeedFailureReason> {
    crate::feed_failure_reasons()
        .into_iter()
        .find(|reason| reason_name(*reason) == name)
}

/// The journal's text for these records, after checking them as
/// [`failure_journal_decode`] checks a journal.
#[export]
pub fn failure_journal_encode(
    records: Vec<FailureJournalRecord>,
) -> Result<String, FailureJournalError> {
    validate(&records)?;
    let text = serialize(&records);
    if text.len() > MAX_BYTES {
        return Err(FailureJournalError::Invalid);
    }
    Ok(text)
}

/// A version 1 journal's records. The host passes the file's bytes one
/// character each (Latin-1), so any byte outside printable ASCII, tab and
/// line feed is refused. Refused unless it is at most 64 KiB and 128
/// records, every field is in the journal's vocabulary and bounds, every
/// identifier is unique, every record's run has one first record no later
/// than it, a blocked step carries no failure or reason, and no two records
/// are the same observation.
#[export]
pub fn failure_journal_decode(
    text: String,
) -> Result<Vec<FailureJournalRecord>, FailureJournalError> {
    decode(&text).ok_or(FailureJournalError::Invalid)
}

fn digits(value: &str, most: usize) -> Option<i64> {
    let valid =
        !value.is_empty() && value.len() <= most && value.bytes().all(|b| b.is_ascii_digit());
    valid.then(|| value.parse().ok()).flatten()
}

fn list<T>(value: &str, item: impl Fn(&str) -> Option<T>) -> Option<Vec<T>> {
    if value.is_empty() {
        return Some(Vec::new());
    }
    value.split(',').map(item).collect()
}

fn decode(text: &str) -> Option<Vec<FailureJournalRecord>> {
    let ascii = text.len() <= MAX_BYTES && text.chars().all(|c| ('\t'..='~').contains(&c));
    if !ascii {
        return None;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.first() != Some(&HEADER) || lines.last() != Some(&"") || lines.len() > MAX_RECORDS + 2
    {
        return None;
    }
    let mut records = Vec::new();
    for row in &lines[1..lines.len() - 1] {
        let fields: Vec<&str> = row.split('\t').collect();
        let [
            timestamp,
            record_id,
            root_id,
            session_id,
            stage,
            slot,
            relation,
            count,
            thread,
            category,
            causes,
            frames,
            reason,
        ] = fields[..]
        else {
            return None;
        };
        let frames = list(frames, |frame| {
            let [owner, method, line] = frame.split(':').collect::<Vec<_>>()[..] else {
                return None;
            };
            Some(FailureJournalFrame {
                owner: FailureJournalOwner::from_name(owner)?,
                method: FailureJournalMethod::from_name(method)?,
                line: i32::try_from(digits(line, 6)?).ok()?,
            })
        })?;
        let count = digits(count, 5).filter(|count| (1..=i64::from(MAX_COUNT)).contains(count))?;
        records.push(FailureJournalRecord {
            timestamp_ms: digits(timestamp, 13)?,
            record_id: record_id.to_owned(),
            root_id: root_id.to_owned(),
            session_id: session_id.to_owned(),
            stage: FailureJournalStage::from_name(stage)?,
            slot: FailureJournalSlot::from_name(slot)?,
            relation: FailureJournalRelation::from_name(relation)?,
            count: count as i32,
            thread: FailureJournalThread::from_name(thread)?,
            failure: FailureJournalFailure {
                category: FailureJournalCategory::from_name(category)?,
                causes: list(causes, FailureJournalCategory::from_name)?,
                frames,
            },
            reason: match reason {
                "NONE" => None,
                name => Some(reason_from_name(name)?),
            },
        });
    }
    validate(&records).ok()?;
    Some(records)
}

/// The journal's rules over its records, as a decoded journal must keep
/// them.
fn validate(records: &[FailureJournalRecord]) -> Result<(), FailureJournalError> {
    let fields = records.len() <= MAX_RECORDS
        && records.iter().all(|record| {
            (0..=MAX_TIMESTAMP_MS).contains(&record.timestamp_ms)
                && identifier(&record.record_id)
                && identifier(&record.root_id)
                && identifier(&record.session_id)
                && (1..=MAX_COUNT).contains(&record.count)
                && valid_failure(&record.failure)
        });
    if !fields {
        return Err(FailureJournalError::Invalid);
    }
    let roots: Vec<&FailureJournalRecord> = records
        .iter()
        .filter(|record| record.relation == FailureJournalRelation::First)
        .collect();
    for (index, record) in records.iter().enumerate() {
        let repeated = records[..index].iter().any(|earlier| {
            earlier.record_id == record.record_id
                || (earlier.session_id == record.session_id
                    && earlier.stage == record.stage
                    && earlier.slot == record.slot
                    && (earlier.relation == FailureJournalRelation::Blocked)
                        == (record.relation == FailureJournalRelation::Blocked)
                    && earlier.failure == record.failure
                    && earlier.reason == record.reason)
        });
        let root = roots.iter().find(|root| root.record_id == record.root_id);
        let rooted = root.is_some_and(|root| {
            root.session_id == record.session_id && root.timestamp_ms <= record.timestamp_ms
        });
        let first = record.relation == FailureJournalRelation::First;
        let blocked = record.relation != FailureJournalRelation::Blocked
            || (blank(&record.failure) && record.reason.is_none());
        let one_root = !first
            || roots
                .iter()
                .filter(|root| root.session_id == record.session_id)
                .count()
                == 1;
        if repeated
            || !rooted
            || first != (record.record_id == record.root_id)
            || !blocked
            || !one_root
        {
            return Err(FailureJournalError::Invalid);
        }
    }
    Ok(())
}
