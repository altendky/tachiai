package net.fstab.tachiai.feature.presentation

import net.fstab.tachiai.core.AudioOutputAction
import net.fstab.tachiai.core.AudioOutputEvent
import net.fstab.tachiai.core.audioOutputAction
import net.fstab.tachiai.core.FeedSide
import net.fstab.tachiai.core.FeedProvider
import net.fstab.tachiai.core.ConfiguredStreams
import net.fstab.tachiai.core.configuredStreamRemoved
import net.fstab.tachiai.core.SkipHoldRefusal
import net.fstab.tachiai.core.PreparingFeedsLine
import net.fstab.tachiai.core.preparingFeedsText
import net.fstab.tachiai.core.viewerFeedLabel
import net.fstab.tachiai.core.ViewerLine
import net.fstab.tachiai.core.viewerText
import net.fstab.tachiai.core.viewerSourceLabel
import net.fstab.tachiai.core.MediaSessionState
import net.fstab.tachiai.core.viewerMediaState
import net.fstab.tachiai.platform.diagnostics.diagnosticVariant
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.media.session.PlaybackState
import android.media.session.MediaController
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.WindowInsetsCompat
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.PlayerView
import androidx.lifecycle.Lifecycle
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.R
import net.fstab.tachiai.feature.connections.ConnectionProfilesActivity
import net.fstab.tachiai.feature.connections.ObsoleteSourceSetupException
import net.fstab.tachiai.feature.connections.ProvidersActivity
import net.fstab.tachiai.feature.connections.sourceSetupStore
import net.fstab.tachiai.feature.licenses.OpenSourceLicensesActivity
import net.fstab.tachiai.feature.connections.pairOffsetStore
import net.fstab.tachiai.feature.connections.replayPositionStore
import net.fstab.tachiai.presentation.ReplayPositionSaver
import net.fstab.tachiai.presentation.ReplayResumeLoad
import net.fstab.tachiai.presentation.ReplayResumeStatus
import net.fstab.tachiai.presentation.ReplayResumed
import net.fstab.tachiai.presentation.START_OVER_MS
import net.fstab.tachiai.presentation.pairOffsetRestoresAfterResume
import net.fstab.tachiai.presentation.pairOffsetResumeBaselineMs
import net.fstab.tachiai.presentation.rememberedReplayPositionMs
import net.fstab.tachiai.presentation.replayPositionKeys
import net.fstab.tachiai.presentation.replayResumeNotice
import net.fstab.tachiai.presentation.replayResumeTargetMs
import net.fstab.tachiai.presentation.startOverMovesOnlyReplays
import net.fstab.tachiai.platform.media.NativeMixedPair
import net.fstab.tachiai.platform.media.NativeDelayBuildAdjustment
import net.fstab.tachiai.platform.media.NativeDelayBuildEnd
import net.fstab.tachiai.platform.media.NativeDelayBuildOutcome
import net.fstab.tachiai.presentation.PairOffsetCommandOrigin
import net.fstab.tachiai.platform.media.NativePendingSeekDiagnostic
import net.fstab.tachiai.platform.diagnostics.TimingFailureKind
import net.fstab.tachiai.platform.diagnostics.TimingFailureSide
import net.fstab.tachiai.platform.diagnostics.TimingFailureTarget
import net.fstab.tachiai.platform.diagnostics.TimingFailureEvidence
import net.fstab.tachiai.platform.diagnostics.TimingFailureJournal
import net.fstab.tachiai.presentation.PairOffsetIdentity
import net.fstab.tachiai.presentation.ProviderTextSource
import net.fstab.tachiai.presentation.FrameTextFeed
import net.fstab.tachiai.presentation.configuredSourceTextSource
import net.fstab.tachiai.presentation.tachiaiCatalogTitle
import net.fstab.tachiai.presentation.PairOffsetPreference
import net.fstab.tachiai.presentation.PairOffsetSession
import net.fstab.tachiai.presentation.PairOffsetRun
import net.fstab.tachiai.presentation.viewer as readbackViewer
import net.fstab.tachiai.presentation.PairOffsetRetryEstimate
import net.fstab.tachiai.presentation.PairOffsetDeviationGuard
import net.fstab.tachiai.presentation.PairOffsetDriftObserver
import net.fstab.tachiai.presentation.PairOffsetCommand
import net.fstab.tachiai.presentation.ViewerPairOffsetReadback
import net.fstab.tachiai.presentation.FeedRetryPlaybackIntent
import net.fstab.tachiai.presentation.FeedRetryPlaybackReceipt
import net.fstab.tachiai.presentation.FeedAutoRecoveryState
import net.fstab.tachiai.presentation.FeedAutoRecoveryRequest
import net.fstab.tachiai.presentation.FeedAutoRecoveryDecision
import net.fstab.tachiai.presentation.ViewerStartupStatus
import net.fstab.tachiai.presentation.ViewerBackAction
import net.fstab.tachiai.presentation.viewerBackAction
import net.fstab.tachiai.presentation.resumeLine
import net.fstab.tachiai.presentation.watchPhase
import net.fstab.tachiai.platform.diagnostics.FailureCategory
import net.fstab.tachiai.platform.diagnostics.SafeFailure
import net.fstab.tachiai.platform.diagnostics.capture
import net.fstab.tachiai.platform.diagnostics.startup
import net.fstab.tachiai.platform.media.NativePlaybackDiagnosticSnapshot
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure
import net.fstab.tachiai.platform.media.latestNativePlaybackTransport
import net.fstab.tachiai.presentation.PairOffsetCorrespondence
import net.fstab.tachiai.presentation.PairOffsetTimelineCheck
import net.fstab.tachiai.presentation.checkPairOffsetTimeline
import net.fstab.tachiai.platform.media.NativeTimelineConsistency
import net.fstab.tachiai.feature.connections.viewerSelectionStore
import net.fstab.tachiai.presentation.ViewerSelectionRestore
import net.fstab.tachiai.platform.media.NativePairMember
import net.fstab.tachiai.platform.media.NativePairSkipPlan
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativePlaybackLivenessTracker
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ROUTE_STARTUP_LIMITS
import net.fstab.tachiai.platform.diagnostics.PlaybackHealthIntent
import net.fstab.tachiai.platform.diagnostics.PlaybackHealthReason
import net.fstab.tachiai.platform.diagnostics.PlaybackHealthSlot
import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.platform.diagnostics.logDiagnostic
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.PlaybackHealthPlayer
import net.fstab.tachiai.platform.diagnostics.PlaybackHealthTransport
import net.fstab.tachiai.platform.diagnostics.PlaybackHealthRecord
import net.fstab.tachiai.platform.diagnostics.PlaybackHealthJournal
import java.util.concurrent.atomic.AtomicReferenceArray
import net.fstab.tachiai.feature.connections.configuredSourceStore
import net.fstab.tachiai.feature.connections.providerDataFile
import net.fstab.tachiai.model.ProviderDataRead
import net.fstab.tachiai.platform.media.NativeQualityKind
import net.fstab.tachiai.platform.media.NativeQualityPreferences
import net.fstab.tachiai.platform.media.NativeQualityRequest
import net.fstab.tachiai.presentation.ViewerQualityState
import net.fstab.tachiai.feature.connections.providerInstanceStore
import net.fstab.tachiai.feature.connections.legacyProviderSettings
import net.fstab.tachiai.presentation.SourceRouteChoice
import net.fstab.tachiai.presentation.defaultProviderInstances
import net.fstab.tachiai.presentation.ProviderInstance
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.ConfiguredFeedChoice
import net.fstab.tachiai.presentation.ConfiguredFeedAssignments
import net.fstab.tachiai.presentation.ConfiguredPrototypeSelectionResult
import net.fstab.tachiai.presentation.resolveConfiguredPrototypeSelection
import net.fstab.tachiai.presentation.configuredSourceDisplayTitle
import net.fstab.tachiai.presentation.restoreConfiguredFeedAssignments
import net.fstab.tachiai.presentation.encodeConfiguredFeedChoice
import net.fstab.tachiai.platform.network.RouteSession
import net.fstab.tachiai.platform.network.ConnectionProfile
import net.fstab.tachiai.platform.network.AbemaWebViewRoute
import net.fstab.tachiai.platform.network.connectionProfileStore
import net.fstab.tachiai.platform.network.RouteSessionRegistry
import net.fstab.tachiai.platform.network.RoutePreparation
import net.fstab.tachiai.platform.network.ProviderInstanceRoutePlan
import net.fstab.tachiai.platform.network.ProviderEffectiveRoute
import net.fstab.tachiai.platform.network.ProviderRouteStartup
import net.fstab.tachiai.platform.network.ProviderStartupResult
import net.fstab.tachiai.platform.network.ProviderStartupStopped
import net.fstab.tachiai.platform.network.attemptedRoute
import net.fstab.tachiai.platform.network.ProviderStartupCleanupAdmission
import net.fstab.tachiai.platform.network.ProviderStartupScopeCleanup
import net.fstab.tachiai.platform.network.androidProviderRouteStartup
import net.fstab.tachiai.platform.network.captureProviderInstanceRoutePools
import net.fstab.tachiai.platform.network.effectiveRoutePlan
import net.fstab.tachiai.platform.network.providerStartupStatus
import net.fstab.tachiai.platform.network.ProviderStartupPhase
import net.fstab.tachiai.platform.network.captureProviderRoutePool
import net.fstab.tachiai.platform.network.ROUTE_ENGINE_TIMINGS
import net.fstab.tachiai.platform.network.SYSTEM_ROUTE_CONFIGURATION
import net.fstab.tachiai.platform.network.routeConfigurationKey
import net.fstab.tachiai.platform.network.androidProviderRouteSwitchStartup
import net.fstab.tachiai.core.CleanupAdmission
import net.fstab.tachiai.core.OwnerRead
import net.fstab.tachiai.core.RetryKind
import net.fstab.tachiai.core.RouteDiagnostic
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.RouteEvent
import net.fstab.tachiai.core.RouteFeedFailureInput
import net.fstab.tachiai.core.RouteFeedSlot
import net.fstab.tachiai.core.QualityMessage
import net.fstab.tachiai.platform.media.toCore
import net.fstab.tachiai.core.RouteNotice
import net.fstab.tachiai.core.TimelineConsistency
import net.fstab.tachiai.core.RouteSwitchEnd
import net.fstab.tachiai.core.RunScope
import net.fstab.tachiai.core.ViewerDiagnostic
import net.fstab.tachiai.core.ViewerReplayPositionsProblem
import net.fstab.tachiai.core.ViewerSideMovement
import net.fstab.tachiai.core.ViewerTransportMove
import net.fstab.tachiai.platform.diagnostics.logViewerDiagnostic
import net.fstab.tachiai.platform.media.core
import net.fstab.tachiai.core.ViewerStop
import net.fstab.tachiai.core.PlaybackNotice
import net.fstab.tachiai.core.FeedPrepareInput
import net.fstab.tachiai.core.FeedPrepareStep
import net.fstab.tachiai.core.FeedSessionEvent
import net.fstab.tachiai.core.PairOffsetBaselineDrop
import net.fstab.tachiai.core.ReplayResumeStatus as CoreReplayResumeStatus
import net.fstab.tachiai.core.diagnosticSpeedPpm
import net.fstab.tachiai.core.feedPrepareSeekFailure
import net.fstab.tachiai.core.feedPrepareStep
import net.fstab.tachiai.core.feedSessionEventFailure
import net.fstab.tachiai.core.timingFailureJournalLimits
import net.fstab.tachiai.core.timingStepWithdrawsPlay
import net.fstab.tachiai.core.PairOffsetRunAction
import net.fstab.tachiai.core.PairOffsetRunEvent
import net.fstab.tachiai.core.ViewerRetryIntentDecision as CoreRetryIntentDecision
import net.fstab.tachiai.core.ViewerRetryIntentEvent
import net.fstab.tachiai.core.pairOffsetRunReadback
import net.fstab.tachiai.core.PickerLine
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.feature.connections.render
import net.fstab.tachiai.core.playbackNoticeText
import net.fstab.tachiai.core.pickerMessages
import net.fstab.tachiai.core.pickerPlaybackBlock
import net.fstab.tachiai.core.pickerRecoveryBody
import net.fstab.tachiai.core.playbackStoppedText
import net.fstab.tachiai.core.WatchBackgroundAction
import net.fstab.tachiai.core.watchBackground
import net.fstab.tachiai.core.viewerStopNotice as coreViewerStopNotice
import net.fstab.tachiai.core.FeedAutoRecoveryDecision as CoreRecoveryDecision
import net.fstab.tachiai.core.FeedFailurePlanInput
import net.fstab.tachiai.core.FeedRetryAvailability
import net.fstab.tachiai.core.FeedRetryBurstAction
import net.fstab.tachiai.core.FeedRetryOrigin
import net.fstab.tachiai.core.FeedRetryPlan
import net.fstab.tachiai.core.FeedRetryRequest
import net.fstab.tachiai.core.FeedViewerFeed
import net.fstab.tachiai.core.FeedViewerInput
import net.fstab.tachiai.core.PairOffsetRestoreInput
import net.fstab.tachiai.core.PairOffsetRestoreStart
import net.fstab.tachiai.core.feedFailurePlan
import net.fstab.tachiai.core.feedRetryAvailable
import net.fstab.tachiai.core.feedRetryBurstCancelled
import net.fstab.tachiai.core.feedRetryPlan
import net.fstab.tachiai.core.feedViewerPlan
import net.fstab.tachiai.core.pairOffsetRestoreStep
import net.fstab.tachiai.platform.network.RouteOwnershipEngine
import net.fstab.tachiai.platform.network.RunFollower
import net.fstab.tachiai.platform.network.androidRouteSettingsRead
import net.fstab.tachiai.platform.network.toCore
import net.fstab.tachiai.platform.network.toRouteService
import net.fstab.tachiai.presentation.routeFeedTransport
import net.fstab.tachiai.core.routeNoticeText
import net.fstab.tachiai.presentation.toCore
import net.fstab.tachiai.platform.media.NativeMixedSide
import net.fstab.tachiai.platform.media.NativePlaybackAudioGroup
import net.fstab.tachiai.platform.media.NativePlaybackBudget
import net.fstab.tachiai.platform.media.PrototypePlaybackController
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.NativeSeekPlan
import net.fstab.tachiai.platform.media.PrototypeFeedEvent
import net.fstab.tachiai.platform.media.PrototypeFeedSession
import net.fstab.tachiai.presentation.PrototypePlayBarrier
import net.fstab.tachiai.presentation.PrototypeFeedFailure
import net.fstab.tachiai.presentation.routeFailedFeed
import net.fstab.tachiai.presentation.providerStartupFeedFailure
import net.fstab.tachiai.presentation.FeedRetryState
import net.fstab.tachiai.presentation.ViewerRetryIntentPolicy
import net.fstab.tachiai.presentation.recoveryAction
import net.fstab.tachiai.presentation.ViewerFeedPane
import net.fstab.tachiai.presentation.ViewerFeedWaiting
import net.fstab.tachiai.presentation.viewerFeedPane
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.PrototypePlaybackKind
import net.fstab.tachiai.presentation.ConfiguredPlaybackSelection
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.provider.abema.androidAbemaEpisodePlaybackOwnership
import net.fstab.tachiai.provider.abema.CachedPrototypeAbemaSession
import net.fstab.tachiai.provider.abema.abemaScrubPreviewSource
import net.fstab.tachiai.provider.twitch.twitchScrubPreviewSource
import net.fstab.tachiai.presentation.ScrubPreviewSource
import net.fstab.tachiai.provider.abema.configureAbemaCachedPlaybackProfile
import net.fstab.tachiai.provider.abema.prepareAndroidAbemaViewerStartup
import net.fstab.tachiai.provider.abema.account.AbemaAccountReadiness
import net.fstab.tachiai.provider.abema.account.AbemaAccountReadinessResult
import net.fstab.tachiai.provider.abema.account.ABEMA_ACCOUNT_RENEWING_MESSAGE
import net.fstab.tachiai.provider.abema.account.abemaAccountReadinessMessage
import net.fstab.tachiai.provider.catalog.CatalogResource
import net.fstab.tachiai.provider.catalog.CatalogFailure
import net.fstab.tachiai.provider.catalog.CatalogResult
import net.fstab.tachiai.presentation.endedFeedFailure
import net.fstab.tachiai.presentation.FeedWaitingState
import net.fstab.tachiai.presentation.FeedAiringLookup
import net.fstab.tachiai.presentation.FrameTextAiringLookup
import net.fstab.tachiai.presentation.JsaNamesUpdates
import net.fstab.tachiai.presentation.FeedWaitingKind
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.twitch.PrototypeTwitchSession
import net.fstab.tachiai.provider.twitch.configuredTwitchBroadcasterSession
import net.fstab.tachiai.provider.twitch.supportedConfiguredTwitchBroadcaster
import net.fstab.tachiai.provider.twitch.catalog.androidTwitchLiveIdentityResolver
import net.fstab.tachiai.provider.twitch.catalog.androidTwitchProviderCatalog
import net.fstab.tachiai.provider.twitch.catalog.TwitchBroadcasterRetryGate
import net.fstab.tachiai.provider.twitch.catalog.prepareAndroidTwitchCatalogStartup
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogReadOnlyValidation
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogStartupReceipt
import net.fstab.tachiai.provider.twitch.CatalogTwitchPreparation
import net.fstab.tachiai.platform.diagnostics.FailureDiagnostics
import net.fstab.tachiai.platform.diagnostics.FailureReporter
import net.fstab.tachiai.platform.diagnostics.FailureStage
import net.fstab.tachiai.platform.diagnostics.FailureSlot
import net.fstab.tachiai.platform.diagnostics.ViewerMainSteps
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.rejoinWaits
import net.fstab.tachiai.core.cleanupRecovery
import net.fstab.tachiai.core.ViewerStatus

// The viewer's waits (#1498) and its tick and health-sample cadences (#1543), from the core.
private val VIEWER_LIMITS = net.fstab.tachiai.core.playbackLimits()
private val TIMING_JOURNAL_LIMITS = timingFailureJournalLimits()

// Primary picker/viewer. Existing names and process/storage identities are kept
// so updates retain configured sources, routes and provider authorization.
@UnstableApi
@SuppressLint("SetTextI18n") // Preliminary English UX; localization is deferred.
open class PrototypeActivity : ComponentActivity() {
    companion object {
        private var profileConfigured = false
        // ProxyController is process-wide; recreation must not discard its in-flight generation.
        private val webRoute = AbemaWebViewRoute()
        private var routesPending = false
        private var routeCleanupPending = false
        private var routeCleanupFailed = false
        private var routeDiagnostics = FailureReporter.NONE
        private val recoveryState = PrototypeRecoveryState()
        private val routeCloser = Executors.newSingleThreadExecutor()
        // Writes accepted before recreation must finish before a new Activity
        // reads or saves its choices. This lane outlives individual Activities.
        private val selectionPersistence = Executors.newSingleThreadExecutor()
        private val cleanupHandler = Handler(Looper.getMainLooper())
        private val cachedCleanup: CachedViewerCleanupCoordinator by lazy { CachedViewerCleanupCoordinator(
            post = { cleanupHandler.post(it) },
            delay = { millis, action -> cleanupHandler.postDelayed(action, millis) },
            closeWorker = routeCloser,
            clearProxy = { reporter, complete -> ViewerMainSteps.time("stopProxyClear") { webRoute.clear(reporter, complete) } },
            changed = {
                if (cachedCleanup.failed) {
                    if (!cachedCleanup.playbackFailed) routeCleanupFailed = true
                    recoveryState.fail(if (cachedCleanup.playbackFailed) PrototypeRecoveryKind.PLAYBACK_CLEANUP_UNCONFIRMED
                        else PrototypeRecoveryKind.ROUTE_CLEANUP_UNCONFIRMED)
                }
                recoveryState.notifyChanged()
            },
            // A closed first cause only (#783); the record goes to the journal too.
            unconfirmed = { cause -> logDiagnostic(Log.DEBUG, DiagnosticTag.VIEWER, DiagnosticKey.VIEWER_CLEANUP to "UNCONFIRMED",
                DiagnosticKey.CAUSE to cause) },
        ) }
    }
    protected open val useCachedAbema: Boolean = true
    // Only the debug page comparison supplies fixed ABEMA samples and their
    // page-backed sessions; product builds list and play configured items alone.
    internal open fun comparisonAbemaSources(instance: ProviderInstance): List<ConfiguredSource>? = null
    internal open fun comparisonAbemaSession(resource: CatalogResource, replay: Boolean, active: () -> Boolean,
        events: (PrototypeFeedEvent) -> Unit, diagnostics: FailureReporter): PrototypeFeedSession =
        error("Page-backed comparison playback is unavailable in this build")
    private val handler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    // Episode pages take tens of seconds; they never queue behind or block Watch.
    private val episodeWorker = Executors.newSingleThreadExecutor()
    // A waiting channel's schedule lookups (#560) likewise never block feed checks.
    private val airingWorker = Executors.newSingleThreadExecutor()
    // A playback route switch (#271) never blocks Watch or authorization polls.
    private val routeSwitchWorker = Executors.newSingleThreadExecutor()
    // Separate from Watch's readiness: ensure() retires any check pending on the
    // same instance, and an episode page must not cancel Watch's account check.
    private val episodeAccountReadiness by lazy { AbemaAccountReadiness(this) }
    private var episodeAccountPending: ((String?) -> Unit)? = null // Main-owned.
    private var episodeAccountRevision = 0L // Main-owned.
    private val pickerEpisodes by lazy {
        PickerCollectionEpisodes(episodeWorker, { action -> handler.post(action) }, ::episodeAccountReady,
            record = ::recordProviderReads) { source ->
            net.fstab.tachiai.provider.abema.androidAbemaChannelCatalog(this, source.instanceId, emptyMap(),
                canUse = { resumed.get() && !isFinishing && !isDestroyed })
        }
    }
    // Twitch channels' live status (#1223), on its own worker so it never
    // delays Watch or episode pages. The shared core decides when to check:
    // whenever the picker becomes visible (shown, Watch neither starting nor
    // playing), as on the web. Its reads stop while the picker is not visible.
    private val liveWorker = Executors.newSingleThreadExecutor()
    private val pickerLive: PickerLiveStatuses by lazy {
        PickerLiveStatuses(liveWorker, { action -> handler.post(action) }, record = ::recordProviderReads) { instanceId ->
            androidTwitchProviderCatalog(this, instanceId,
                canUse = { pickerLive.canRead && resumed.get() && !isFinishing && !isDestroyed })
        }
    }
    // The picker's provider reads (episode pages, replay lengths, live status)
    // go through the provider-data store (#1995), and its newer reads into the
    // instance's saved streams, which the picker shows from its next setup
    // read. Worker thread; a failure changes nothing shown.
    private fun recordProviderReads(instanceId: String, reads: List<ProviderDataRead>) {
        val instance = providerInstances.firstOrNull { it.id == instanceId } ?: return
        runCatching { providerDataFile(this).merge(reads) { configuredSourceStore(this, instance).mergeProviderData(it) } }
    }
    // Reports whether the picker is in front and whether Watch is active.
    private fun syncPickerLive(shown: Boolean) = pickerLive.visible(shown, startingPlayback || budget != null)
    private val resumed = AtomicBoolean()
    private val epoch = AtomicLong()
    private var routePreparation: RoutePreparation? = null
    private var cachedRun: CachedViewerCleanupCoordinator.Run? = null
    private var selection: ConfiguredPlaybackSelection? = null
    private val accountReadiness by lazy { AbemaAccountReadiness(this) }
    private var checkingAccount by mutableStateOf(false)
    @Volatile private var accountCheckRevision = 0L
    private val startupLock = Any()
    private var startupScopes = emptyMap<String, ProviderRouteStartup>()
    private var startupTwitchValidation = emptyMap<String, TwitchCatalogReadOnlyValidation>()
    private var pendingAccountSelection by mutableStateOf<ConfiguredFeedAssignments?>(null)
    private var pendingAccountPlan: ProviderInstanceRoutePlan? = null
    // Watch is checking provider connections or waiting to resume that check;
    // no viewer exists yet (#772).
    private val startingPlayback get() = checkingAccount || pendingAccountSelection != null
    private var pickerAssignments = restoreConfiguredFeedAssignments(false, null, null)
    private var pickerSelectionRestore = ViewerSelectionRestore(false)
    private var persistRestoredSelection = false
    private var pickerRestoreGeneration by mutableStateOf(0L)
    private var pickerSelectionRevision = 0L
    private var pickerSelectionMessage by mutableStateOf<String?>(null)
    // The viewer is in front of the kept picker (#790).
    private var pickerCovered by mutableStateOf(false)
    private var pickerCovers by mutableStateOf(0L)
    private var providerInstances by mutableStateOf(defaultProviderInstances())
    private var configuredSources by mutableStateOf(emptyList<ConfiguredSource>())
    private var activeConfiguredSources = emptyList<ConfiguredSource?>()
    private var activeInstances: List<ProviderInstance> = defaultProviderInstances()
    private var setupReady by mutableStateOf(false)
    // Saved setup has been read (or failed to read) at least once (#784).
    private var setupLoaded by mutableStateOf(false)
    private var setupMessage by mutableStateOf<String?>(null)
    private var obsoleteSetup by mutableStateOf(false)
    private var setupRevision = 0L
    private var qualityDefaults = emptyMap<ConfiguredFeedChoice, NativeQualityPreferences>()
    private var qualitySession: ViewerQualityState<ConfiguredFeedChoice>? = null
    private var savingQuality = false
    private var qualityMessage: QualityMessage? = null
    private var pairOffsetIdentity: PairOffsetIdentity? = null
    private var pairOffsetSession: PairOffsetSession? = null
    private var pairOffsetOwner: NativeMixedPair? = null
    // Loading, the superseded startup restore, the lost baseline, a restore
    // deferred until both feeds play (#618) and the incident's restore: the
    // shared core's run (#1557).
    private var pairOffsetRun = PairOffsetRun(false)
    private var pairOffsetRetryEstimate = PairOffsetRetryEstimate()
    private var pairOffsetDeviation = PairOffsetDeviationGuard()
    private val pairOffsetDrift = PairOffsetDriftObserver()
    private var pairOffsetSaveId: Long? = null
    private data class TimingEvidenceRequest(val pair: NativeMixedPair, val kind: TimingFailureKind,
        val deltaMs: Long, val beforeRevision: Long, var targets: List<NativePendingSeekDiagnostic>)
    private var timingEvidenceRequest: TimingEvidenceRequest? = null
    // The last building-delay end the pair offset session has seen (#618).
    private var handledDelayBuildEnd: NativeDelayBuildEnd? = null
    private var playbackIntentReason = PlaybackHealthIntent.STARTUP
    private var playbackIntentRevision = 0L
    private var lastHealthSampleMs = 0L
    private val healthTrackers = Array(2) { NativePlaybackLivenessTracker() }
    private val healthOwners = arrayOfNulls<NativePairMember>(2)
    private val healthSignatures = arrayOfNulls<List<Any?>>(2)
    private data class EarlyTransportFailure(val run: Long, val retry: FeedRetryState, val attempt: Long,
        val at: Long, val stage: NativeFailureStage, val evidence: ProviderTransportEvidence)
    private val earlyTransportFailures = AtomicReferenceArray<EarlyTransportFailure?>(2)
    private var sessions = listOf<PrototypeFeedSession?>(null, null)
    private val failures = arrayOfNulls<PrototypeFeedFailure>(2)
    // When each CHANNEL_NOT_AIRING failure was observed, so a repeated Retry shows it checked again (#557).
    private val notAiringChecks = arrayOfNulls<Pair<PrototypeFeedFailure, Long>>(2)
    private val prepared = BooleanArray(2)
    private val initialCatchUp = BooleanArray(2)
    private val catchUpDeadline = LongArray(2)
    private var feedRetries = List(2) { FeedRetryState() }
    private var automaticRecovery = List(2) { FeedAutoRecoveryState() }
    // Automatic playback route recovery (#271) and configuration changes
    // during playback (R12) are the process route engine's (#991): this run's
    // effects reach carryRouteEffects on main. Main-thread state.
    private var routeRun: ViewerRouteRun? = null
    private var routePlan: ProviderInstanceRoutePlan? = null
    private val routeEffects = ArrayDeque<Pair<ViewerRouteRun, List<RouteEffect>>>()
    private var carryingRoutes = false
    // A switch's feeds being retired, until their cleanup is confirmed.
    private var routeRetiring: RouteEffect.RetireFeeds? = null
    // A switch's walks, selected owners and started routes, until its feeds retry.
    private val switchWalks = mutableMapOf<String, ProviderRouteStartup>()
    private val switchOwners = mutableMapOf<String, ProviderEffectiveRoute>()
    private val switchRoutes = mutableMapOf<String, RouteSession>()
    // Which feeds the engine knows are playing, and which streams it knows left.
    private val routeReadySent = BooleanArray(2)
    private val streamRemovedSent = BooleanArray(2)
    private var lastRouteSettingsCheck = 0L
    private val routeSettingsChecking = AtomicBoolean()
    private var repinningRoutes = false
    // Settings and stream checks during playback (R12) never wait behind a walk.
    private val routeSettingsWorker = Executors.newSingleThreadExecutor()
    // A feed whose show isn't live yet, or whose live show ended, waits and
    // rechecks (#587). Its checks are ordinary feed retries.
    private var waiting = List(2) { FeedWaitingState() }
    // Whether the current attempt already asked for a published schedule.
    private val waitingLookup = BooleanArray(2)
    // A waiting channel's scheduled program from the provider's schedule (#560).
    private var airing = List(2) { FeedAiringLookup() }
    // A live ABEMA channel's airing programme, which can choose the glossary for
    // Translate text in video (#1752), and the feed that runs it.
    private val frameTextAiring = arrayOfNulls<FrameTextAiringLookup>(2)
    private var frameTextSide: Int? = null
    private val retryAccountReady = BooleanArray(2)
    private data class RetryAccountCheck(val index: Int, val retry: FeedRetryState,
        val run: Long, val budget: NativePlaybackBudget) { var renewing = false }
    // The shared account message for a feed failed by its account check, so the
    // pane says what Watch, Episodes and Providers say for that state (#635).
    private val accountCheckMessages = arrayOfNulls<Pair<PrototypeFeedFailure, String>>(2)
    private var retryAccountCheck: RetryAccountCheck? = null
    private val retryPlaybackIntent = FeedRetryPlaybackIntent()
    private var retryIntentPolicy = ViewerRetryIntentPolicy()
    private data class RetryPlaybackJoin(val receipt: FeedRetryPlaybackReceipt, val token: Any,
        val retry: FeedRetryState, val run: Long, val budget: NativePlaybackBudget, val preserveSibling: Boolean)
    private val retryPlaybackJoins = arrayOfNulls<RetryPlaybackJoin>(2)
    private data class RetryPlaybackStart(val side: NativeMixedSide, val replacement: NativePairMember,
        val sibling: NativePairMember)
    private var retryPlaybackStart: RetryPlaybackStart? = null
    private val retryDeadline = LongArray(2)
    // A replay's seek to its resume position, until the slot prepares (#747).
    private val replayResumeLoads = arrayOfNulls<ReplayResumeLoad>(2)
    // Remembered replay positions (#655 part 2). Keys are null outside a replay
    // view. A saved position is resumed until the slot first prepares.
    private var replayPositionKeys: List<String?> = listOf(null, null)
    private var replayPositionsLoading = false
    private val savedReplayResume = arrayOfNulls<Long>(2)
    private val replayResumeFromSaved = BooleanArray(2)
    private val replayResumed = arrayOfNulls<ReplayResumed>(2)
    private var replayResumeNoticePending = false
    private var replayPositionSaver = ReplayPositionSaver(0)
    private var surfaces = emptyList<PlayerView>()
    private var budget: NativePlaybackBudget? = null
    private var pairMediaSession: ForegroundPairMediaSession? = null
    private var playback: PrototypePlaybackController? = null
    private var focus: NativePlaybackAudioGroup? = null
    private var viewer: NativePairViewer? = null
    private var root: FrameLayout? = null
    private var progress: TextView? = null
    private var returnButton: android.view.View? = null
    private var playBarrier: PrototypePlayBarrier? = null
    private var playMessage: ViewerStatus? = null
    private var cleanupFailed = false
    private var disposing = false
    private var resumeMessage: String? = null
    // An abandoned start's cleared line keeps its open "Stop playback?" (#1262).
    private var resumeKeepsExitConfirmation = false
    private var desiredPlaying = false
    private var lastAuthorizationPoll = 0L
    private var lastSample = 0L
    private var lastTimingSample = 0L
    private var lastTimingStatus: String? = null
    private val authorizationPolling = AtomicBoolean()
    private var routes = emptyMap<String, RouteSession>()
    private var routeProfiles = emptyMap<String, Result<ConnectionProfile?>>()
    private var routeChoices = emptyMap<String, SourceRouteChoice>()
    private var routeOwners = emptyMap<String, ProviderEffectiveRoute>()
    // Rate hints survive a stopped viewer so another explicit attempt cannot
    // skip its deadline. This Activity-owned map contains no grants or aliases.
    private val twitchBroadcasterRetryGate = TwitchBroadcasterRetryGate()
    private var diagnostics = FailureReporter.NONE
    private var playbackAvailable by mutableStateOf(true)
    private var recoveryMessage by mutableStateOf<String?>(null)
    private var hasRecovery by mutableStateOf(false)
    private var recoveryDialog: AlertDialog? = null
    private var exitConfirmation: AlertDialog? = null
    private var restartFailed = false
    private val recoveryObserver: () -> Unit = { handler.post { updateRecoveryState() } }
    private var restartOperation: () -> Unit = { restartPrototypeProcess(this, useCachedAbema, pickerAssignments) }

    private fun feedDiagnostics(index: Int, attempt: Long? = null): FailureReporter {
        val reporter = diagnostics.forSlot(if (index == 0) FailureSlot.A else FailureSlot.B)
        if (attempt == null) return reporter
        val run = epoch.get()
        val retry = feedRetries[index]
        return reporter.withNativeEvidence { _, stage, evidence ->
            val observation = EarlyTransportFailure(run, retry, attempt, SystemClock.elapsedRealtime(), stage, evidence)
            handler.post {
                if (epoch.get() == run && feedRetries[index] === retry && retry.current(attempt))
                    earlyTransportFailures.set(index, observation)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        appliedConfiguration = Configuration(resources.configuration)
        pickerAssignments = restoreConfiguredFeedAssignments(savedInstanceState != null,
            savedInstanceState?.getString("prototype.feed.a"), savedInstanceState?.getString("prototype.feed.b"),
            savedInstanceState?.getString("prototype.episode.a"), savedInstanceState?.getString("prototype.episode.b"))
        var preferCurrentSelection = savedInstanceState != null
        var persistCurrentSelection = savedInstanceState != null &&
            (savedInstanceState.getString("prototype.feed.a") == null || pickerAssignments.a != null) &&
            (savedInstanceState.getString("prototype.feed.b") == null || pickerAssignments.b != null)
        if (android.os.Build.VERSION.SDK_INT < 28) { finish(); return }
        if (savedInstanceState == null) {
            when (val checkpoint = ConfiguredRecoveryCheckpoint(noBackupFilesDir, useCachedAbema).consume()) {
                ConfiguredRecoveryCheckpoint.Result.Absent -> Unit
                is ConfiguredRecoveryCheckpoint.Result.Restored -> {
                    pickerAssignments = checkpoint.assignments
                    preferCurrentSelection = true
                    persistCurrentSelection = true
                }
                ConfiguredRecoveryCheckpoint.Result.Invalid -> {
                    preferCurrentSelection = true
                    persistCurrentSelection = false
                    pickerAssignments = ConfiguredFeedAssignments(null, null)
                    recoveryState.fail(PrototypeRecoveryKind.PICKER_RESTORE_FAILED)
                }
            }
        }
        pickerSelectionRestore = ViewerSelectionRestore(preferCurrentSelection)
        persistRestoredSelection = persistCurrentSelection
        initializeDiagnostics()
        if (!profileConfigured) {
            if (useCachedAbema) configureAbemaCachedPlaybackProfile(this)
            else WebView.setDataDirectorySuffix("prototype-player")
            profileConfigured = true
        }
        net.fstab.tachiai.platform.web.DeveloperAccess.configureWebInspection()
        onBackPressedDispatcher.addCallback(this) {
            when (viewerBackAction(viewer?.handleBack() == true, budget != null,
                viewer?.visibility == View.VISIBLE, startingPlayback)) {
                ViewerBackAction.HANDLED -> Unit
                ViewerBackAction.CONFIRM_STOP -> confirmStopToPicker()
                ViewerBackAction.STOP -> stopToPicker(PlaybackNotice.Stopped)
                ViewerBackAction.FINISH -> finish()
            }
        }
        showPicker(null)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("prototype.feed.a", encodeConfiguredFeedChoice(pickerAssignments.a))
        outState.putString("prototype.feed.b", encodeConfiguredFeedChoice(pickerAssignments.b))
        outState.putString("prototype.episode.a", pickerAssignments.aEpisode?.encode())
        outState.putString("prototype.episode.b", pickerAssignments.bEpisode?.encode())
        super.onSaveInstanceState(outState)
    }

    private fun initializeDiagnostics() {
        diagnostics = if (routesPending || routeCleanupPending || routeCleanupFailed || webRoute.busy || (useCachedAbema && cachedCleanup.unavailable))
            routeDiagnostics else FailureDiagnostics.create(this)
    }

    private fun showPicker(message: String?, keepExitConfirmation: Boolean = false) {
        // An asynchronous startup status cannot replace a viewer that still
        // owns players. Intentional navigation disposes that viewer first.
        if (budget != null) return
        // A startup that ended without a viewer leaves nothing to stop.
        if (!startingPlayback && !keepExitConfirmation) exitConfirmation?.let { exitConfirmation = null; it.dismiss() }
        val previous = root
        root = null; progress = null; returnButton = null
        ViewerMainSteps.time("pickerOrientation") { requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED }
        ViewerMainSteps.time("pickerSystemBars") { styleSystemBars(false) }
        // Timed apart from composing (#769): detaching the viewer's views.
        ViewerMainSteps.time("pickerDetachViewer") { (previous?.parent as? ViewGroup)?.removeView(previous) }
        // The picker kept behind the viewer is shown again and updated in place
        // (#790); its recomposition runs in the next frame. Only the first
        // picker, or one after recreation, is composed new here.
        ViewerMainSteps.time<Unit>("pickerCompose") {
            revealKeptPicker(findViewById(android.R.id.content)); pickerCovered = false
            syncPickerLive(resumed.get())
            setContent { TachiaiPrototypeTheme { PrototypeSourcePicker(pickerMessages(setupMessage, message, pickerSelectionMessage)
                .joinToString("\n") { it.render() }.ifBlank { null },
            onConnections = { startActivity(Intent(this, ConnectionProfilesActivity::class.java)) },
            setupReady = setupReady, providerInstances = providerInstances, configuredSources = configuredSources,
            initialAssignments = pickerAssignments, onAssignmentsChanged = ::rememberPickerAssignments,
            assignmentRestoreGeneration = pickerRestoreGeneration, episodes = pickerEpisodes, liveStatus = pickerLive::status,
            onProviders = { startActivity(Intent(this, ProvidersActivity::class.java)) },
            onScreenSharing = { target -> openScreenSharingTarget(target,
                { packageManager.getLaunchIntentForPackage(GOOGLE_HOME_PACKAGE) }, ::startActivity) },
            onOpenSourceLicenses = { startActivity(Intent(this, OpenSourceLicensesActivity::class.java)) },
            onDeveloperTools = if (BuildConfig.DEBUG) ({ startActivity(Intent(this, net.fstab.tachiai.MainActivity::class.java)
                .putExtra("net.fstab.tachiai.extra.NATIVE_ACCESS_PROBE", true)) }) else null,
            obsoleteSetup = obsoleteSetup, onResetStreamSettings = ::resetStreamSettings,
            playbackAvailable = playbackAvailable, recoveryMessage = recoveryMessage,
            onRecovery = if (hasRecovery) ({ showRecoveryDialog(true) }) else null,
            startingPlayback = startingPlayback, setupLoaded = setupLoaded, covered = pickerCovered, covers = pickerCovers, onWatch = ::watch) } } }
    }

    private fun updateRecoveryState() {
        cleanupRecovery(routeCleanupFailed, cleanupFailed)?.let { recoveryState.fail(PrototypeRecoveryKind.of(it)) }
        val incident = recoveryState.incident
        // What holds playback and the recovery line are the shared core's (#991).
        val block = pickerPlaybackBlock(incident?.kind?.code, routesPending || routeCleanupPending || webRoute.busy ||
            (useCachedAbema && cachedCleanup.unavailable), saving = false)
        hasRecovery = block.recoveryOptions
        playbackAvailable = block.playbackAvailable
        recoveryMessage = block.line?.render()
        if (incident?.restarting == true) dismissRecoveryDialog()
        else if (!disposing && incident?.acknowledged == false) showRecoveryDialog(false)
    }

    private fun showRecoveryDialog(explicit: Boolean) {
        val incident = recoveryState.incident ?: return
        if (!resumed.get() || !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) || isFinishing || isDestroyed ||
            incident.restarting || (!explicit && incident.acknowledged) || recoveryDialog != null) return
        recoveryDialog = AlertDialog.Builder(this)
            .setTitle(PickerLine.RecoveryRequired.render())
            .setMessage(pickerRecoveryBody(incident.kind.message, incident.kind.code, restartFailed).render())
            .setNegativeButton(PickerLine.Ignore.render()) { _, _ -> recoveryState.ignore(incident.id) }
            .setPositiveButton(SettingsLine.Restart.render()) { _, _ -> restartRecovery(incident.id) }
            .setOnCancelListener { recoveryState.ignore(incident.id) }
            .create().also { dialog ->
                dialog.setOnDismissListener { if (recoveryDialog === dialog) recoveryDialog = null }
                dialog.show()
            }
    }

    private fun dismissRecoveryDialog() {
        recoveryDialog?.dismiss()
        recoveryDialog = null
    }

    private fun restartRecovery(id: Long) {
        if (!recoveryState.beginRestart(id)) return
        dismissRecoveryDialog()
        try {
            restartOperation()
        } catch (error: Exception) {
            diagnostics.report(FailureStage.RECOVERY_RESTART, error)
            restartFailed = true
            recoveryState.restartFailed(id)
            handler.post { showRecoveryDialog(true) }
        }
    }

    private var systemBarsVideo = false
    private var appliedConfiguration: Configuration? = null
    @Suppress("DEPRECATION") // Pre-enforced-edge-to-edge Android still uses explicit bar colours.
    private fun styleSystemBars(video: Boolean) {
        systemBarsVideo = video
        val light = !video && resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK != Configuration.UI_MODE_NIGHT_YES
        val color = if (video) android.graphics.Color.BLACK else getColor(R.color.prototype_background)
        window.statusBarColor = color
        window.navigationBarColor = color
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    private fun rememberPickerAssignments(assignments: ConfiguredFeedAssignments) {
        pickerAssignments = assignments
        pickerSelectionRestore.userChanged()
        val revision = ++pickerSelectionRevision
        val app = applicationContext
        selectionPersistence.execute {
            val saved = runCatching { viewerSelectionStore(app).save(assignments) }.isSuccess
            handler.post {
                if (!isDestroyed && pickerSelectionRevision == revision)
                    pickerSelectionMessage = if (saved) null else noticeLine(PlaybackNotice.ChoicesUnsaved)
            }
        }
    }

    private fun watch(assignments: ConfiguredFeedAssignments) {
        rememberPickerAssignments(assignments)
        watchScoped(assignments, null)
    }

    private fun watchScoped(assignments: ConfiguredFeedAssignments, capturedPlan: ProviderInstanceRoutePlan?) {
        if (checkingAccount || budget != null || !resumed.get() || isFinishing || isDestroyed) return
        if (!setupReady) { showPicker(noticeLine(PlaybackNotice.SetupUnavailable)); return }
        // The page comparison's ABEMA list holds only its fixed channel/episode samples.
        val resolved = resolveConfiguredPrototypeSelection(assignments, configuredSources, providerInstances,
            allowConfiguredAbemaSlots = useCachedAbema,
            allowCollectionEpisodes = net.fstab.tachiai.presentation.collectionEpisodesAvailable)
        if (resolved is ConfiguredPrototypeSelectionResult.Failure) {
            showPicker(configuredSelectionMessage(resolved.reason)); return
        }
        val selected = (resolved as ConfiguredPrototypeSelectionResult.Ready).selection
        val check = ++accountCheckRevision
        retireStartupScopes()
        checkingAccount = true
        showPicker(noticeLine(PlaybackNotice.CheckingConnections))
        worker.execute {
            fun instances() = providerInstanceStore(this).read { legacyProviderSettings(this) }
            val pools = captureProviderInstanceRoutePools(selected, ::instances, connectionProfileStore(this)::snapshot)
            val validatedTwitch = mutableMapOf<String, TwitchCatalogReadOnlyValidation>()
            fun active() = check == accountCheckRevision && resumed.get() && !isFinishing && !isDestroyed
            val effective = pools.mapValues { (id, captured) -> runCatching {
                val pool = captured.getOrThrow()
                check(ProviderStartupScopeCleanup.awaitReady(id, SystemClock.elapsedRealtime() + ROUTE_STARTUP_LIMITS.scopeCleanupWaitMs, ::active) ==
                    ProviderStartupCleanupAdmission.READY)
                val startupStatus = ViewerStartupStatus(
                    post = { action -> handler.post(action) }, current = ::active,
                    checking = { checkingAccount }, viewerOpen = { budget != null },
                    show = { status -> showPicker(providerStartupStatus(status)) })
                startupStatus.onDiscard = { status ->
                    if (active() && budget != null && status.phase == net.fstab.tachiai.platform.network.ProviderStartupPhase.CANCELLED)
                        diagnostics.reportCategory(FailureStage.STARTUP_STATUS_IGNORED, FailureCategory.CANCELLED)
                }
                val startup = androidProviderRouteStartup(this, pool, startupStatus::publish)
                val registered = synchronized(startupLock) {
                    if (!active()) false else { startupScopes = startupScopes + (id to startup); true }
                }
                if (!registered) { ProviderStartupScopeCleanup.retire(id, startup); error("Startup stopped") }
                if (capturedPlan != null) {
                    val previous = checkNotNull(capturedPlan.effective[id]).getOrThrow()
                    check(previous.poolProof == pool.proof)
                    check(startup.holdForMutation(previous.proof) is ProviderStartupResult.HeldForMutation)
                }
                val result = if (pool.configuredInstance.service == PrototypeService.ABEMA) {
                    if (useCachedAbema) prepareAndroidAbemaViewerStartup(this, startup, ::active)
                    else startup.holdFirstForMutation()
                } else prepareAndroidTwitchCatalogStartup(this, id, startup, ::active)
                when (result) {
                    is ProviderStartupResult.Ready -> {
                        if (pool.configuredInstance.service == PrototypeService.TWITCH)
                            validatedTwitch[id] = checkNotNull((result.value as? TwitchCatalogStartupReceipt)?.startupValidation)
                        result.owner
                    }
                    is ProviderStartupResult.HeldForMutation -> result.owner
                    is ProviderStartupResult.Failed ->
                        throw ProviderStartupStopped(result.failure, pool.attemptedRoute(startup.progress))
                }
            } }
            val plan = effectiveRoutePlan(selected, effective)
            handler.post {
                if (check != accountCheckRevision || !resumed.get() || isFinishing || isDestroyed) return@post
                startupTwitchValidation = validatedTwitch.toMap()
                if (!plan.abemaCompatible) {
                    checkingAccount = false
                    retireStartupScopes()
                    showPicker(noticeLine(PlaybackNotice.RoutesIncompatible))
                    return@post
                }
                val abema = selected.feeds.filter { it.service == PrototypeService.ABEMA }.map { it.instanceId }.distinct()
                val targets = abema.mapNotNull { id -> plan.effective[id]?.getOrNull()?.let {
                    net.fstab.tachiai.provider.abema.account.AbemaReadinessTarget(id, it.proof)
                } }
                // Failed owners remain in the plan for per-feed failure. Only
                // successfully captured ABEMA owners can enter readiness; a
                // failed ABEMA startup must not discard a healthy Twitch feed.
                if (targets.isEmpty()) {
                    checkingAccount = false
                    watchReady(assignments, plan)
                    return@post
                }
                accountReadiness.ensure(targets, renewing = {
                    if (check == accountCheckRevision && resumed.get() && !isFinishing && !isDestroyed)
                        showPicker(ABEMA_ACCOUNT_RENEWING_MESSAGE)
                }) { result ->
                    if (check != accountCheckRevision || !resumed.get() || isFinishing || isDestroyed) return@ensure
                    checkingAccount = false
                    when (result) {
                        AbemaAccountReadinessResult.READY -> {
                            pendingAccountSelection = null; pendingAccountPlan = null
                            watchReady(assignments, plan)
                        }
                        AbemaAccountReadinessResult.HANDOFF -> {
                            pendingAccountSelection = assignments
                            pendingAccountPlan = plan
                            showPicker(ABEMA_ACCOUNT_RENEWING_MESSAGE)
                        }
                        else -> {
                            pendingAccountSelection = null
                            pendingAccountPlan = null
                            retireStartupScopes()
                            showPicker(abemaAccountReadinessMessage(result))
                        }
                    }
                }
            }
        }
    }

    private fun watchReady(assignments: ConfiguredFeedAssignments, routePlan: ProviderInstanceRoutePlan) {
        try { openPreparedViewer(assignments, routePlan) }
        finally { if (budget == null) retireStartupScopes() }
    }

    private fun openPreparedViewer(assignments: ConfiguredFeedAssignments, routePlan: ProviderInstanceRoutePlan) {
        pickerAssignments = assignments
        updateRecoveryState()
        if (recoveryState.incident != null) {
            diagnostics.blocked(if (routeCleanupFailed) FailureStage.ROUTE_BLOCKED else FailureStage.VIEWER_BLOCKED)
            showPicker(null); showRecoveryDialog(true); return
        }
        if (!setupReady) { showPicker(noticeLine(PlaybackNotice.SetupUnavailable)); return }
        if (routesPending || routeCleanupPending || routeCleanupFailed || webRoute.busy || (useCachedAbema && cachedCleanup.unavailable)) {
            if (cleanupFailed || routeCleanupFailed) routeDiagnostics.blocked(FailureStage.ROUTE_BLOCKED)
            showPicker(noticeLine(if (cleanupFailed || routeCleanupFailed) PlaybackNotice.RouteCleanupUnconfirmed
                else PlaybackNotice.RouteStoppingRetry))
            return
        }
        val resolved = resolveConfiguredPrototypeSelection(assignments, configuredSources, providerInstances,
            allowConfiguredAbemaSlots = useCachedAbema,
            allowCollectionEpisodes = net.fstab.tachiai.presentation.collectionEpisodesAvailable)
        if (resolved is ConfiguredPrototypeSelectionResult.Failure) {
            showPicker(configuredSelectionMessage(resolved.reason)); return
        }
        resolved as ConfiguredPrototypeSelectionResult.Ready
        val selected = resolved.selection
        selection = selected
        activeConfiguredSources = resolved.sourceSlots
        activeInstances = providerInstances.toList()
        dispose(retainStartups = true)
        if (cleanupFailed) {
            updateRecoveryState()
            diagnostics.blocked(FailureStage.VIEWER_BLOCKED)
            showPicker(noticeLine(PlaybackNotice.StoppedCleanupUnconfirmed)); return
        }
        diagnostics = diagnostics.newSession()
        if (useCachedAbema) {
            cachedRun = cachedCleanup.begin(diagnostics)
            if (cachedRun == null) { showPicker(noticeLine(PlaybackNotice.RouteStoppingRetry)); return }
        }
        val run = epoch.incrementAndGet()
        qualitySession = ViewerQualityState(activeConfiguredSources.map { it?.choice }, qualityDefaults)
        fun active() = resumed.get() && epoch.get() == run && !isFinishing
        val sharedBudget = NativePlaybackBudget.continuous(::active)
        budget = sharedBudget
        loadPairOffset(selected, run)
        loadReplayPositions(selected, run)
        failures.fill(null); prepared.fill(false); initialCatchUp.fill(false); catchUpDeadline.fill(0)
        feedRetries = List(2) { FeedRetryState() }; retryDeadline.fill(0); replayResumeLoads.fill(null)
        automaticRecovery = List(2) { FeedAutoRecoveryState() }; retryAccountReady.fill(false)
        waiting = List(2) { FeedWaitingState() }; waitingLookup.fill(false); airing = List(2) { FeedAiringLookup() }
        frameTextAiring.fill(null); frameTextSide = null
        retryIntentPolicy = ViewerRetryIntentPolicy()
        retryAccountCheck = null
        setPlaybackIntent(true, PlaybackHealthIntent.STARTUP); lastAuthorizationPoll = 0; lastSample = 0
        lastHealthSampleMs = 0
        healthOwners.fill(null); healthSignatures.fill(null)
        healthTrackers.forEach { it.reset() }
        repeat(2) { earlyTransportFailures.set(it, null) }
        lastTimingSample = 0; lastTimingStatus = null
        styleSystemBars(false)
        val frame = FrameLayout(this).apply { setBackgroundColor(getColor(R.color.prototype_background)) }
        val setup = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        ViewCompat.setOnApplyWindowInsetsListener(setup) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val margin = (16 * resources.displayMetrics.density).toInt()
            view.setPadding(bars.left + margin, bars.top + margin, bars.right + margin, bars.bottom + margin); insets
        }
        setup.addView(nativePageHeading(this, preparingFeedsText(PreparingFeedsLine.Heading).render(),
            preparingFeedsText(PreparingFeedsLine.BackToSources).render()) { stopToPicker(PlaybackNotice.Stopped) })
        progress = TextView(this).apply { textSize = 18f; setTextColor(getColor(R.color.prototype_text)) }.also { setup.addView(it) }
        setup.addView(TextView(this).apply {
            text = preparingFeedsText(PreparingFeedsLine.Notice(selected.isPair, useCachedAbema)).render()
        })
        setup.addView(nativePageHeading(this, viewerText(ViewerLine.Viewer).render(), viewerText(ViewerLine.ReturnToViewer).render()) { styleSystemBars(true); viewer?.open() }.also { heading ->
            returnButton = heading.getChildAt(0).apply { isEnabled = false }
        })
        frame.addView(setup, FrameLayout.LayoutParams(-1, -1))
        root = frame
        ViewerMainSteps.time("startSetupView") {
            // The picker stays composed behind the viewer (#790).
            pickerCovered = hideKeptPicker(findViewById(android.R.id.content))
            if (pickerCovered) pickerCovers++
            addContentView(frame, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        ViewerMainSteps.time("startCreateViewer") { createViewer() }
        prepareRoutes(selected, sharedBudget, run, setup, routePlan)
        updateProgress()
        handler.post(ticker)
    }

    // The process route engine plans the run (R5, R6): it revalidates each
    // instance's selected route against a fresh settings read, checks ABEMA's
    // shared route and holds the routes, which are created here. Its plan
    // failures arrive as FailFeeds and its shared route as ApplySharedRoute.
    private fun newRouteRun(): ViewerRouteRun = ViewerRouteRun(RouteOwnershipEngine.process, SystemClock::elapsedRealtime,
        { action -> handler.post(action) }, { Looper.myLooper() == Looper.getMainLooper() }, ::carryRouteEffects)

    private fun prepareRoutes(selected: ConfiguredPlaybackSelection, sharedBudget: NativePlaybackBudget, run: Long, setup: LinearLayout,
        capturedPlan: ProviderInstanceRoutePlan) {
        val preparation = RoutePreparation(diagnostics).also { routePreparation = it }
        val ownedRun = cachedRun
        ownedRun?.let { cachedCleanup.preparation(it, preparation::cancel) }
        routeDiagnostics = diagnostics
        routesPending = true
        recoveryState.notifyChanged()
        val routeRun = newRouteRun().also { this.routeRun = it; routePlan = capturedPlan }
        val settingsRead = androidRouteSettingsRead(this)
        worker.execute {
            try {
            val scopes = synchronized(startupLock) { startupScopes.toMap() }
            val started = routeRun.start(selected.slots.mapIndexedNotNull { index, feed -> feed?.let {
                RouteFeedSlot(routeRun.feed(index), it.instanceId, it.service.toRouteService())
            } }, scopes.map { (id, scope) -> RunScope(id, scope.scopeId) }, settingsRead)
            val stop = started.filterIsInstance<RouteEffect.StopViewer>().firstOrNull()
            if (stop != null) {
                handler.post {
                    ownedRun?.let { cachedCleanup.prepared(it, preparation.cleanupConfirmed) }
                    routesPending = false
                    recoveryState.notifyChanged()
                    if (sharedBudget.active && epoch.get() == run) stopToPicker(viewerStopNotice(stop.reason, starting = true))
                }
                return@execute
            }
            val registry = RouteSessionRegistry { profile ->
                check(sharedBudget.active)
                if (ownedRun == null) RouteSession.create(profile, preparation)
                else {
                    var partial: CachedViewerRouteBackend? = null
                    RouteSession.createRetained(profile, preparation, ownBackend = { backend ->
                        CachedViewerRouteBackend(backend).also {
                            partial = it
                            cachedCleanup.route(ownedRun, it)
                        }
                    }).also { route -> cachedCleanup.route(ownedRun, route, partial) }
                }
            }
            // StartRoute: one session per held configuration, shared by its
            // instances. Instances the plan failed have no route.
            val owners = routeRun.state?.owners.orEmpty()
            val results = selected.feeds.distinctBy { it.instanceId }.mapNotNull { feed ->
                val owner = owners.firstOrNull { it.instanceId == feed.instanceId } ?: return@mapNotNull null
                feed.instanceId to runCatching {
                    check(scopes[feed.instanceId]?.canContinue() == true)
                    val effective = checkNotNull(capturedPlan.effective[feed.instanceId]).getOrThrow()
                    check(effective.proof == owner.candidate.proof)
                    val profile = effective.profile
                    if (feed.service == PrototypeService.ABEMA && !useCachedAbema && profile != null)
                        error("Historical page comparison has no imported route support")
                    effective to registry.acquire(profile)
                }
            }.toMap()
            handler.post {
                ownedRun?.let { cachedCleanup.prepared(it, preparation.cleanupConfirmed) }
                val created = results.mapNotNull { it.value.getOrNull()?.second }.distinct()
                val startupStopped = results.any { (id, result) -> result.isSuccess && scopes[id]?.canContinue() != true }
                if (!sharedBudget.active || epoch.get() != run || isDestroyed || isFinishing || !preparation.cleanupConfirmed ||
                    startupStopped || (ownedRun != null && !cachedCleanup.current(ownedRun))) {
                    if (ownedRun != null) {
                        cachedCleanup.end(ownedRun)
                        routesPending = false
                        recoveryState.notifyChanged()
                        if (startupStopped && sharedBudget.active && epoch.get() == run && !isDestroyed && !isFinishing)
                            stopToPicker(viewerStopNotice(ViewerStop.PROVIDER_CONNECTION_STOPPED, starting = true))
                        return@post
                    }
                    closeRoutesAsync(created) { accepted ->
                        routesPending = false
                        if (!accepted || !preparation.cleanupConfirmed) {
                            routeCleanupFailed = true; routeCleanupPending = true; cleanupFailed = true
                            if (sharedBudget.active && epoch.get() == run && !isDestroyed && !isFinishing)
                                stopToPicker(PlaybackNotice.RouteCleanupUnconfirmed)
                        }
                        else if (startupStopped && sharedBudget.active && epoch.get() == run && !isDestroyed && !isFinishing)
                            stopToPicker(viewerStopNotice(ViewerStop.PROVIDER_CONNECTION_STOPPED, starting = true))
                        updateRecoveryState(); recoveryState.notifyChanged()
                    }
                    return@post
                }
                routesPending = false
                recoveryState.notifyChanged()
                val ready = results.mapNotNull { (id, result) -> result.getOrNull()?.let { id to it } }.toMap()
                routes = ready.mapValues { (_, value) -> value.second }
                routeOwners = ready.mapValues { (_, value) -> value.first }
                routeProfiles = routeOwners.mapValues { (_, owner) -> Result.success(owner.profile) }
                routeChoices = routeOwners.mapValues { (_, owner) -> owner.choice }
                // A route that could not be created fails its feeds here.
                results.filterValues { it.isFailure }.keys.forEach { instanceId ->
                    val route = capturedPlan.attemptedRoute(instanceId)
                    val startup = capturedPlan.startupRejection(instanceId)
                    selected.slots.forEachIndexed { index, feed -> if (feed != null && feed.instanceId == instanceId)
                        failFeed(index, providerStartupFeedFailure(feed.service, startup, route)) }
                }
                // The plan's failures, then Twitch, then ABEMA behind its shared route.
                carryRouteEffects(routeRun, started.filterIsInstance<RouteEffect.FailFeeds>())
                createFeeds(selected, sharedBudget, run, setup, setOf(PrototypeService.TWITCH))
                val apply = started.filterIsInstance<RouteEffect.ApplySharedRoute>().firstOrNull()
                val abema = apply?.let { routeForKey(it.route) }
                if (apply != null && useCachedAbema && abema != null) {
                    checkNotNull(ownedRun).let(cachedCleanup::proxyWillChange)
                    var completed = false
                    fun complete(accepted: Boolean) {
                        if (completed) return
                        completed = true
                        if (sharedBudget.active && epoch.get() == run && this.routeRun === routeRun) {
                            // A refused route fails the ABEMA feeds (the engine's FailFeeds).
                            routeRun.send(RouteEvent.SharedRouteApplied(routeRun.run, null, accepted))
                            if (accepted) createFeeds(selected, sharedBudget, run, setup, setOf(PrototypeService.ABEMA))
                        }
                    }
                    try { ViewerMainSteps.time("startRouteInstall") { webRoute.install(abema, ::complete, diagnostics) } }
                    catch (error: Throwable) {
                        diagnostics.report(FailureStage.WEB_ROUTE_INSTALL, error)
                        complete(false)
                    }
                    handler.postDelayed({
                        if (!completed && sharedBudget.active && epoch.get() == run)
                            diagnostics.report(FailureStage.ROUTE_INSTALL_TIMEOUT)
                        complete(false)
                    }, VIEWER_LIMITS.routeInstallMs.toLong())
                } else {
                    // The page comparison installs no proxy.
                    if (apply != null) routeRun.send(RouteEvent.SharedRouteApplied(routeRun.run, null, true))
                    createFeeds(selected, sharedBudget, run, setup, setOf(PrototypeService.ABEMA))
                }
            }
            } catch (error: Throwable) {
                if (ownedRun == null) throw error
                diagnostics.report(FailureStage.ROUTE_PREPARATION, error)
                handler.post {
                    ownedRun?.let { cachedCleanup.prepared(it, preparation.cleanupConfirmed); cachedCleanup.end(it) }
                    routesPending = false
                    if (sharedBudget.active && epoch.get() == run) stopToPicker(PlaybackNotice.RoutePreparationFailed)
                    recoveryState.notifyChanged()
                }
            }
        }
    }

    // The session the run holds for a route configuration (the engine's RouteKey).
    private fun routeKey(instanceId: String): String? = routes[instanceId]?.let {
        routeProfiles[instanceId]?.getOrNull()?.let(::routeConfigurationKey) ?: SYSTEM_ROUTE_CONFIGURATION
    }
    private fun routeForKey(key: String): RouteSession? =
        switchRoutes[key] ?: routes.keys.firstOrNull { routeKey(it) == key }?.let(routes::get)

    // A cleanup names playback only while a playing viewer retires its feeds.
    private fun viewerStopNotice(reason: ViewerStop, starting: Boolean): PlaybackNotice =
        coreViewerStopNotice(reason, !starting && routeRetiring != null)
    private fun noticeLine(notice: PlaybackNotice): String = playbackNoticeText(notice).render()

    private fun createFeeds(selected: ConfiguredPlaybackSelection, sharedBudget: NativePlaybackBudget, run: Long, setup: LinearLayout,
        providers: Set<PrototypeService>, slots: Set<Int> = setOf(0, 1)) {
        val ownedRun = cachedRun
        fun active() = resumed.get() && epoch.get() == run && !isFinishing &&
            (ownedRun == null || cachedCleanup.current(ownedRun))
        if (!active()) return
        val created = mutableListOf<Pair<Int, PrototypeFeedSession>>()
        selected.slots.forEachIndexed { index, selectedSource ->
            val source = selectedSource ?: return@forEachIndexed
            if (index !in slots || source.service !in providers || failures[index] != null || sessions[index] != null) return@forEachIndexed
            val attemptState = feedRetries[index]
            val attempt = attemptState.newAttempt()
            earlyTransportFailures.set(index, null)
            // A fresh waiting period's first check may ask for a schedule once
            // (the shared core's rule, #1557).
            val lookup = waiting[index].lookup(source.service.toCore())
            val startLookup = lookup.startLookup
            waitingLookup[index] = lookup.lookedUp
            fun currentAttempt() = active() && feedRetries[index] === attemptState && attemptState.current(attempt)
            try {
                val replay = source.kind == PrototypePlaybackKind.REPLAY
                val events: (PrototypeFeedEvent) -> Unit = { event ->
                    if (currentAttempt() && failures[index] == null) {
                        viewer(ViewerDiagnostic.FeedEvent(if (index == 0) FeedSide.A else FeedSide.B, source.diagnosticName, event.name))
                        // The shared core's failure for the event (#1557); a failed or
                        // stopped session's own failure comes first.
                        val reason = feedSessionEventFailure(FeedSessionEvent.valueOf(event.name))
                        if (reason == null) updateProgress()
                        else failFeed(index, sessions[index]?.failure?.takeIf { event != PrototypeFeedEvent.NETWORK_APPROVAL_REQUIRED }
                            ?: PrototypeFeedFailure(reason))
                    }
                }
                val startupScope = checkNotNull(synchronized(startupLock) { startupScopes[source.instanceId] })
                val feedActive = { currentAttempt() && failures[index] == null && startupScope.canContinue() }
                val abemaOwnership = if (source.service == PrototypeService.ABEMA && useCachedAbema)
                    checkNotNull(routeOwners[source.instanceId]).let { owner ->
                        androidAbemaEpisodePlaybackOwnership(this, owner.effectiveInstance, owner.profile,
                            feedActive, feedDiagnostics(index), expectedProof = owner.proof,
                            followRun = routeRun?.let { routeOwnerCheck(it, index, source.instanceId, owner) })
                    } else null
                val session = ViewerMainSteps.time("startFeedSession") { when (source.service) {
                    PrototypeService.ABEMA -> if (useCachedAbema) CachedPrototypeAbemaSession(this, replay, feedActive, events,
                        route = checkNotNull(routes[source.instanceId]), diagnostics = feedDiagnostics(index, attempt),
                        onHelperCreated = { helper -> cachedCleanup.helper(checkNotNull(ownedRun), helper,
                            { ViewerMainSteps.time("helperDestroy") { helper.destroy() } }) { !helper.cleanupFailed } },
                        onCleanupChanged = { cleanupHandler.post { ownedRun?.let(cachedCleanup::feedCleanupChanged) } },
                        episodeResource = source.resource.takeIf { replay && it.kind == "episode" },
                        channelResource = source.resource.takeIf { !replay },
                        slotResource = source.resource.takeIf { it.kind == "slot" },
                        continuousSlotPlayback = source.resource.kind == "slot",
                        ownership = abemaOwnership,
                        routeOwnership = abemaOwnership,
                        // #598 stage 1: opt-in development switch, a marker file
                        // created with `run-as`. Ordinary builds keep the WebView helper.
                        useIsolateHelper = BuildConfig.DEBUG &&
                            java.io.File(noBackupFilesDir, "abema-isolate-helper").exists())
                        else comparisonAbemaSession(source.resource, replay, feedActive, events, feedDiagnostics(index))
                    PrototypeService.TWITCH -> {
                        val instanceId = source.instanceId
                        val route = checkNotNull(routes[instanceId])
                        val profile = checkNotNull(routeProfiles[instanceId]).getOrThrow()
                        val routeChoice = checkNotNull(routeChoices[instanceId])
                        val ownerProof = checkNotNull(routeOwners[instanceId]).proof
                        val startupValidation = startupTwitchValidation[instanceId].takeUnless { attemptState.retrying }
                        // R6, R12: the feed's connection follows the run's route.
                        val followRun = routeRun?.let { routeOwnerCheck(it, index, instanceId, checkNotNull(routeOwners[instanceId])) }
                        val preparation = {
                            CatalogTwitchPreparation(this, instanceId, profile, routeChoice, feedActive,
                                openConnection = route::open, expectedOwnerProof = ownerProof, followRun = followRun,
                                startupValidation = startupValidation)
                        }
                        if (supportedConfiguredTwitchBroadcaster(source.resource)) {
                            configuredTwitchBroadcasterSession(this, source.resource, feedActive, events,
                                liveIdentityResolverFactory = {
                                    // Its live check also updates the picker (#1223).
                                    pickerLive.reporting(instanceId, androidTwitchLiveIdentityResolver(this, instanceId, profile, feedActive,
                                        twitchBroadcasterRetryGate, expectedRoute = routeChoice,
                                        expectedOwnerProof = ownerProof, followRun = followRun))
                                }, openConnection = route::open,
                                diagnostics = feedDiagnostics(index, attempt), preparationFactory = preparation,
                                onCleanupChanged = { cleanupHandler.post { ownedRun?.let(cachedCleanup::feedCleanupChanged) } },
                                waitingStartLookup = startLookup)
                        } else PrototypeTwitchSession(this, replay, source.resource.identity, feedActive, events,
                            openConnection = route::open, preparationFactory = preparation,
                            diagnostics = feedDiagnostics(index, attempt),
                            onCleanupChanged = { cleanupHandler.post { ownedRun?.let(cachedCleanup::feedCleanupChanged) } })
                    }
                } }
                sessions = sessions.toMutableList().also { it[index] = session }
                ownedRun?.let { cachedCleanup.feed(it, index, session,
                    pending = { when (session) {
                        is CachedPrototypeAbemaSession -> session.cleanupPending
                        is PrototypeTwitchSession -> session.cleanupPending
                        else -> false
                    } },
                    knownFailed = { session.cleanupFailed }) {
                    when (session) {
                        is CachedPrototypeAbemaSession -> session.cleanupConfirmed
                        is PrototypeTwitchSession -> session.cleanupConfirmed
                        else -> !session.cleanupFailed
                    }
                } }
                created += index to session
                session.providerView?.let { page ->
                    if (useCachedAbema) {
                        // Runtime only: no provider page/video or interactive consent UI.
                        page.visibility = View.INVISIBLE
                        setup.addView(page, LinearLayout.LayoutParams(1, 1))
                    } else {
                        setup.addView(TextView(this).apply { text = sourceLabel(index) })
                        setup.addView(page, LinearLayout.LayoutParams(-1, 0, 1f))
                    }
                }
            } catch (error: Exception) {
                feedDiagnostics(index).report(FailureStage.FEED_CONSTRUCT, error)
                failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_FAILED))
            }
        }
        created.forEach { (index, host) ->
            try { ViewerMainSteps.time("startFeedPrepare") { host.prepare(sharedBudget.child()) } }
            catch (error: Exception) {
                feedDiagnostics(index).report(FailureStage.FEED_PREPARE, error)
                failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_FAILED))
            }
        }
        updateProgress()
    }

    private fun updateProgress() {
        progress?.text = (selection ?: return).slots.mapIndexedNotNull { index, source ->
            if (source == null) return@mapIndexedNotNull null
            val state = failures[index]?.message
                ?: viewerText(if (prepared[index]) ViewerLine.FeedReady else ViewerLine.FeedPreparing).render()
            viewerText(ViewerLine.FeedLine(sourceLabel(index), state)).render()
        }.joinToString("\n")
    }

    private val ticker = object : Runnable {
        override fun run() {
            val currentBudget = budget ?: return
            if (!currentBudget.active) {
                // Nothing checks after the budget ends; stop showing waiting.
                waiting.forEach { it.cancel() }
                selectedSlotIndices().forEach { failFeed(it, PrototypeFeedFailure(PrototypeFailureReason.PLAYBACK_LIMIT)) }
                releaseRoutes()
                focus?.release()
                viewer?.refresh()
                return
            }
            applyDebugRouteFaults()
            processAutomaticRecovery()
            processWaitingChecks()
            processRouteRetirement()
            processRouteSettings()
            processFrameTextAiring()
            repinRouteOwners()
            processFeedRetries(currentBudget)
            if (budget !== currentBudget) return
            sessions.forEachIndexed { index, host ->
                try {
                    if (prepared[index] && selection?.slots?.get(index)?.kind == PrototypePlaybackKind.REPLAY) {
                        rememberedReplayPositionMs(host?.member?.timingSnapshot())?.let(feedRetries[index]::rememberReplay)
                    }
                    // A prepared feed whose player reached the end of its media (#553).
                    val ended = if (!prepared[index] || failures[index] != null) null
                        else endedFeedFailure(host?.member?.timingSnapshot(), selection?.slots?.getOrNull(index)?.kind)
                    if (ended != null) failFeed(index, ended)
                    else if (host?.member != null && !host.canContinue()) failFeed(index, authorizationFailure(index, host))
                    else if (host != null && failures[index] == null && !prepared[index]) prepareViewerSlot(index, host)
                } catch (error: Exception) {
                    feedDiagnostics(index).report(FailureStage.FEED_POLL, error)
                    failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED))
                }
            }
            processRouteNotices()
            updateProgress()
            timingEvidenceRequest?.let { evidence ->
                if (playback?.pair === evidence.pair && evidence.pair.busy) {
                    val currentTargets = evidence.pair.pendingSeekDiagnostics
                    if (currentTargets.isNotEmpty()) evidence.targets = currentTargets
                }
            }
            playback?.poll()
            finishTimingEvidence()
            processPairOffset()
            val available = NativeMixedSide.entries.mapNotNull { playback?.member(it) }
            if (desiredPlaying && playBarrier == null && playback?.busy != true && !pairOffsetBlocksPlay() && available.isNotEmpty() &&
                available.all { it.timingSnapshot()?.let { value -> value.state == Player.STATE_READY && !value.playingAd } == true } &&
                available.any { it.timingSnapshot()?.playWhenReady != true }) {
                ViewerMainSteps.time("startPlay") { playReadyFeeds() }
            }
            viewer?.refresh()
            saveReplayPositions(force = false)
            announceReplayResume()
            val now = SystemClock.elapsedRealtime()
            val timingStatus = playback?.status
            if (timingStatus != lastTimingStatus) {
                lastTimingStatus = timingStatus
                viewer(ViewerDiagnostic.TimingStatus(playback?.statusMessage))
            }
            if (playback?.busy == true && playback?.pair?.delayBuild == null && now - lastTimingSample >= VIEWER_LIMITS.timingCheckMs) {
                lastTimingSample = now
                logTimingSnapshots("CHECK")
                playback?.pair?.pendingSeekDiagnostics?.forEach { target ->
                    viewer(ViewerDiagnostic.TimingTarget(target.side.core(), target.targetClockMs, target.actualClockMs,
                        target.liveClock, target.state))
                }
            }
            // A building delay (#618) can last minutes: one line every 10 s.
            playback?.pair?.delayBuild?.let { build ->
                if (now - lastTimingSample >= VIEWER_LIMITS.delayBuildWaitMs) {
                    lastTimingSample = now
                    viewer(ViewerDiagnostic.DelayBuildWait(build.side.core(), build.remainingMs))
                }
            }
            if (now - lastSample >= VIEWER_LIMITS.feedSampleMs) {
                lastSample = now
                logPairOffsetDrift(now)
                NativeMixedSide.entries.forEach { side ->
                    playback?.member(side)?.timingSnapshot()?.let { value ->
                        viewer(ViewerDiagnostic.FeedSample(side.core(), value.state, value.playing, value.positionMs, value.durationMs))
                        playback?.member(side)?.qualitySnapshot()?.closedLines()?.forEach { quality ->
                            logDiagnostic(Log.DEBUG, DiagnosticTag.VIEWER, diagnosticFields(DiagnosticKey.SLOT to side) + quality)
                        }
                    }
                }
            }
            if (now - lastHealthSampleMs >= VIEWER_LIMITS.healthSampleMs) {
                lastHealthSampleMs = now
                repeat(2) { recordPlaybackHealth(it, PlaybackHealthReason.SAMPLE_STATE_CHANGED) }
            }
            if (now - lastAuthorizationPoll >= VIEWER_LIMITS.authorizationPollMs && sessions.any { it?.member != null } &&
                authorizationPolling.compareAndSet(false, true)) {
                lastAuthorizationPoll = now
                val run = epoch.get()
                val hosts = sessions
                worker.execute {
                    try {
                        hosts.forEachIndexed { index, host ->
                            if (host?.member != null && !runCatching { host.checkAuthorization() }.getOrDefault(false)) handler.post {
                                if (epoch.get() == run && sessions[index] === host)
                                    failFeed(index, authorizationFailure(index, host))
                            }
                        }
                    } finally { authorizationPolling.set(false) }
                }
            }
            publishPairTransport()
            if (budget === currentBudget) handler.postDelayed(this, VIEWER_LIMITS.viewerTickMs.toLong())
        }
    }

    private fun createViewer() {
        // Phones and tablets only (user decision, #1659).
        val outputLost = if (isTelevision(resources.configuration)) null else ::audioOutputLost
        val group = NativePlaybackAudioGroup(this, outputLost) {
            cancelPairOffsetPending(FeedRetryBurstAction.FocusLost)
            setPlaybackIntent(false, PlaybackHealthIntent.FOCUS_LOSS); invalidatePlay(); playback?.focusLost()
            sessions.forEachIndexed { index, host ->
                if (host?.member?.timingSnapshot()?.playWhenReady == true)
                    failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED))
            }
            viewer?.refresh()
        }
        focus = group
        playback = PrototypePlaybackController(group::acquire, admission = { member ->
            sessions.any { host -> host != null && host.member === member && host.canContinue() }
        }, playAllowed = { resumed.get() && desiredPlaying && budget?.active == true }, singleFeed = selection?.isPair == false)
        fun surface() = (layoutInflater.inflate(R.layout.native_viewer_player, root, false) as PlayerView).apply {
            useController = false; keepScreenOn = true
        }
        surfaces = listOf(surface(), surface())
        // The viewer stays awake while open, also while every feed waits (#587).
        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val pane = NativePairViewer(this, surfaces[0], surfaces[1], sourceLabel(0), sourceLabel(1),
            { playback?.pair }, ::playPair, ::pausePair,
            onRelative = { delta -> requestRelativeAdjustment(delta) },
            onCatchUp = ::requestBackToLive,
            onDiagnostics = { pausePair(); viewer?.visibility = View.GONE; styleSystemBars(false) },
            onStop = ::confirmStopToPicker,
            onLandscape = { landscape -> requestedOrientation = if (landscape)
                ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT },
            setupLabel = viewerText(ViewerLine.SetupPages).render(), statusOverride = { playMessage ?: playback?.statusMessage },
            members = { NativeMixedSide.entries.map { playback?.member(it) } },
            catchUpPlan = { side -> playback?.catchUpPlan(side) ?: NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) },
            playbackBusy = { playback?.busy == true || pairOffsetRun.loading || pairOffsetSession?.state?.busy == true },
            onMarkedAlignment = ::requestMarkedAlignment,
            volumeRequest = { side, volume -> playback?.setVolume(side, volume) == true },
            feedMessage = { side -> feedPane(side.ordinal).message },
            feedRecovery = { side -> feedPane(side.ordinal).recovery?.let { ViewerFeedRecovery(it.label, it.enabled) }
            }, onRecoverFeed = { side -> requestFeedRetry(side.ordinal, origin = FeedRetryOrigin.PANE) },
            onSources = ::confirmStopToPicker,
            qualityState = { side, kind -> qualitySession?.read(side, kind)?.copy(saving = savingQuality, message = qualityMessage) },
            onQualityOverride = { side, kind, request ->
                if (!savingQuality && playback?.busy != true) {
                    qualitySession?.setOverride(side, kind, request)
                    applyQuality(side); viewer?.refresh()
                }
            },
            onSaveQuality = { side, kind -> saveQuality(side, kind, false) },
            onResetQuality = { side, kind -> saveQuality(side, kind, true) },
            pairOffsetState = { if (selection?.isPair == true) pairOffsetReadback() else null },
            onPairOffsetEnabled = ::togglePairOffset,
            onMarkedCorrespondence = { delta, correspondence -> requestTimingAdjustment(delta, true, correspondence) },
            onSkip = ::requestSkip,
            onLive = ::requestLive,
            onStartOver = ::requestStartOver,
            startOverWithLive = startOverMovesOnlyReplays(selection),
            scrubPreviews = ScrubPreviewLoader(sources = { side -> scrubPreviewSource(side.ordinal) }),
            frameText = { side -> selection?.slots?.getOrNull(side.ordinal)?.let { feed ->
                // Native feeds decode into the PlayerView's TextureView: Twitch is
                // clear, and ABEMA uses ClearKey with a software CDM and
                // no secure decoder. A future secure-decoder (Widevine) feed must
                // report false here; its frames are never worked around (#664).
                FrameTextFeed(ProviderTextSource(feed.service, feed.instanceId),
                    ProviderTextTranslation.settings.value.frameText(feed.instanceId), framesReadable = true,
                    // The stream's names choose the glossary (#1752), with a live channel's airing programme.
                    streamNames = frameTextAiring[side.ordinal]?.names ?: frameTextStreamNames(side.ordinal))
            } },
            frameTextRunning = { side -> frameTextSide = side?.ordinal; processFrameTextAiring() },
            selectedSlots = selectedSlotIndices().map { NativeMixedSide.entries[it] }.toSet(),
            routeStatus = { side -> feedRouteStatus(side.ordinal) })
        // The Translate text in video default may have changed in Providers.
        ProviderTextTranslation.refresh(this) { if (viewer === pane) pane.refresh() }
        viewer = pane
        root?.addView(pane, FrameLayout.LayoutParams(-1, -1))
        if (isTelevision(resources.configuration)) {
            val current = playback
            val ownedBudget = budget
            val run = epoch.get()
            pairMediaSession = ForegroundPairMediaSession(this,
                admitted = { resumed.get() && epoch.get() == run && playback === current &&
                    current != null && budget === ownedBudget && ownedBudget?.active == true &&
                    viewer === pane && pane.visibility == View.VISIBLE && !isFinishing && !isDestroyed },
                playingRequested = { desiredPlaying || current?.playingRequested == true },
                play = ::playPair, pause = ::pausePair, skip = { delta -> pane.remoteSkip(delta) })
            // Route this foreground window's media keys to its own pair rather
            // than relying on another application's global media priority.
            mediaController = MediaController(this, checkNotNull(pairMediaSession).token)
        }
        returnButton?.isEnabled = true
        styleSystemBars(true)
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        pane.open()
    }

    private fun requestRelativeAdjustment(delta: Long) = requestTimingAdjustment(delta, marked = false)

    // Scrub previews (#673) for a replay feed, fetched through its own route.
    private fun scrubPreviewSource(index: Int): ScrubPreviewSource? {
        val source = selection?.slots?.getOrNull(index)?.takeIf { it.kind == PrototypePlaybackKind.REPLAY } ?: return null
        val route = routes[source.instanceId] ?: return null
        return when (source.service) {
            PrototypeService.ABEMA -> (sessions[index] as? CachedPrototypeAbemaSession)?.timelineThumbnailPrefix
                ?.let { abemaScrubPreviewSource(it, route::open) }
            PrototypeService.TWITCH -> twitchScrubPreviewSource(source.resource.identity, route::open)
            else -> null
        }
    }

    // Skip/scrub, replay or live (#655, #660). Both feeds of a pair move by
    // one amount, so the pair offset, its saved preference and Timing history are left alone, and
    // the requested play state is kept: the pair resumes itself after a held
    // skip, and a single feed keeps playing through its seek.
    private fun requestSkip(delta: Long): NativePairSkipPlan {
        val current = playback ?: return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        if (pairOffsetRun.loading || pairOffsetSession?.state?.busy == true && current.pair?.delayBuild == null)
            return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        // A skip cancels a building delay (#618).
        val result = current.seekTogether(delta)
        syncDelayBuild()
        if (result.outcome == NativeSeekOutcome.REQUESTED || result.outcome == NativeSeekOutcome.CLAMPED) invalidatePlay()
        viewer(ViewerDiagnostic.Transport(ViewerTransportMove.SKIP, delta, result.movementMs, null, result.outcome.name,
            result.blockedBy?.core(), result.reason))
        publishPairTransport()
        return result
    }

    // Live (user, 2026-11-25): a held move to the nearer live point keeping
    // the offset. When a feed outside its window can't come back that way,
    // each live feed returns to its own live point instead; like Back to live,
    // that drops the applied offset until the pair is reopened (#660).
    private fun requestLive(): NativePairSkipPlan {
        val current = playback ?: return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        if (pairOffsetRun.loading || pairOffsetSession?.state?.busy == true && current.pair?.delayBuild == null)
            return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        val pair = current.pair
        // Live cancels a building delay (#618).
        val result = current.goLive()
        syncDelayBuild()
        val moved = result.outcome == NativeSeekOutcome.REQUESTED || result.outcome == NativeSeekOutcome.CLAMPED
        if (moved) invalidatePlay()
        cancelRetryPlaybackIntent(FeedRetryBurstAction.Live(moved && pair != null && current.pair === pair, result.keepsOffset))
        if (moved && !result.keepsOffset && pair != null && current.pair === pair)
            pairOffsetEvent(PairOffsetRunEvent.BaselineDropped(PairOffsetBaselineDrop.LIVE), pair)
        viewer(ViewerDiagnostic.Transport(ViewerTransportMove.LIVE, null, result.movementMs, result.keepsOffset, result.outcome.name,
            result.blockedBy?.core(), result.reason))
        publishPairTransport()
        return result
    }

    // Start over (#655 part 2) is a skip back to the earliest feed's start, so a
    // pair keeps its offset. It also forgets the remembered positions.
    // With a live feed, only the replay moves back to 0:00 (user, 2026-12-02).
    private fun requestStartOver(): NativePairSkipPlan {
        val result = if (startOverMovesOnlyReplays(selection)) requestReplayStartOver() else requestSkip(START_OVER_MS)
        if (result.outcome in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.CLAMPED, NativeSeekOutcome.NO_CHANGE))
            forgetReplayPositions(selectedSlotIndices())
        return result
    }

    // Start over in a replay-and-live view (user, 2026-12-02): a held move of
    // the replay alone to 0:00; the live feed is not moved. The pair no longer
    // holds its applied offset, so, as after Back to live, the applied offset
    // becomes unknown and the saved offset is neither restored at startup or
    // by a later Retry nor changed: its preference and storage are untouched.
    private fun requestReplayStartOver(): NativePairSkipPlan {
        val current = playback ?: return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        if (pairOffsetRun.loading || pairOffsetSession?.state?.busy == true && current.pair?.delayBuild == null)
            return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        val pair = current.pair
        // Like a skip, it cancels a building delay (#618).
        val result = current.startOverReplays()
        syncDelayBuild()
        val moved = result.outcome == NativeSeekOutcome.REQUESTED || result.outcome == NativeSeekOutcome.CLAMPED
        if (moved) invalidatePlay()
        cancelRetryPlaybackIntent(FeedRetryBurstAction.ReplayStartOver(moved && pair != null && current.pair === pair, result.keepsOffset))
        if (moved && !result.keepsOffset && pair != null && current.pair === pair)
            pairOffsetEvent(PairOffsetRunEvent.BaselineDropped(PairOffsetBaselineDrop.REPLAY_START_OVER), pair)
        viewer(ViewerDiagnostic.Transport(ViewerTransportMove.START_OVER_REPLAY, null, result.movementMs, result.keepsOffset,
            result.outcome.name, result.blockedBy?.core(), result.reason))
        publishPairTransport()
        return result
    }

    private fun loadReplayPositions(selected: ConfiguredPlaybackSelection, run: Long) {
        val keys = replayPositionKeys(selected)
        replayPositionKeys = keys
        savedReplayResume.fill(null); replayResumeFromSaved.fill(false); replayResumed.fill(null)
        replayResumeNoticePending = false
        replayPositionSaver = ReplayPositionSaver(SystemClock.elapsedRealtime())
        replayPositionsLoading = keys.any { it != null }
        if (!replayPositionsLoading) return
        val saver = replayPositionSaver
        worker.execute {
            val result = runCatching { replayPositionStore(this).read() }
            handler.post {
                if (epoch.get() != run || replayPositionKeys !== keys || replayPositionSaver !== saver || isDestroyed) return@post
                replayPositionsLoading = false
                val saved = result.getOrElse { viewer(ViewerDiagnostic.ReplayPositions(ViewerReplayPositionsProblem.UNAVAILABLE)); emptyMap() }
                keys.forEachIndexed { index, key -> savedReplayResume[index] = key?.let(saved::get) }
                saver.seed(saved.filterKeys { it in keys })
            }
        }
    }

    // Periodically while playing, and at once on pause or leaving. Only this
    // session's remembered positions outside advertisements are written.
    private fun saveReplayPositions(force: Boolean) {
        val current = linkedMapOf<String, Long>()
        replayPositionKeys.forEachIndexed { index, key ->
            if (key != null) feedRetries.getOrNull(index)?.replayPositionMs?.let { current[key] = it }
        }
        if (current.isEmpty()) return
        val due = replayPositionSaver.due(SystemClock.elapsedRealtime(), current, force)
        if (due.isEmpty()) return
        worker.execute {
            runCatching { replayPositionStore(this).record(due) }
                .onFailure { viewer(ViewerDiagnostic.ReplayPositions(ViewerReplayPositionsProblem.SAVE_FAILED)) }
        }
    }

    private fun forgetReplayPositions(indices: Collection<Int>) {
        indices.forEach { savedReplayResume[it] = null }
        val keys = indices.mapNotNull { replayPositionKeys.getOrNull(it) }.toSet()
        if (keys.isEmpty()) return
        replayPositionSaver.forget(keys)
        worker.execute {
            runCatching { replayPositionStore(this).forget(keys) }
                .onFailure { viewer(ViewerDiagnostic.ReplayPositions(ViewerReplayPositionsProblem.FORGET_FAILED)) }
        }
    }

    // Once the resumed feeds play, a brief notice names where they resumed.
    private fun announceReplayResume() {
        if (!replayResumeNoticePending) return
        val slots = selectedSlotIndices()
        if (slots.any { !prepared[it] && failures[it] == null }) return
        if (playback?.busy == true || pairOffsetRun.loading || pairOffsetSession?.state?.busy == true) return
        if (slots.none { runCatching { sessions[it]?.member?.timingSnapshot()?.playing == true }.getOrDefault(false) }) return
        replayResumeNoticePending = false
        val resumed = slots.mapNotNull { index -> replayResumed[index]?.let { NativeMixedSide.entries[index] to it } }.toMap()
        replayResumeNotice(resumed, selection?.isPair == true)?.let { viewer?.announce(it) }
    }

    private fun requestMarkedAlignment(delta: Long) = requestTimingAdjustment(delta, marked = true)

    private fun requestBackToLive(side: NativeMixedSide) {
        cancelRetryPlaybackIntent(FeedRetryBurstAction.BackToLive)
        pairOffsetEvent(PairOffsetRunEvent.SkipStartup)
        val pair = playback?.pair
        val beforeAttempt = pair?.lastTimingAttempt
        setPlaybackIntent(false, PlaybackHealthIntent.BACK_TO_LIVE); invalidatePlay()
        logTimingSnapshots("BEFORE")
        // Back to live cancels a building delay (#618).
        val result = playback?.catchUp(side) ?: NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        syncDelayBuild()
        if (result.outcome == NativeSeekOutcome.REQUESTED || pair?.lastTimingAttempt !== beforeAttempt)
            pairOffsetRetryEstimate.clear()
        if (pair != null && playback?.pair === pair && pair.lastTimingAttempt !== beforeAttempt)
            pairOffsetEvent(PairOffsetRunEvent.BaselineDropped(PairOffsetBaselineDrop.BACK_TO_LIVE), pair)
        viewer(ViewerDiagnostic.BackToLive(side.core(), result.outcome.name))
    }

    private fun requestTimingAdjustment(delta: Long, marked: Boolean,
        correspondence: PairOffsetCorrespondence? = null): NativeSeekPlan {
        if (!marked && playback?.pair?.delayBuild != null) return adjustDelayBuild(delta)
        if (pairOffsetRun.loading || pairOffsetSession?.state?.busy == true)
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        processPairOffset(allowStartup = false)
        cancelRetryPlaybackIntent(if (marked) FeedRetryBurstAction.MarkAlignment else FeedRetryBurstAction.TimingAdjustment)
        pairOffsetEvent(PairOffsetRunEvent.TimingRequested)
        val pair = playback?.pair
        val command = pair?.let { pairOffsetSession?.planManual(it, delta, it.lastTimingSettlement?.revision ?: 0L, correspondence) }
        if (pair != null && pairOffsetSession != null && command == null) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val beforeAttempt = pair?.lastTimingAttempt
        val beforeRevision = pair?.lastTimingSettlement?.revision ?: 0L
        // A step the viewer asked for withdraws the play request (the shared core's rule, #1612).
        if (delta != 0L && (command?.withdrawsPlay ?: timingStepWithdrawsPlay(null))) {
            setPlaybackIntent(false, PlaybackHealthIntent.TIMING); invalidatePlay()
        }
        logTimingSnapshots("BEFORE")
        val result = (if (marked) playback?.alignRelative(delta) else playback?.shiftRelative(delta))
            ?: NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        if (result.outcome in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE) ||
            pair?.lastTimingAttempt !== beforeAttempt) pairOffsetRetryEstimate.clear()
        if (pair != null && pair.lastTimingAttempt !== beforeAttempt) {
            trackTimingEvidence(pair, if (marked) TimingFailureKind.MARK_ALIGNMENT else TimingFailureKind.RELATIVE,
                delta, beforeRevision, result)
        }
        if (command != null && pair != null) {
            pairOffsetSession?.dispatched(command, result.outcome,
                pair.lastTimingAttempt !== beforeAttempt && result.outcome !in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE))
            savePairOffsetIfNeeded()
        }
        if (marked) {
            val movements = playback?.pair?.lastAlignmentPlan?.targets.orEmpty()
            viewer(ViewerDiagnostic.MarkAlignment(delta, movements.map { ViewerSideMovement(it.side.core(), it.movementMs) },
                result.outcome.name))
        } else {
            val relative = playback?.pair?.lastRelativePlan
            viewer(ViewerDiagnostic.RelativeTiming(delta, relative?.side?.core(), relative?.movementMs, result.outcome.name))
        }
        logDelayBuildStart()
        return result
    }

    private fun logDelayBuildStart() {
        playback?.pair?.delayBuild?.let {
            viewer(ViewerDiagnostic.DelayBuild(it.side.core(), it.totalMs, it.remainingMs))
        }
    }

    // A building delay that ended before it was applied (#618) ends the pair
    // offset command it carried: a canceled build restored the held feed, so
    // the applied offset is unchanged; otherwise it is unknown. A completed
    // build settles through the ordinary settlement observation.
    private fun syncDelayBuild() {
        val pair = playback?.pair ?: return
        val end = pair.lastDelayBuildEnd ?: return
        if (end === handledDelayBuildEnd) return
        handledDelayBuildEnd = end
        viewer(ViewerDiagnostic.DelayBuildEnd(end.side.core(), end.completed, end.canceled, end.restored))
        if (end.completed) return
        // A user cancel is not a timing failure to record.
        if (end.canceled && timingEvidenceRequest?.pair === pair) timingEvidenceRequest = null
        pairOffsetSession?.delayBuildEnded(pair, end.restored, end.message)
    }

    // A Timing step while a delay builds adjusts the build (#618; user,
    // 2026-11-25): one that holds the feed further behind adds to it, an
    // opposite one reduces it. The pending offset command follows, so the
    // net change is what is applied and saved on resume.
    private fun adjustDelayBuild(delta: Long): NativeSeekPlan {
        val pair = playback?.pair ?: return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val session = pairOffsetSession
        if (session != null && !session.adjustPending(pair, delta)) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val result = pair.adjustDelayBuild(delta)
        val adjusted = result == NativeDelayBuildAdjustment.ADDED || result == NativeDelayBuildAdjustment.REDUCED
        // A refused step leaves the build and its command as they were.
        if (!adjusted) session?.adjustPending(pair, -delta)
        viewer(ViewerDiagnostic.DelayBuildAdjust(delta, result.name, pair.delayBuild?.totalMs, pair.delayBuild?.remainingMs))
        syncDelayBuild()
        viewer?.refresh()
        return NativeSeekPlan(if (adjusted) NativeSeekOutcome.REQUESTED else NativeSeekOutcome.UNAVAILABLE)
    }

    private fun loadPairOffset(selected: ConfiguredPlaybackSelection, run: Long) {
        if (!selected.isPair) {
            pairOffsetIdentity = null; pairOffsetSession = null; pairOffsetOwner = null
            pairOffsetRun = PairOffsetRun(false); pairOffsetSaveId = null
            return
        }
        val identity = PairOffsetIdentity.forSelection(selected)
        pairOffsetIdentity = identity; pairOffsetSession = null; pairOffsetOwner = null
        pairOffsetRun = PairOffsetRun(true); pairOffsetSaveId = null
        pairOffsetRetryEstimate = PairOffsetRetryEstimate()
        pairOffsetDeviation = PairOffsetDeviationGuard()
        worker.execute {
            val result = runCatching {
                pairOffsetStore(this).read()[identity.key]?.let { preference ->
                    checkNotNull(identity.toDisplay(preference))
                }
            }
            handler.post {
                if (epoch.get() != run || pairOffsetIdentity !== identity || budget == null || isDestroyed) return@post
                result.onSuccess { pairOffsetSession = PairOffsetSession(it) }
                pairOffsetRun.apply(PairOffsetRunEvent.Loaded(result.isSuccess))
                processPairOffset(allowStartup = false)
                viewer?.refresh()
            }
        }
    }

    // The shared core's readback for this run (#1557). The timeline check
    // also advances the session's continuity witnesses, once it exists.
    private fun pairOffsetReadback(): ViewerPairOffsetReadback {
        val session = pairOffsetSession?.takeIf { !pairOffsetRun.loading }
        val timeline = session?.let { currentPairTimelineCheck() }
        return pairOffsetRunReadback(pairOffsetRun.state, session?.view, owner = pairOffsetOwner != null,
            bound = playback?.pair === pairOffsetOwner && playback?.pair != null,
            timeline = when (timeline?.consistency) {
                NativeTimelineConsistency.CONSISTENT -> TimelineConsistency.CONSISTENT
                NativeTimelineConsistency.CHANGED -> TimelineConsistency.CHANGED
                NativeTimelineConsistency.UNKNOWN -> TimelineConsistency.UNKNOWN
                null -> null
            }).readbackViewer(session?.hostReasonText.orEmpty())
    }

    // Carries out a run event's session, estimate and retry intent calls in
    // order (#1557); `pair` is the pair an invalidation is for.
    private fun pairOffsetEvent(event: PairOffsetRunEvent, pair: NativeMixedPair? = playback?.pair) {
        pairOffsetRun.apply(event).forEach { action ->
            when (action) {
                PairOffsetRunAction.SessionSkipStartup -> pairOffsetSession?.skipStartup()
                is PairOffsetRunAction.SessionInvalidate -> pair?.let { pairOffsetSession?.invalidate(it, action.reason) }
                is PairOffsetRunAction.SessionUnbind -> pairOffsetSession?.unbind(action.reason)
                PairOffsetRunAction.ClearEstimate -> pairOffsetRetryEstimate.clear()
                is PairOffsetRunAction.Intent -> {
                    retryIntentPolicy.apply(action.event)
                    if (action.event == ViewerRetryIntentEvent.ReplayResumeKept) viewer(ViewerDiagnostic.OffsetRestoreSkipped)
                }
            }
        }
    }

    private fun currentPairTimelineCheck(): PairOffsetTimelineCheck = runCatching {
        val pair = playback?.pair
        val ta = runCatching { playback?.member(NativeMixedSide.A)?.timelineEvidence() }.getOrNull()
        val tb = runCatching { playback?.member(NativeMixedSide.B)?.timelineEvidence() }.getOrNull()
        val correspondence = if (pair == null) pairOffsetSession?.observeUnboundTimelines(ta, tb)
            else pairOffsetSession?.observeTimelines(pair, ta, tb)
        checkPairOffsetTimeline(correspondence, pair?.a?.timingSnapshot(), pair?.b?.timingSnapshot(), ta, tb)
    }.getOrElse { PairOffsetTimelineCheck(NativeTimelineConsistency.UNKNOWN) }

    private fun pairOffsetBlocksPlay() = playback?.pair != null &&
        (pairOffsetRun.loading || pairOffsetSession?.state?.busy == true)

    private fun cancelPairOffsetPending(action: FeedRetryBurstAction) {
        cancelRetryPlaybackIntent(action)
        timingEvidenceRequest = null
        pairOffsetEvent(PairOffsetRunEvent.SkipStartup)
        // A building delay's command ends with the build itself (#618).
        playback?.pair?.takeIf { it.delayBuild == null }?.let { pairOffsetSession?.cancelPending(it) }
    }

    private fun processPairOffset(allowStartup: Boolean = true) {
        val state = pairOffsetSession ?: return
        val pair = playback?.pair
        if (pair == null) {
            if (pairOffsetOwner != null) { pairOffsetEvent(PairOffsetRunEvent.Unbound); pairOffsetOwner = null }
            currentPairTimelineCheck()
            savePairOffsetIfNeeded()
            return
        }
        if (pairOffsetOwner !== pair) {
            val first = !state.bound
            val resumedFromSaved = replayResumeFromSaved.any { it }
            // A resumed replay pair starts from its resumed displacement (#655 part 2).
            state.bind(pair, pairOffsetResumeBaselineMs(resumedFromSaved,
                runCatching { pair.a.timingSnapshot() }.getOrNull(), runCatching { pair.b.timingSnapshot() }.getOrNull()))
            pairOffsetOwner = pair
            // A replay paired with a live feed keeps its resumed position: the
            // saved offset is not restored at startup or by a later retry
            // until Timing changes it (user, 2026-12-02).
            pairOffsetEvent(PairOffsetRunEvent.Bound(first, pairOffsetRestoresAfterResume(resumedFromSaved, selection)), pair)
        }
        syncDelayBuild()
        val previouslyKnown = state.state.appliedOffsetMs != null
        val previouslyBusy = state.state.busy
        val settlement = pair.lastTimingSettlement
        state.observe(pair, settlement?.revision ?: 0L, settlement?.deltaMs ?: 0L, pair.busy)
        if ((previouslyKnown || previouslyBusy && !state.state.busy && !state.state.enabledApplied) &&
            state.state.appliedOffsetMs == null) {
            setPlaybackIntent(false, PlaybackHealthIntent.OFFSET_UNCONFIRMED); invalidatePlay()
        }
        savePairOffsetIfNeeded()
        // Advance either surviving continuity witness even while the other
        // member is missing, buffering, or waiting for a transport decision.
        val timeline = currentPairTimelineCheck()
        val values = listOf(pair.a, pair.b).map { runCatching { it.timingSnapshot() }.getOrNull() }
        val now = SystemClock.elapsedRealtime()
        if (!pair.busy && !state.state.busy && state.state.enabledApplied)
            pairOffsetRetryEstimate.remember(values[0], values[1], now)
        // The shared core decides this poll (#1308): whether a settled offset
        // whose feeds later moved on their own is watched and restored, and
        // how the saved offset starts. A restore deferred because it has to
        // build delay waits for both to play (#618).
        val step = pairOffsetRestoreStep(PairOffsetRestoreInput(allowStartup = allowStartup, desiredPlaying = desiredPlaying,
            playbackActive = resumed.get() && budget?.active == true, explicitPlaybackHeld = explicitPlaybackHeld(),
            pairBusy = pair.busy, sessionBusy = state.state.busy, enabledApplied = state.state.enabledApplied,
            baselineLost = pairOffsetRun.state.baselineLost, skipStartup = pairOffsetRun.state.skipStartup,
            allPrepared = prepared.all { it },
            anyFailed = failures.any { it != null },
            feedsReady = values.all { it != null && it.state == Player.STATE_READY && !it.playingAd },
            feedsPlaying = values.all { it?.playing == true && it.playWhenReady },
            restoreAwaitsPlay = pairOffsetRun.state.restoreAwaitsPlay))
        pairOffsetDeviation.observe(pair, playbackIntentRevision, settlement?.revision ?: 0L, step.recoveryRunning,
            values[0], values[1], now)?.let { delta ->
            state.planRecovery(pair, settlement?.revision ?: 0L, delta)?.let {
                pairOffsetDeviation.attempted(now)
                viewer(ViewerDiagnostic.OffsetRecovery(it.deltaMs))
                dispatchPairOffset(it); return
            }
        }
        val correction = timeline.correctionMs
        if (step.start == PairOffsetRestoreStart.RESTART) {
            val estimate = pairOffsetRetryEstimate.correctionMs(values[0], values[1], now)
            state.planRestart(pair, settlement?.revision ?: 0L, correction, estimate)?.let {
                viewer(ViewerDiagnostic.RetryOffset(timeline.consistency.name, it.timelineRestore, estimate != null, it.deltaMs))
                dispatchPairOffset(it)
            }
        } else if (step.start == PairOffsetRestoreStart.STARTUP)
            state.planStartup(pair, settlement?.revision ?: 0L, correction)?.let(::dispatchPairOffset)
    }

    private fun togglePairOffset(enabled: Boolean) {
        if (pairOffsetRun.loading || playback?.busy == true || pairOffsetSession?.state?.busy == true) return
        processPairOffset(allowStartup = false)
        val pair = playback?.pair ?: return
        val state = pairOffsetSession ?: return
        cancelRetryPlaybackIntent(FeedRetryBurstAction.OffsetToggle)
        pairOffsetEvent(PairOffsetRunEvent.TimingRequested)
        state.planToggle(pair, enabled, pair.lastTimingSettlement?.revision ?: 0L,
            if (enabled) currentPairTimelineCheck().correctionMs else null)?.let {
            retryIntentPolicy.offsetToggleRequested(enabled)
            if (it.withdrawsPlay) setPlaybackIntent(false, PlaybackHealthIntent.OFFSET)
            dispatchPairOffset(it)
        }
        viewer?.refresh()
    }

    private fun dispatchPairOffset(command: PairOffsetCommand) {
        val state = pairOffsetSession ?: return
        val pair = playback?.pair ?: return
        if (pair !== command.pairToken || !state.isCurrent(command)) return
        invalidatePlay()
        val beforeAttempt = pair.lastTimingAttempt
        val beforeRevision = pair.lastTimingSettlement?.revision ?: 0L
        val result = playback?.alignRelative(command.deltaMs, command.requestedDeltaMs)
            ?: NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        // #618: a saved-offset restore that needs more history than is recorded
        // builds it, which can't start until both feeds play. Nothing moved:
        // it is planned again then, instead of being dropped.
        val deferred = command.origin == PairOffsetCommandOrigin.STARTUP && result.outcome == NativeSeekOutcome.UNAVAILABLE &&
            pair.lastTimingAttempt === beforeAttempt &&
            pair.lastDelayBuildPlan?.outcome == NativeDelayBuildOutcome.NOT_PLAYING
        pairOffsetEvent(PairOffsetRunEvent.Dispatched(deferred))
        if (deferred) {
            state.deferRestore(command)
            viewer(ViewerDiagnostic.PairOffsetDeferred(command.origin.name, command.deltaMs))
            return
        }
        if (result.outcome in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE) ||
            pair.lastTimingAttempt !== beforeAttempt) pairOffsetRetryEstimate.clear()
        if (pair.lastTimingAttempt !== beforeAttempt)
            trackTimingEvidence(pair, TimingFailureKind.SAVED_OFFSET, command.deltaMs, beforeRevision, result)
        val movementUncertain = pair.lastTimingAttempt !== beforeAttempt &&
            result.outcome !in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE)
        state.dispatched(command, result.outcome, movementUncertain)
        if (state.state.appliedOffsetMs == null &&
            result.outcome !in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE)) {
            setPlaybackIntent(false, PlaybackHealthIntent.OFFSET_UNCONFIRMED); invalidatePlay()
        }
        savePairOffsetIfNeeded()
        viewer(ViewerDiagnostic.PairOffset(command.origin.name, command.deltaMs, result.outcome.name))
        logDelayBuildStart()
    }

    private fun savePairOffsetIfNeeded() {
        val state = pairOffsetSession ?: return
        val identity = pairOffsetIdentity ?: return
        val request = state.pendingSave ?: return
        if (pairOffsetSaveId == request.id) return
        // Only settled manual/toggle changes publish a save request. This new
        // user alignment supersedes an earlier session restoration opt-out,
        // independently of whether the encrypted preference write succeeds.
        retryIntentPolicy.settledOffsetPreference(request.preference.enabled)
        val preference = identity.toCanonical(request.preference)
        if (preference == null) { state.saveCompleted(request.id, false); return }
        val run = epoch.get()
        pairOffsetSaveId = request.id
        worker.execute {
            if (epoch.get() != run) return@execute
            val success = runCatching { pairOffsetStore(this).save(identity.key, preference) }.isSuccess
            handler.post {
                if (epoch.get() != run || pairOffsetSession !== state || pairOffsetIdentity !== identity || isDestroyed) return@post
                state.saveCompleted(request.id, success)
                if (pairOffsetSaveId == request.id) pairOffsetSaveId = null
                viewer?.refresh()
            }
        }
    }

    private fun trackTimingEvidence(pair: NativeMixedPair, kind: TimingFailureKind, deltaMs: Long,
        beforeRevision: Long, result: NativeSeekPlan) {
        val evidence = TimingEvidenceRequest(pair, kind, deltaMs, beforeRevision, pair.pendingSeekDiagnostics)
        if (result.outcome == NativeSeekOutcome.REQUESTED && pair.busy) timingEvidenceRequest = evidence
        else if (result.outcome !in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE)) writeTimingEvidence(evidence)
    }

    private fun finishTimingEvidence() {
        val evidence = timingEvidenceRequest ?: return
        if (playback?.pair !== evidence.pair) { timingEvidenceRequest = null; return }
        if (evidence.pair.busy) return
        timingEvidenceRequest = null
        val settled = evidence.pair.lastTimingSettlement
        if (settled?.revision != evidence.beforeRevision + 1 || settled.deltaMs != evidence.deltaMs)
            writeTimingEvidence(evidence)
    }

    private fun writeTimingEvidence(evidence: TimingEvidenceRequest) {
        val targets = NativeMixedSide.entries.map { side ->
            val value = runCatching { (if (side == NativeMixedSide.A) evidence.pair.a else evidence.pair.b).timingSnapshot() }.getOrNull()
            val target = evidence.targets.singleOrNull { it.side == side }
            val planned = evidence.pair.lastAlignmentPlan?.targets?.singleOrNull { it.side == side }
                ?.takeIf { evidence.kind != TimingFailureKind.RELATIVE }
            val expectedClock = target?.targetClockMs ?: planned?.targetClockMs
            val liveClock = target?.liveClock ?: planned?.liveClock
            val actualClock = value?.takeIf { (it.live || it.dynamic) == liveClock }
                ?.let { if (liveClock == true) it.contentTimeMs else it.positionMs }
            val error = if (expectedClock != null && actualClock != null) runCatching {
                Math.subtractExact(actualClock, expectedClock)
            }.getOrNull() else null
            TimingFailureTarget(TimingFailureSide.valueOf(side.name), error,
                (target?.elapsedMs ?: 0L).coerceIn(0L, TIMING_JOURNAL_LIMITS.maxElapsedMs), value?.state?.takeIf { it in 0..4 },
                value?.positionMs, value?.durationMs?.takeIf { it >= 0 }, value?.bufferedMs,
                value?.playing, value?.playWhenReady, value?.playingAd)
        }
        val record = TimingFailureEvidence(evidence.kind, evidence.deltaMs, targets)
        worker.execute {
            runCatching { TimingFailureJournal(java.io.File(noBackupFilesDir, "timing-failures.tsv")).append(record) }
                .onFailure { viewer(ViewerDiagnostic.TimingEvidenceUnavailable) }
        }
    }

    private fun setPlaybackIntent(playing: Boolean, reason: PlaybackHealthIntent) {
        desiredPlaying = playing
        playbackIntentReason = reason
        if (playbackIntentRevision < Long.MAX_VALUE) playbackIntentRevision++
        // A paused or held viewer starts no route switch (R7, R12).
        routeRun?.paused(explicitPlaybackHeld())
    }

    private fun recordPlaybackHealth(index: Int, reason: PlaybackHealthReason) {
        if (selection?.slots?.getOrNull(index) == null) return
        try {
            val member = sessions.getOrNull(index)?.member ?: playback?.member(NativeMixedSide.entries[index])
            if (healthOwners[index] !== member) {
                healthOwners[index] = member
                healthTrackers[index].reset()
                healthSignatures[index] = null
            }
            val snapshot = member?.diagnosticSnapshot()
            if (reason == PlaybackHealthReason.SAMPLE_STATE_CHANGED) automaticRecovery[index].observe(
                member, snapshot, SystemClock.elapsedRealtime(),
                blocked = playback?.busy == true || pairOffsetSession?.state?.busy == true,
                playingAd = member?.timingSnapshot()?.playingAd == true)
            val observation = healthTrackers[index].observe(snapshot)
            val player = snapshot?.let {
                PlaybackHealthPlayer(it.sampleAgeMs.coerceAtLeast(0), it.released, it.playWhenReady, it.playing,
                    it.state.takeIf { value -> value in 0..4 } ?: 0,
                    it.suppressionReason.takeIf { value -> value in -1..4 } ?: -1,
                    it.errorCode?.takeIf { value -> value >= 0 }, it.positionMs,
                    it.durationMs?.takeIf { value -> value >= 0 }, it.bufferedMs,
                    observation.clockProgressAgeMs?.coerceAtLeast(0),
                    observation.renderProgressAgeMs?.coerceAtLeast(0),
                    it.renderedFrames?.takeIf { value -> value >= 0 },
                    it.droppedFrames?.takeIf { value -> value >= 0 },
                    it.decoderGeneration?.takeIf { value -> value >= 0 })
            }
            val now = SystemClock.elapsedRealtime()
            val transport = latestFeedTransport(index, snapshot, now)?.let {
                PlaybackHealthTransport(it.ageMs.coerceAtLeast(0), it.evidence.toCore(), it.stage)
            }
            val retry = feedRetries[index]
            val record = PlaybackHealthRecord(System.currentTimeMillis().coerceAtLeast(0),
                PlaybackHealthSlot.valueOf(NativeMixedSide.entries[index].name), reason, observation.state,
                playbackIntentReason, playbackIntentRevision, desiredPlaying, prepared[index], retry.requested,
                retry.retrying, playback?.busy == true, pairOffsetSession?.state?.busy == true || pairOffsetRun.loading,
                playBarrier != null, player, transport)
            // Advancing counters and ages are sampled evidence, not a reason
            // to evict an earlier failure every second while playback is fine.
            val signature = listOf(observation.state, playbackIntentReason, playbackIntentRevision,
                desiredPlaying, prepared[index], retry.requested, retry.retrying, record.timingBusy,
                record.offsetBusy, record.barrierPending, player?.released, player?.playWhenReady,
                player?.playing, player?.state, player?.suppressionReason, player?.errorCode,
                transport?.evidence, transport?.stage)
            if (reason == PlaybackHealthReason.SAMPLE_STATE_CHANGED && healthSignatures[index] == signature) return
            healthSignatures[index] = signature
            // Two lines (#1320): the app's view of the feed, then its player's.
            viewer(ViewerDiagnostic.PlaybackHealth(record))
            viewer(ViewerDiagnostic.PlaybackHealthPlayer(record))
            worker.execute {
                runCatching { PlaybackHealthJournal(java.io.File(noBackupFilesDir, "playback-health.tsv")).append(record) }
                    .onFailure { viewer(ViewerDiagnostic.PlaybackHealthJournalUnavailable) }
            }
        } catch (_: Throwable) {
            viewer(ViewerDiagnostic.PlaybackHealthUnavailable)
        }
    }

    private fun logTimingSnapshots(phase: String) {
        NativeMixedSide.entries.forEach { side ->
            runCatching { playback?.member(side)?.timingSnapshot() }.getOrNull()?.let { value ->
                viewer(ViewerDiagnostic.TimingSnapshot(phase, side.core(), value.state, value.playing, value.playWhenReady,
                    value.positionMs, value.durationMs, value.bufferedMs, value.seekable, value.playingAd))
            }
        }
    }

    private fun logPairOffsetDrift(nowMs: Long) {
        if (!BuildConfig.DEBUG) return
        runCatching {
            val pair = playback?.pair
            val a = pair?.a?.timingSnapshot()
            val b = pair?.b?.timingSnapshot()
            val ta = pair?.a?.timelineEvidence()
            val tb = pair?.b?.timelineEvidence()
            val state = pairOffsetSession?.state
            val anchor = currentPairTimelineCheck()
            val sample = pairOffsetDrift.observe(pair, playbackIntentRevision, pair?.lastTimingAttempt,
                a, b, ta, tb, nowMs, blocked = pair?.busy == true || state?.busy == true || pairOffsetRun.loading)
            val error = anchor.correctionMs?.let { Math.negateExact(it) }
            fun speed(value: Float?) = value?.let { diagnosticSpeedPpm(it.toDouble()) }
            logDiagnostic(Log.DEBUG, DiagnosticTag.PAIR_OFFSET, DiagnosticKey.RUN to epoch.get(), DiagnosticKey.SEGMENT to sample.segment,
                DiagnosticKey.STATE to sample.status, DiagnosticKey.AGE_MS to sample.baselineAgeMs, DiagnosticKey.DRIFT_MS to sample.driftMs,
                DiagnosticKey.TARGET_MS to state?.preference?.offsetMs, DiagnosticKey.APPLIED_MS to state?.appliedOffsetMs,
                DiagnosticKey.ENABLED to (state?.preference?.enabled == true), DiagnosticKey.ACTIVE to (state?.enabledApplied == true),
                DiagnosticKey.CONSISTENCY to anchor.consistency, DiagnosticKey.ANCHOR_ERROR_MS to error,
                DiagnosticKey.A_SPEED_PPM to speed(a?.speed), DiagnosticKey.B_SPEED_PPM to speed(b?.speed))
        }.onFailure { logDiagnostic(Log.DEBUG, DiagnosticTag.PAIR_OFFSET, DiagnosticKey.STATE to "UNAVAILABLE") }
    }

    // The shared core decides each step (#1557): a stalled resume or a live
    // move past its limit fails, a replay resumes its remembered position, a
    // live window moves to its live position once, and the feed is prepared
    // once its position stands.
    private fun prepareViewerSlot(index: Int, host: PrototypeFeedSession) {
        val member = host.member
        val snapshot = member?.timingSnapshot()
        val now = SystemClock.elapsedRealtime()
        // A resume is bounded by its loading progress, checked before the
        // player is ready because its seek returns the player to buffering.
        val load = replayResumeLoads[index]
        val resumeStatus = load?.observe(now, snapshot)
        val retry = feedRetries[index]
        val step = feedPrepareStep(FeedPrepareInput(
            replaySlot = selection?.slots?.get(index)?.kind == PrototypePlaybackKind.REPLAY,
            sample = snapshot?.core(),
            // A replay waits for its remembered position before it prepares (#655 part 2).
            positionsLoading = replayPositionsLoading && replayPositionKeys.getOrNull(index) != null,
            resumeTargetMs = replayResumeTargetMs(retry.retrying, retry.replayPositionMs, savedReplayResume[index]),
            resumeStatus = resumeStatus?.let { CoreReplayResumeStatus.valueOf(it.name) },
            liveCatchUpStarted = initialCatchUp[index], liveCatchUpExpired = now >= catchUpDeadline[index]))
        when (step) {
            FeedPrepareStep.Wait -> return
            is FeedPrepareStep.Fail -> {
                if (load != null && (resumeStatus == ReplayResumeStatus.STALLED || resumeStatus == ReplayResumeStatus.TIMED_OUT))
                    logDiagnostic(Log.DEBUG, DiagnosticTag.VIEWER, diagnosticFields(DiagnosticKey.SLOT to NativeMixedSide.entries[index],
                        DiagnosticKey.REPLAY_RESUME to resumeStatus) + load.closedFields(now))
                failFeed(index, PrototypeFeedFailure(step.reason)); return
            }
            is FeedPrepareStep.SeekResume -> {
                // A position beyond the item's length resumes just before its end.
                val plan = checkNotNull(member).seekToMs(step.targetMs)
                feedPrepareSeekFailure(step, plan.outcome.core(), plan.targetMs)?.let {
                    failFeed(index, PrototypeFeedFailure(it)); return
                }
                replayResumeLoads[index] = ReplayResumeLoad(step.targetMs, SystemClock.elapsedRealtime())
                replayResumeFromSaved[index] = !(retry.retrying && retry.replayPositionMs != null)
                viewer(ViewerDiagnostic.ReplayResumeSeeking(NativeMixedSide.entries[index].core(), replayResumeFromSaved[index]))
                return
            }
            FeedPrepareStep.SeekLiveDefault -> {
                initialCatchUp[index] = true
                catchUpDeadline[index] = SystemClock.elapsedRealtime() + VIEWER_LIMITS.liveCatchUpMs
                // Initial live position is chosen once, before establishing a timing
                // anchor. No reload, retry, future seek or license exchange is added.
                feedPrepareSeekFailure(step, checkNotNull(member).seekLiveDefault().outcome.core(), null)?.let {
                    failFeed(index, PrototypeFeedFailure(it))
                }
                return
            }
            FeedPrepareStep.Prepared -> Unit
        }
        if (load != null && resumeStatus == ReplayResumeStatus.AT_TARGET)
            logDiagnostic(Log.DEBUG, DiagnosticTag.VIEWER, diagnosticFields(DiagnosticKey.SLOT to NativeMixedSide.entries[index],
                DiagnosticKey.REPLAY_RESUME to "AT_TARGET") + load.closedFields(SystemClock.elapsedRealtime()))
        member ?: return
        snapshot ?: return
        prepared[index] = true
        retry.ready()
        if (replayResumeFromSaved[index] && savedReplayResume[index] != null) replayResumeLoads[index]?.targetMs?.let { target ->
            replayResumed[index] = ReplayResumed(target, snapshot.durationMs ?: target)
            replayResumeNoticePending = true
        }
        // A saved position is resumed once; later retries use this session's position.
        savedReplayResume[index] = null
        if (waiting[index].active) {
            waiting[index].started()
            // Approved for #587: a show that goes live plays, even after a user pause.
            if (!desiredPlaying && playbackIntentReason == PlaybackHealthIntent.USER_PAUSE)
                setPlaybackIntent(true, PlaybackHealthIntent.RETRY_REJOIN)
        }
        invalidatePlay()
        ViewerMainSteps.time("startSlotBind") {
            playback?.setMember(NativeMixedSide.entries[index], member)
            applyQuality(NativeMixedSide.entries[index])
            surfaces[index].player = host.player
        }
        recordPlaybackHealth(index, PlaybackHealthReason.FEED_PREPARED)
        val join = retryPlaybackJoins[index]
        retryPlaybackJoins[index] = null
        val rejoin = join?.let { retryPlaybackIntent.consume(it.receipt, it.token,
            playback?.member(NativeMixedSide.entries[1 - index])) } == true
        if (join != null && join.retry === retry && epoch.get() == join.run && budget === join.budget &&
            join.budget.active && resumed.get() && !isFinishing && !isDestroyed && sessions[index] === host &&
            playback?.member(NativeMixedSide.entries[index]) === member &&
            rejoin) {
            // Native timing restoration owns its play intent separately from
            // desiredPlaying. Retry may rejoin an exact still-playing sibling,
            // using the ordinary original-player/admission barrier on the tick.
            retryPlaybackStart = null
            playback?.member(NativeMixedSide.entries[1 - index])?.let { sibling ->
                if (join.preserveSibling || runCatching { sibling.timingSnapshot()?.playWhenReady == true }.getOrDefault(false))
                    retryPlaybackStart = RetryPlaybackStart(NativeMixedSide.entries[index], member, sibling)
            }
            setPlaybackIntent(true, PlaybackHealthIntent.RETRY_REJOIN)
            recordPlaybackHealth(index, PlaybackHealthReason.RETRY_REJOIN)
        }
    }

    private fun applyQuality(side: NativeMixedSide): Boolean {
        val preferences = qualitySession?.effective(side) ?: return true
        val member = playback?.member(side) ?: return true
        val accepted = runCatching { member.setQualityPreferences(preferences) }.getOrDefault(false)
        qualityMessage = if (accepted) null else QualityMessage.Refused
        return accepted
    }

    private fun saveQuality(side: NativeMixedSide, kind: NativeQualityKind, reset: Boolean) {
        val state = qualitySession ?: return
        if (savingQuality || playback?.busy == true) return
        val source = activeConfiguredSources.getOrNull(side.ordinal) ?: return
        val instance = checkNotNull(activeInstances.singleOrNull { it.id == source.instanceId })
        val request = if (reset) NativeQualityRequest.auto else state.read(side, kind).effective
        val run = epoch.get()
        val reporter = diagnostics
        savingQuality = true; qualityMessage = QualityMessage.Saving; viewer?.refresh()
        worker.execute {
            val result = runCatching { configuredSourceStore(this, instance).saveQuality(source.id, kind, request) }
                .onFailure { reporter.report(FailureStage.QUALITY_SETTINGS_SAVE, it) }
            handler.post {
                if (epoch.get() != run || qualitySession !== state || isDestroyed) return@post
                savingQuality = false
                result.fold(onSuccess = { values ->
                    qualityDefaults = qualityDefaults.filterKeys { it.instanceId != instance.id } +
                        values.associate { it.choice to it.quality }
                    state.replaceDefaults(qualityDefaults)
                    val applied = NativeMixedSide.entries.map(::applyQuality).all { it }
                    qualityMessage = if (reset) QualityMessage.Reset(kind.toCore(), !applied)
                        else QualityMessage.Saved(kind.toCore(), !applied)
                }, onFailure = {
                    qualityMessage = QualityMessage.SaveFailed
                })
                viewer?.refresh()
            }
        }
    }

    private fun invalidatePlay() { playBarrier?.cancel(); playBarrier = null; playMessage = null }
    private fun pausePair() = pausePair(PlaybackHealthIntent.USER_PAUSE)
    private fun audioOutputLost() {
        when (audioOutputAction(AudioOutputEvent.LOST, playbackIntentReason)) {
            AudioOutputAction.KEEP -> Unit
            AudioOutputAction.HOLD -> setPlaybackIntent(false, PlaybackHealthIntent.OUTPUT_LOSS)
            AudioOutputAction.PAUSE -> pausePair(PlaybackHealthIntent.OUTPUT_LOSS)
        }
    }
    private fun pausePair(reason: PlaybackHealthIntent) {
        cancelPairOffsetPending(FeedRetryBurstAction.Pause)
        setPlaybackIntent(false, reason); invalidatePlay(); playback?.pause(); syncDelayBuild()
        viewer?.refresh(); publishPairTransport()
        saveReplayPositions(force = true)
    }

    private fun playPair() {
        cancelPairOffsetPending(FeedRetryBurstAction.Play)
        setPlaybackIntent(true, PlaybackHealthIntent.USER_PLAY)
        playReadyFeeds()
        publishPairTransport()
    }

    private fun publishPairTransport() {
        val session = pairMediaSession ?: return
        val current = playback
        val playing = NativeMixedSide.entries.any { side ->
            runCatching { current?.member(side)?.timingSnapshot()?.playing == true }.getOrDefault(false)
        }
        val state = when (viewerMediaState(playing, desiredPlaying, current?.playingRequested == true)) {
            MediaSessionState.PLAYING -> PlaybackState.STATE_PLAYING
            MediaSessionState.BUFFERING -> PlaybackState.STATE_BUFFERING
            MediaSessionState.PAUSED -> PlaybackState.STATE_PAUSED
        }
        session.publish(state)
    }

    private fun playReadyFeeds() {
        invalidatePlay()
        val current = playback ?: return
        if (pairOffsetBlocksPlay()) return
        retryPlaybackStart?.let { retry ->
            val siblingSide = NativeMixedSide.entries[1 - retry.side.ordinal]
            if (current.member(retry.side) !== retry.replacement || current.member(siblingSide) !== retry.sibling) {
                retryPlaybackStart = null
                setPlaybackIntent(false, PlaybackHealthIntent.PLAY_REFUSED)
                return
            }
            // The sibling buffers: wait for it (the shared core's rule, #1495).
            val peer = runCatching { retry.sibling.timingSnapshot() }.getOrNull()
            if (rejoinWaits(peer?.core(), peer?.state == Player.STATE_BUFFERING)) {
                playMessage = ViewerStatus.WaitingToRejoin
                return
            }
        }
        // The comparison's original ABEMA page may autoplay while preparing.
        // Its adapter can only confirm isolation once its native host is ready.
        // The default cached flow has no original page and remains independent.
        if (!useCachedAbema && sessions.indices.any { sessions[it]?.providerView != null && !prepared[it] }) {
            playMessage = ViewerStatus.WaitingToPausePlayer
            return
        }
        val hosts = sessions.mapIndexedNotNull { index, host ->
            if (host != null && prepared[index] && failures[index] == null) index to host else null
        }
        if (hosts.isEmpty()) return
        val run = epoch.get()
        val waiting = hosts.indices.toMutableSet()
        lateinit var barrier: PrototypePlayBarrier
        barrier = PrototypePlayBarrier(hosts.size) { accepted ->
            if (playBarrier !== barrier || !resumed.get() || epoch.get() != run || playback !== current) return@PrototypePlayBarrier
            playBarrier = null
            if (accepted) {
                fun active() = resumed.get() && epoch.get() == run && playback === current &&
                    desiredPlaying && budget?.active == true
                val retryStart = retryPlaybackStart
                retryPlaybackStart = null
                val pair = current.pair
                val resumedBefore = pair?.lastOldestResume
                val played = active() && if (retryStart != null) {
                    current.rejoin(retryStart.side, retryStart.replacement, retryStart.sibling)
                } else current.play { side, member ->
                    val index = side.ordinal
                    if (!active() || sessions[index]?.member !== member) false else {
                        failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.LIVE_WINDOW_EXPIRED))
                        active()
                    }
                }
                // #618: a feed that resumed from its oldest recorded point alone
                // no longer holds the applied offset, as after Back to live.
                pair?.lastOldestResume?.takeIf { it !== resumedBefore }?.let { resume ->
                    viewer(ViewerDiagnostic.OldestResume(resume.stale, resume.keepsOffset))
                    if (!resume.keepsOffset && current.pair === pair)
                        pairOffsetEvent(PairOffsetRunEvent.ResumedFromOldest, pair)
                }
                if (!played && playback === current) setPlaybackIntent(false, PlaybackHealthIntent.PLAY_REFUSED)
            } else {
                retryPlaybackStart = null
                current.pause()
                setPlaybackIntent(false, PlaybackHealthIntent.PLAY_REFUSED)
            }
            viewer?.refresh()
        }
        playBarrier = barrier
        hosts.forEachIndexed { slot, (index, host) ->
            try {
                host.pauseOriginal { accepted -> handler.post {
                    if (playBarrier !== barrier || epoch.get() != run || sessions[index] !== host) return@post
                    if (accepted) { waiting.remove(slot); barrier.result(slot, true) }
                    else failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.ORIGINAL_PLAYER_NOT_PAUSED))
                } }
            } catch (_: Exception) { failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.ORIGINAL_PLAYER_NOT_PAUSED)) }
        }
        handler.postDelayed({
            if (playBarrier === barrier) waiting.map { hosts[it].first }.forEach {
                failFeed(it, PrototypeFeedFailure(PrototypeFailureReason.ORIGINAL_PLAYER_NOT_PAUSED))
            }
        }, VIEWER_LIMITS.originalPauseMs.toLong())
    }

    // The host's own failure, else the core's reason for its provider (#1498).
    private fun authorizationFailure(index: Int, host: PrototypeFeedSession) = host.failure ?: PrototypeFeedFailure(
        net.fstab.tachiai.core.authorizationLostReason(
            if (selection?.slots?.getOrNull(index)?.service == PrototypeService.TWITCH) FeedProvider.TWITCH
            else FeedProvider.ABEMA))

    // `fromEngine`: the route engine decided this failure (FailFeeds), so it
    // is not reported back to it.
    private fun failFeed(index: Int, failure: PrototypeFeedFailure, transientAccountReadiness: Boolean = false,
        fromEngine: Boolean = false) {
        if (selection?.slots?.getOrNull(index) == null) return
        if (failures[index] != null) return
        routeReadySent[index] = false
        val member = sessions.getOrNull(index)?.member ?: playback?.member(NativeMixedSide.entries[index])
        val snapshot = runCatching { member?.diagnosticSnapshot() }.getOrNull()
        val now = SystemClock.elapsedRealtime()
        val offset = pairOffsetSession?.state
        // Capture once before either failed member invalidates the shared pair.
        // The second failure must not turn the first receipt's active offset off.
        // A saved offset still waiting to be restored, or still building its
        // delay (#618), counts as wanted too.
        pairOffsetEvent(PairOffsetRunEvent.FeedFailed(enabled = offset?.preference?.enabled == true,
            enabledApplied = offset?.enabledApplied == true, buildingDelay = offset?.busy == true && playback?.pair?.delayBuild != null))
        // The shared core's plan for this failure (#1308).
        val plan = feedFailurePlan(FeedFailurePlanInput(failure.toCore(), canRetryFeed(index), resumed.get(), disposing,
            explicitPlaybackHeld()))
        val waitingNow = updateWaiting(index, failure, now, transientAccountReadiness, plan.waitingAllowed)
        if (waitingNow) refreshAiring(index)
        // Waiting is not a recovery incident: its checks spend no automatic retries.
        if (waitingNow) automaticRecovery[index].cancel()
        val transport = latestFeedTransport(index, snapshot, now)
        val autoDecision = if (waitingNow) FeedAutoRecoveryDecision.SKIPPED else automaticRecovery[index].failed(member, failure,
            transport,
            live = snapshot?.liveClock ?: (selection?.slots?.getOrNull(index)?.kind == PrototypePlaybackKind.LIVE),
            allowRecovery = plan.automaticRecoveryAllowed,
            restoreOffset = pairOffsetRun.incidentRestore == true,
            nowMs = now,
            authorizationRefreshSupported = selection?.slots?.getOrNull(index)?.service == PrototypeService.ABEMA && member != null,
            httpFailure = snapshot?.httpFailure, transientAccountReadiness = transientAccountReadiness,
            playerFailure = snapshot?.playerFailure, periodBoundaryAgeMs = snapshot?.periodBoundaryAgeMs)
        // A normal stop or a feed's end is expected; a limit needs retained failure evidence.
        val ended = failure.reason in setOf(PrototypeFailureReason.REPLAY_ENDED, PrototypeFailureReason.BROADCAST_ENDED)
        // Waiting checks repeat for as long as a show is off air; they aren't failures.
        if (failure.reason != PrototypeFailureReason.STOPPED && !ended && !waitingNow)
            failure.startup?.let { feedDiagnostics(index).reportFailure(FailureStage.FEED_FAILURE, SafeFailure.startup(it), failure.reason) }
                ?: feedDiagnostics(index).report(FailureStage.FEED_FAILURE, reason = failure.reason)
        recordPlaybackHealth(index, PlaybackHealthReason.FEED_FAILURE)
        when (autoDecision) {
            FeedAutoRecoveryDecision.SCHEDULED -> recordPlaybackHealth(index, PlaybackHealthReason.AUTO_RETRY_SCHEDULED)
            FeedAutoRecoveryDecision.EXHAUSTED -> recordPlaybackHealth(index, PlaybackHealthReason.AUTO_RETRY_EXHAUSTED)
            FeedAutoRecoveryDecision.SKIPPED -> Unit
        }
        failures[index] = failure
        // Play again starts an ended replay from its beginning, not its last position.
        if (plan.forgetReplayPosition) feedRetries[index].forgetReplay()
        if (plan.notAiringChecked) notAiringChecks[index] = failure to System.currentTimeMillis()
        retryPlaybackIntent.cancel(index); retryPlaybackJoins[index] = null
        retryPlaybackStart = null
        timingEvidenceRequest?.let { writeTimingEvidence(it); timingEvidenceRequest = null }
        pairOffsetEvent(PairOffsetRunEvent.BaselineLost)
        feedRetries[index].invalidate()
        // #722: the player's text-free failure record, when it failed.
        val player = snapshot?.playerFailure
        logDiagnostic(Log.DEBUG, DiagnosticTag.VIEWER, diagnosticFields(DiagnosticKey.SLOT to NativeMixedSide.entries[index],
            DiagnosticKey.FAILURE to failure.reason, DiagnosticKey.HTTP to (failure.httpStatus ?: 0)) +
            (player?.closedFields().orEmpty()) +
            diagnosticFields(DiagnosticKey.PERIOD_BOUNDARY_AGE_MS to snapshot?.periodBoundaryAgeMs?.takeIf { player != null },
                DiagnosticKey.AUTO_RECOVERY to autoDecision))
        invalidatePlay()
        playback?.setMember(NativeMixedSide.entries[index], null)
        prepared[index] = false
        surfaces.getOrNull(index)?.player = null
        val host = sessions[index]
        sessions = sessions.toMutableList().also { it[index] = null }
        val closed = cachedRun?.let { cachedCleanup.closeFeed(it, index) } ?:
            (feedDiagnostics(index).cleanupAll(FailureStage.FEED_CLOSE) { host?.close() } && host?.cleanupFailed != true)
        // The core's plan once the feed closed (#1308): an unconfirmed
        // cleanup fails the running feeds and stops playback; the routes are
        // released once no feed can use them.
        fun viewerPlan() = feedViewerPlan(FeedViewerInput(selectedSlotIndices().map {
            FeedViewerFeed(failures[it] != null, failures[it]?.recoveryAction() != null, waiting[it].active)
        }, cleanupUnconfirmed = !closed, routeSwitching = this.routeRun?.switching == true))
        if (!closed) {
            feedDiagnostics(index).report(FailureStage.FEED_CLEANUP_UNCONFIRMED)
            cleanupFailed = true
            budget?.stop()
            viewerPlan().failRunning?.let { cleanup ->
                selectedSlotIndices().filter { failures[it] == null }.forEach { failFeed(it, cleanup.toPrototype()) }
            }
        }
        if (NativeMixedSide.entries.all { playback?.member(it) == null }) focus?.release()
        // #271, R7: the engine moves the feed's route group to another
        // configured route once its automatic retry burst of route transport
        // failures is exhausted.
        val routeRun = routeRun
        if (!fromEngine && routeRun != null) routeRun.send(RouteEvent.FeedFailed(routeRun.run, routeRun.feed(index),
            RouteFeedFailureInput(failure.toCore(), transport?.let(::routeFeedTransport),
                CoreRecoveryDecision.valueOf(autoDecision.name), waitingNow, canRetryFeed(index) && !disposing)))
        // Planned once the engine heard the failure, which can start a route switch.
        val viewerPlan = viewerPlan()
        if (viewerPlan.releaseRoutes) releaseRoutes()
        updateProgress()
        viewer?.refresh()
        updateRecoveryState()
        // Releasing the routes can find their cleanup unconfirmed too.
        if (!disposing) (viewerPlan.stop ?: PlaybackNotice.StoppedCleanupUnconfirmed.takeIf { cleanupFailed })?.let { stopToPicker(it) }
    }

    // Whether this failure keeps (or puts) the feed in waiting (#587). The
    // policy is FeedWaitingState.failed; the core's failure plan ends waiting
    // when the feed can't be retried or the viewer is left.
    private fun updateWaiting(index: Int, failure: PrototypeFeedFailure, now: Long, transientAccount: Boolean,
        allowed: Boolean): Boolean {
        val state = waiting[index]
        if (!allowed) { state.cancel(); return false }
        val channel = selection?.slots?.getOrNull(index)?.resource?.intent == CatalogIntent.CHANNEL
        return state.failed(failure, channel, waitingLookup[index], now, System.currentTimeMillis(), transientAccount)
    }

    // A waiting ABEMA channel's scheduled program (#560), on each refresh of its
    // waiting state. The pane shows at once and gains the schedule line when an
    // answer arrives; the lookup runs on its own worker, never delays a check,
    // Check now or Retry, and a superseded or late result is dropped.
    private fun refreshAiring(index: Int) {
        val state = waiting[index]
        val lookup = airing[index]
        val source = selection?.slots?.getOrNull(index) ?: return
        if (!useCachedAbema || !state.active || state.kind != FeedWaitingKind.CHANNEL || state.accountRecheck ||
            source.service != PrototypeService.ABEMA || source.resource.intent != CatalogIntent.CHANNEL) return
        state.programStart(lookup.start(System.currentTimeMillis()))
        // The lookup's metadata runtime leases the route this feed holds (#275).
        val ownerProof = routeOwners[source.instanceId]?.proof ?: return
        val token = lookup.begin(SystemClock.elapsedRealtime(), System.currentTimeMillis()) ?: return
        val run = epoch.get()
        val canUse = { resumed.get() && epoch.get() == run && !isFinishing }
        val result = { catalogResult: CatalogResult<net.fstab.tachiai.provider.catalog.CatalogAiring> ->
            handler.post {
                if (airing[index] !== lookup ||
                    !lookup.complete(token, catalogResult, SystemClock.elapsedRealtime(), System.currentTimeMillis())) return@post
                if (waiting[index] === state && state.active) state.programStart(lookup.start(System.currentTimeMillis()))
                viewer?.refresh()
            }
        }
        try {
            airingWorker.execute {
                result(try {
                    net.fstab.tachiai.provider.abema.androidAbemaChannelCatalog(this, source.instanceId, emptyMap(),
                        canUse = canUse, expectedOwnerProof = ownerProof).use { it.airing(source.resource, System.currentTimeMillis()) }
                } catch (_: Throwable) { CatalogResult.Failure(CatalogFailure.TEMPORARY) })
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { lookup.complete(token,
            CatalogResult.Failure(CatalogFailure.TEMPORARY), SystemClock.elapsedRealtime(), System.currentTimeMillis()) }
    }

    // The stream's names that choose the glossary (#1752): saved title, episode title and identities.
    private fun frameTextStreamNames(index: Int): List<String> {
        val feed = selection?.slots?.getOrNull(index) ?: return emptyList()
        return listOfNotNull(activeConfiguredSources.getOrNull(index)?.entry?.title,
            feed.episodeTitle, feed.resource.identity, feed.collection?.identity)
    }

    // A live ABEMA channel's airing programme for the glossary (#1752), while
    // Translate text in video runs on it: looked up at the start and again when
    // the programme ends, as the shared core decides, through the same route
    // and worker as the waiting pane's lookups (#560). A failed lookup changes
    // nothing visible; a superseded or late result is dropped.
    private fun processFrameTextAiring() {
        val index = frameTextSide ?: return
        val source = selection?.slots?.getOrNull(index) ?: return
        if (!useCachedAbema || !resumed.get() || source.service != PrototypeService.ABEMA ||
            source.resource.intent != CatalogIntent.CHANNEL) return
        val lookup = frameTextAiring[index]
            ?: FrameTextAiringLookup(frameTextStreamNames(index), System.currentTimeMillis()).also { frameTextAiring[index] = it }
        // The lookup's metadata runtime leases the route this feed holds (#275).
        val ownerProof = routeOwners[source.instanceId]?.proof ?: return
        val token = lookup.begin(System.currentTimeMillis()) ?: return
        val run = epoch.get()
        val canUse = { resumed.get() && epoch.get() == run && !isFinishing }
        val result = { catalogResult: CatalogResult<net.fstab.tachiai.provider.catalog.CatalogAiring> ->
            handler.post {
                if (frameTextAiring[index] !== lookup || !lookup.complete(token, catalogResult, System.currentTimeMillis())) return@post
                viewer?.refresh()
            }
        }
        try {
            airingWorker.execute {
                result(try {
                    net.fstab.tachiai.provider.abema.androidAbemaChannelCatalog(this, source.instanceId, emptyMap(),
                        canUse = canUse, expectedOwnerProof = ownerProof).use { it.airing(source.resource, System.currentTimeMillis()) }
                } catch (_: Throwable) { CatalogResult.Failure(CatalogFailure.TEMPORARY) })
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            lookup.complete(token, CatalogResult.Failure(CatalogFailure.TEMPORARY), System.currentTimeMillis())
        }
    }

    private fun processWaitingChecks() {
        val now = SystemClock.elapsedRealtime()
        waiting.forEachIndexed { index, state ->
            if (!state.active || !resumed.get() || failures[index] == null || feedRetries[index].retrying) return@forEachIndexed
            val check = state.takeDue(now) ?: return@forEachIndexed
            if (!requestFeedRetry(index, origin = FeedRetryOrigin.WAITING_CHECK)) state.deferred(check, now)
        }
    }

    // The shared core decides (#1308); a feed whose configured routes all
    // failed (#271) retries them from the top.
    private fun canRetryFeed(index: Int): Boolean = feedRetryAvailable(FeedRetryAvailability(
        playbackActive = useCachedAbema && !cleanupFailed && budget?.active == true &&
            cachedRun?.let(cachedCleanup::current) == true,
        routeHeld = selection?.slots?.getOrNull(index)?.instanceId?.let(routes::containsKey) == true,
        routesExhausted = routeRun?.exhausted(index) == true, failure = failures[index]?.toCore()))

    // The pane's action, the user's Retry, a waiting check or an automatic
    // attempt, as the shared core plans it (#1308).
    private fun requestFeedRetry(index: Int, automatic: FeedAutoRecoveryRequest? = null,
        origin: FeedRetryOrigin = if (automatic != null) FeedRetryOrigin.AUTOMATIC else FeedRetryOrigin.USER): Boolean {
        if (automatic != null && !automaticRecovery[index].current(automatic)) return false
        val plan = feedRetryPlan(FeedRetryRequest(origin, failures[index]?.toCore(), waiting[index].active, canRetryFeed(index),
            routeMoving = routeRun?.moving(index) == true, retrying = feedRetries[index].requested || feedRetries[index].retrying))
        val reopen = when (plan) {
            FeedRetryPlan.Refused -> return false
            FeedRetryPlan.CheckNow -> {
                waiting[index].checkNow(SystemClock.elapsedRealtime()); viewer?.refresh()
                return true
            }
            // Retry after exhaustion walks the configured order from the top again.
            FeedRetryPlan.RouteRetry -> {
                val routeRun = routeRun ?: return false
                routeRun.send(RouteEvent.UserRetry(routeRun.run, routeRun.feed(index)))
                return routeRun.moving(index)
            }
            is FeedRetryPlan.Reopen -> plan
        }
        if (!feedRetries[index].request()) return false
        // Play again starts the replay from its beginning and forgets its saved position.
        if (reopen.forgetSavedReplayPosition) forgetReplayPositions(listOf(index))
        val sibling = playback?.member(NativeMixedSide.entries[1 - index])
        val siblingRequested = runCatching { sibling?.timingSnapshot()?.playWhenReady == true }.getOrDefault(false)
        val intent = retryIntentPolicy.plan(
            savedOffsetEnabled = pairOffsetSession?.state?.preference?.enabled == true,
            automaticRestoreOffset = automatic?.restoreOffset, incidentRestoreWanted = pairOffsetRun.incidentRestore,
            desiredPlaying = desiredPlaying, siblingRequested = siblingRequested,
            explicitPlaybackHeld = explicitPlaybackHeld())
        if (reopen.endsAutomaticRecovery) automaticRecovery[index].cancel()
        // This fresh explicit retry supersedes older timing actions. A later
        // Pause/focus loss/new adjustment will suppress restoration again.
        pairOffsetEvent(PairOffsetRunEvent.RetryPlanned(CoreRetryIntentDecision(intent.restoreOffset,
            intent.skipOffsetStartup, intent.resumePlayback), setsIncident = reopen.endsAutomaticRecovery))
        retryAccountReady[index] = false
        val currentBudget = budget ?: return false
        val token = Any()
        val receipt = retryPlaybackIntent.arm(index, token, sibling, intent.resumePlayback,
            allowSiblingReplacement = automatic != null)
        retryPlaybackJoins[index] = RetryPlaybackJoin(receipt, token, feedRetries[index], epoch.get(), currentBudget, siblingRequested)
        retryDeadline[index] = SystemClock.elapsedRealtime() + reopen.cleanupDeadlineMs
        recordPlaybackHealth(index, PlaybackHealthReason.RETRY_REQUESTED)
        if (automatic != null) recordPlaybackHealth(index, PlaybackHealthReason.AUTO_RETRY_STARTED)
        viewer?.refresh()
        return true
    }

    // Automatic playback route recovery (#271; user decisions 2026-11-26) and
    // configuration changes during playback (R12; user decisions 2026-12-03)
    // are the process route engine's (#991 R7-R12). Feeds on one saved route
    // or on System network move together, whichever instance they belong to
    // (D3). Each effect is carried out by the code that did it before: feeds
    // retire with confirmed cleanup, the switched-away route closes, a fresh
    // startup walk validates the next configured route through the provider,
    // and the feeds retry through the existing feed recovery path.
    private fun routeOrdinal(owner: ProviderEffectiveRoute) = owner.candidateProofs.indexOf(owner.proof) + 1

    // TachiaiPrototype's lines: the core picks the line from what happened (#1380).
    private fun viewer(diagnostic: ViewerDiagnostic) = logViewerDiagnostic(diagnostic)

    // Effects reach main in order; one emitted while another is carried out
    // waits for it.
    private fun carryRouteEffects(routeRun: ViewerRouteRun, effects: List<RouteEffect>) {
        routeEffects.addLast(routeRun to effects)
        if (carryingRoutes) return
        carryingRoutes = true
        try {
            while (routeEffects.isNotEmpty()) {
                val (owner, batch) = routeEffects.removeFirst()
                if (this.routeRun === owner) carryRouteBatch(owner, batch)
            }
        } finally { carryingRoutes = false }
        viewer?.refresh(); updateProgress()
    }

    private fun carryRouteBatch(routeRun: ViewerRouteRun, effects: List<RouteEffect>) {
        val announced = mutableSetOf<String>()
        var switchEnded = false
        for (effect in effects) {
            if (this.routeRun !== routeRun || disposing) return
            when (effect) {
                is RouteEffect.FailFeeds -> effect.feeds.mapNotNull(routeRun::slot).forEach { index ->
                    val instanceId = selection?.slots?.getOrNull(index)?.instanceId ?: return@forEach
                    // The engine's failure replaces the feed's current one.
                    failures[index] = null
                    failFeed(index, effect.failure.toPrototype(routePlan?.startupRejection(instanceId)), fromEngine = true)
                }
                is RouteEffect.RetireFeeds -> retireForRouteSwitch(routeRun, effect)
                is RouteEffect.StopRoute -> stopSwitchRoute(routeRun, effect.route)
                is RouteEffect.RetireScopes -> retireRouteScopes(effect.instanceIds.toSet())
                is RouteEffect.ReadSettings -> readSwitchSettings(routeRun)
                is RouteEffect.AwaitScopeCleanup -> awaitSwitchCleanup(routeRun, effect)
                is RouteEffect.TryRoute -> walkSwitchRoute(routeRun, effect)
                is RouteEffect.StartRoute -> startSwitchRoute(routeRun, effect.route)
                is RouteEffect.ApplySharedRoute -> applySwitchRoute(routeRun, effect)
                is RouteEffect.RetryFeeds -> retryRouteSwitch(routeRun, effect)
                is RouteEffect.StopViewer -> {
                    if (effect.reason == ViewerStop.CLEANUP_UNCONFIRMED && routeRetiring == null) cleanupFailed = true
                    stopToPicker(viewerStopNotice(effect.reason, starting = false))
                    return
                }
                // Once a moved feed is ready again, a brief notice names its
                // route, once per route.
                is RouteEffect.Notice -> (effect.notice as? RouteNotice.NowUsing)?.let { notice ->
                    val text = routeNoticeText(notice).render()
                    if (announced.add(text)) viewer?.announce(text)
                }
                is RouteEffect.Diagnostic -> {
                    logRouteDiagnostic(routeRun, effect.diagnostic)
                    if (effect.diagnostic.end != RouteSwitchEnd.SWITCHED) switchEnded = true
                }
                // A switch walk's progress, results and cancellation are its walker's.
                else -> Unit
            }
        }
        if (switchEnded) endSwitchWalks()
    }

    // Closed diagnostics as before: ordinals and slots, never route names.
    private fun logRouteDiagnostic(routeRun: ViewerRouteRun, diagnostic: RouteDiagnostic) {
        val slots = diagnostic.feeds.mapNotNull(routeRun::slot).map { NativeMixedSide.entries[it].core() }
        // routeSwitch=SWITCHED, EXHAUSTED or STOPPED (#1320); the core picks
        // the fields (#1380).
        viewer(ViewerDiagnostic.RouteSwitch(diagnostic, slots))
    }

    private fun routeSwitchActive(routeRun: ViewerRouteRun) =
        this.routeRun === routeRun && resumed.get() && !isFinishing && !isDestroyed && !disposing

    // R10 step 1: playing members already failed (FailFeeds); a queued retry
    // is withdrawn, and each feed's cleanup is confirmed before its route closes.
    private fun retireForRouteSwitch(routeRun: ViewerRouteRun, effect: RouteEffect.RetireFeeds) {
        routeRetiring = effect
        effect.feeds.mapNotNull(routeRun::slot).forEach { index ->
            automaticRecovery[index].cancel()
            if (retryAccountCheck?.index == index) { retryAccountCheck = null; accountReadiness.cancelCheck() }
            if (failures[index] == null) failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.ROUTE_SWITCHING), fromEngine = true)
            else { feedRetries[index].invalidate(); retryPlaybackIntent.cancel(index); retryPlaybackJoins[index] = null }
            if (selection?.slots?.getOrNull(index) != null && failures[index] != null)
                failures[index] = PrototypeFeedFailure(PrototypeFailureReason.ROUTE_SWITCHING)
        }
        processRouteRetirement()
    }

    // The engine's deadline stops the viewer when cleanup stays unconfirmed.
    private fun processRouteRetirement() {
        val routeRun = routeRun ?: return
        val retiring = routeRetiring ?: return
        val owned = cachedRun
        val slots = retiring.feeds.mapNotNull(routeRun::slot)
        // Without the cached coordinator, a failed feed closed at once.
        if (owned != null) {
            if (!slots.all { cachedCleanup.feedClosed(owned, it) }) return
            slots.forEach { cachedCleanup.retireClosedFeed(owned, it) }
        }
        routeRetiring = null
        routeRun.send(RouteEvent.FeedsRetired(routeRun.run, retiring.switch, true))
    }

    // R10 step 2: the switched-away route closes once nothing outside the
    // group uses it, so a new route with the same tunnel identity can start.
    // A whole-run release closes every route in releaseRoutes instead.
    private fun stopSwitchRoute(routeRun: ViewerRouteRun, key: String) {
        if (routeRun.state?.released == true) return
        val route = routeForKey(key)
        val owned = cachedRun
        if (route == null || owned == null) { routeRun.send(RouteEvent.RouteStopped(key, route == null)); return }
        switchRoutes.remove(key)
        val reporter = diagnostics
        try {
            routeSwitchWorker.execute {
                val confirmed = reporter.cleanupAll(FailureStage.ROUTE_CLOSE) { route.close() }
                handler.post {
                    cachedCleanup.retireRoute(owned, route, confirmed)
                    if (this.routeRun === routeRun) routeRun.send(RouteEvent.RouteStopped(key, confirmed))
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { routeRun.send(RouteEvent.RouteStopped(key, false)) }
    }

    private fun retireRouteScopes(ids: Set<String>) {
        routes = routes - ids; routeOwners = routeOwners - ids; routeProfiles = routeProfiles - ids; routeChoices = routeChoices - ids
        val oldScopes = synchronized(startupLock) {
            startupScopes.filterKeys { it in ids }.also { startupScopes = startupScopes - ids }
        }
        oldScopes.forEach { (id, scope) -> ProviderStartupScopeCleanup.retire(id, scope) }
    }

    // R10 step 3: a fresh owner read.
    private fun readSwitchSettings(routeRun: ViewerRouteRun) {
        val read = androidRouteSettingsRead(this)
        try { routeSwitchWorker.execute { routeRun.sendRead(read) { listOf(RouteEvent.SettingsObserved(it)) } } }
        catch (_: java.util.concurrent.RejectedExecutionException) {
            routeRun.send(RouteEvent.SettingsObserved(OwnerRead.Cancelled))
        }
    }

    // R10 step 4: the instance's previous startup scope's cleanup.
    private fun awaitSwitchCleanup(routeRun: ViewerRouteRun, effect: RouteEffect.AwaitScopeCleanup) {
        fun active() = routeSwitchActive(routeRun)
        try {
            routeSwitchWorker.execute {
                val admission = when (ProviderStartupScopeCleanup.awaitReady(effect.instanceId,
                    SystemClock.elapsedRealtime() + ROUTE_STARTUP_LIMITS.scopeCleanupWaitMs, ::active)) {
                    ProviderStartupCleanupAdmission.READY -> CleanupAdmission.READY
                    ProviderStartupCleanupAdmission.CLEANUP_UNCONFIRMED -> CleanupAdmission.CLEANUP_UNCONFIRMED
                    else -> CleanupAdmission.CANCELLED
                }
                routeRun.send(RouteEvent.ScopeCleanupReady(effect.switch, effect.instanceId, admission))
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            routeRun.send(RouteEvent.ScopeCleanupReady(effect.switch, effect.instanceId, CleanupAdmission.CANCELLED))
        }
    }

    // R10 step 5: the engine's walk for one instance, through the existing
    // provider attempts on a startup built on the engine's scope. No System
    // fallback is added.
    private fun walkSwitchRoute(routeRun: ViewerRouteRun, attempt: RouteEffect.TryRoute) {
        val id = attempt.instanceId
        val service = selection?.slots?.firstOrNull { it?.instanceId == id }?.service ?: return
        val settingsRead = androidRouteSettingsRead(this)
        fun active() = routeSwitchActive(routeRun)
        try {
            routeSwitchWorker.execute {
                fun instances() = providerInstanceStore(this).read { legacyProviderSettings(this) }
                val walked = RouteOwnershipEngine.process.read { state -> state?.scopes?.firstOrNull { it.scope == attempt.scope }?.pool?.proof }
                val pool = runCatching { captureProviderRoutePool(id, service, ::instances, connectionProfileStore(this)::snapshot) }
                    .getOrNull()?.takeIf { it.proof == walked }
                if (pool == null || !active()) {
                    // The list changed since the engine read it: a fresh read
                    // restarts the walk on the new list (R12); otherwise it stops.
                    routeRun.sendRead(settingsRead) { read -> listOf(RouteEvent.AttemptResult(attempt.scope, attempt.attempt,
                        net.fstab.tachiai.core.AttemptOutcome.Rejected(net.fstab.tachiai.core.StartupRejection(
                            net.fstab.tachiai.core.ProviderStartupFailure.CANCELLED, null)), read)) }
                    return@execute
                }
                val startup = androidProviderRouteSwitchStartup(this, pool, attempt)
                val previous = synchronized(startupLock) {
                    if (!active()) null else startupScopes[id].also { startupScopes = startupScopes + (id to startup) }
                }
                previous?.takeIf { it !== startup }?.let { ProviderStartupScopeCleanup.retire(id, it) }
                if (synchronized(startupLock) { startupScopes[id] !== startup }) {
                    ProviderStartupScopeCleanup.retire(id, startup); return@execute
                }
                val result = when (service) {
                    PrototypeService.ABEMA -> prepareAndroidAbemaViewerStartup(this, startup, ::active)
                    PrototypeService.TWITCH -> prepareAndroidTwitchCatalogStartup(this, id, startup, ::active)
                }
                // Main learns the walk's owner before the engine's next effects.
                val owner = (result as? ProviderStartupResult.Ready)?.owner ?: (result as? ProviderStartupResult.HeldForMutation)?.owner
                handler.post {
                    if (this.routeRun !== routeRun) return@post
                    switchWalks[id] = startup
                    if (owner != null) switchOwners[id] = owner
                }
                if (!startup.settle(result)) {
                    synchronized(startupLock) { if (startupScopes[id] === startup) startupScopes = startupScopes - id }
                    ProviderStartupScopeCleanup.retire(id, startup)
                    handler.post { if (switchWalks[id] === startup) switchWalks.remove(id); switchOwners.remove(id) }
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            routeRun.send(RouteEvent.AttemptResult(attempt.scope, attempt.attempt, net.fstab.tachiai.core.AttemptOutcome.Rejected(
                net.fstab.tachiai.core.StartupRejection(net.fstab.tachiai.core.ProviderStartupFailure.CANCELLED, null)),
                OwnerRead.Cancelled))
        }
    }

    // R10 step 6: this run's session for a newly chosen route.
    private fun startSwitchRoute(routeRun: ViewerRouteRun, key: String) {
        val owner = switchOwners.values.firstOrNull { it.candidate.configuration == key }
        val preparation = routePreparation
        val owned = cachedRun
        if (owner == null || preparation == null || owned == null) {
            routeRun.send(RouteEvent.RouteStarted(key, false)); return
        }
        // The switch's producer ends with its result, so a run that stops
        // afterwards can still close its routes.
        val produced = cachedCleanup.produce(owned, routeSwitchWorker, { preparation.cleanupConfirmed }, create = {
            check(routeSwitchActive(routeRun))
            var partial: CachedViewerRouteBackend? = null
            RouteSession.createRetained(owner.profile, preparation, ownBackend = { backend ->
                CachedViewerRouteBackend(backend).also {
                    partial = it
                    cachedCleanup.route(owned, it)
                }
            }).also { route -> cachedCleanup.route(owned, route, partial) }
        }) { route ->
            if (route != null) switchRoutes[key] = route
            if (this.routeRun === routeRun) routeRun.send(RouteEvent.RouteStarted(key, route != null))
        }
        if (!produced) routeRun.send(RouteEvent.RouteStarted(key, false))
    }

    // R10 step 7: ABEMA's helper WebViews share one process-wide proxy override.
    private fun applySwitchRoute(routeRun: ViewerRouteRun, effect: RouteEffect.ApplySharedRoute) {
        val route = routeForKey(effect.route)
        val owned = cachedRun
        if (!useCachedAbema || route == null || owned == null) {
            routeRun.send(RouteEvent.SharedRouteApplied(routeRun.run, effect.switch, !useCachedAbema)); return
        }
        cachedCleanup.proxyWillChange(owned)
        var completed = false
        fun complete(accepted: Boolean) {
            if (completed) return
            completed = true
            if (this.routeRun === routeRun) routeRun.send(RouteEvent.SharedRouteApplied(routeRun.run, effect.switch, accepted))
        }
        try { webRoute.install(route, ::complete, diagnostics) }
        catch (error: Throwable) {
            diagnostics.report(FailureStage.WEB_ROUTE_INSTALL, error)
            complete(false)
        }
        handler.postDelayed({
            if (!completed && this.routeRun === routeRun) diagnostics.report(FailureStage.ROUTE_INSTALL_TIMEOUT)
            complete(false)
        }, VIEWER_LIMITS.routeInstallMs.toLong())
    }

    // R10 step 8: the run's owners are the walks' choices. Each feed's first
    // attempt on the new route uses the existing retry path: fresh
    // route-bound account readiness, preparation and playback intent.
    private fun retryRouteSwitch(routeRun: ViewerRouteRun, effect: RouteEffect.RetryFeeds) {
        for (owner in routeRun.state?.owners.orEmpty()) {
            val id = owner.instanceId
            val effective = switchOwners[id]?.takeIf { it.proof == owner.candidate.proof } ?: continue
            val route = routeForKey(owner.candidate.configuration) ?: continue
            routes = routes + (id to route); routeOwners = routeOwners + (id to effective)
            routeProfiles = routeProfiles + (id to Result.success(effective.profile)); routeChoices = routeChoices + (id to effective.choice)
            if (BuildConfig.DEBUG && DebugRouteFaults.faulted(effective.routeIdentity)) route.debugFault = true
        }
        switchOwners.clear(); switchWalks.clear(); switchRoutes.clear()
        val now = SystemClock.elapsedRealtime()
        effect.feeds.mapNotNull(routeRun::slot).forEach { index ->
            if (selection?.slots?.getOrNull(index) == null || failures[index] == null) return@forEach
            val started = if (effect.retry == RetryKind.MANUAL) requestFeedRetry(index)
                else automaticRecovery[index].routeSwitched(pairOffsetRun.incidentRestore == true, now)
                    ?.let { requestFeedRetry(index, it) } == true
            if (!started) {
                failures[index] = null
                failFeed(index, routeFailedFeed(selection?.slots?.getOrNull(index)?.instanceId?.let(routeChoices::get)))
            }
        }
    }

    // A switch that exhausted or stopped: its walks' scopes retire; the
    // routes it started were stopped (StopRoute).
    private fun endSwitchWalks() {
        val walks = switchWalks.toMap()
        switchWalks.clear(); switchOwners.clear(); switchRoutes.clear()
        walks.forEach { (id, startup) ->
            synchronized(startupLock) { if (startupScopes[id] === startup) startupScopes = startupScopes - id }
            ProviderStartupScopeCleanup.retire(id, startup)
        }
    }

    private fun stopRouteRun() {
        routeRun?.stop(); routeRun = null; routePlan = null
        routeEffects.clear(); routeRetiring = null
        switchWalks.clear(); switchOwners.clear(); switchRoutes.clear()
        routeReadySent.fill(false); streamRemovedSent.fill(false)
    }

    // Status's route line for a feed (user decision 2026-11-26, PR #732); the
    // pane during a switch or configuration change (R11, R12) is feedPane's.
    private fun feedRouteStatus(index: Int): String? = routeRun?.answer(index).statusText()

    // A feed's pane text and recovery button: the shared core decides which
    // wins (#991). A waiting feed keeps its waiting text through its own checks.
    private fun feedPane(index: Int): ViewerFeedPane {
        val failure = failures[index]
        val canRetry = canRetryFeed(index)
        val now = System.currentTimeMillis()
        val waitingPane = waiting[index].takeIf { it.active && canRetry }?.let {
            ViewerFeedWaiting(it.kind, it.startEpochMs, it.lastCheckedEpochMs, now,
                airing[index].program(now)?.let { program -> program.copy(title = viewerProviderText(index, program.title)) },
                it.notOpen)
        }
        val accountCheck = retryAccountCheck?.takeIf { it.index == index }
        return viewerFeedPane(
            routeNotice = routeRun?.answer(index)?.pane,
            routeMoving = routeRun?.moving(index) == true,
            accountChecking = accountCheck != null,
            accountRenewing = accountCheck?.renewing == true,
            waiting = waitingPane,
            canRetry = canRetry,
            retrying = feedRetries[index].retrying,
            recovery = automaticRecovery[index],
            failure = failure,
            notAiringCheckedAtEpochMs = notAiringChecks[index]?.takeIf { failure != null && it.first === failure }?.second,
            accountMessage = accountCheckMessages[index]?.takeIf { failure != null && it.first === failure }?.second,
            prepared = prepared[index],
            resumeTargetMs = replayResumeLoads[index]?.targetMs?.takeIf { replayResumeFromSaved[index] },
        )
    }

    // The engine learns which feeds play again (a moved feed's "Now using"
    // notice) and which sustained a minute of playback (the pass ends).
    private fun processRouteNotices() {
        val routeRun = routeRun ?: return
        val now = SystemClock.elapsedRealtime()
        val events = selectedSlotIndices().flatMap { index ->
            listOfNotNull(
                RouteEvent.FeedReady(routeRun.run, routeRun.feed(index)).takeIf {
                    prepared[index] && failures[index] == null && !routeReadySent[index]
                }?.also { routeReadySent[index] = true },
                RouteEvent.FeedHealthy(routeRun.run, routeRun.feed(index), true).takeIf { automaticRecovery[index].sustained(now) })
        }
        if (events.isNotEmpty()) routeRun.send(events)
    }

    // R12: while a run plays, the provider setup is read again every few
    // seconds. A changed route list reaches the engine; a configured stream
    // that left its provider's list stops its feed.
    private fun processRouteSettings() {
        val routeRun = routeRun ?: return
        if (!useCachedAbema || routesPending || budget?.active != true) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastRouteSettingsCheck < ROUTE_ENGINE_TIMINGS.settingsCheckMs || !routeSettingsChecking.compareAndSet(false, true)) return
        lastRouteSettingsCheck = now
        val read = androidRouteSettingsRead(this)
        val streams = selectedSlotIndices().mapNotNull { index ->
            activeConfiguredSources.getOrNull(index)?.takeIf { !streamRemovedSent[index] }?.let { index to it }
        }
        try {
            routeSettingsWorker.execute {
                try {
                    routeRun.observeSettings(read)
                    val instances = runCatching { providerInstanceStore(this).read { legacyProviderSettings(this) } }.getOrNull()
                    // Only the playing streams' instances are read; the shared
                    // core decides which streams were removed (#1381).
                    val configured = instances?.map { instance ->
                        ConfiguredStreams(instance.id, if (streams.none { it.second.instanceId == instance.id }) null
                            else runCatching { configuredSourceStore(this, instance).read().map { it.id } }.getOrNull())
                    }
                    val removed = streams.filter { (_, source) ->
                        configuredStreamRemoved(source.instanceId, source.id, configured)
                    }.map { it.first }
                    if (removed.isNotEmpty()) handler.post {
                        if (this.routeRun !== routeRun) return@post
                        removed.forEach { index ->
                            if (!streamRemovedSent[index]) {
                                streamRemovedSent[index] = true
                                routeRun.send(RouteEvent.StreamRemoved(routeRun.run, routeRun.feed(index)))
                            }
                        }
                    }
                } finally { routeSettingsChecking.set(false) }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { routeSettingsChecking.set(false) }
    }

    // R12: an unchanged route that the engine re-pinned to its instance's new
    // pool keeps playing; later account checks and preparations bind to it.
    private fun repinRouteOwners() {
        val routeRun = routeRun ?: return
        if (repinningRoutes) return
        val stale = routeOwners.mapNotNull { (id, owner) ->
            routeRun.owner(id)?.takeIf { it.proof != owner.proof && it.configuration == owner.candidate.configuration &&
                it.choice == owner.choice.toCore() }?.let { Triple(id, owner.configuredInstance.service, it.proof) }
        }
        if (stale.isEmpty()) return
        repinningRoutes = true
        try {
            routeSettingsWorker.execute {
                fun instances() = providerInstanceStore(this).read { legacyProviderSettings(this) }
                val updated = stale.mapNotNull { (id, service, proof) -> runCatching {
                    id to captureProviderRoutePool(id, service, ::instances, connectionProfileStore(this)::snapshot).resolve(proof)
                }.getOrNull() }
                handler.post {
                    repinningRoutes = false
                    if (this.routeRun !== routeRun) return@post
                    updated.forEach { (id, effective) ->
                        if (id in routeOwners && routeRun.owner(id)?.proof == effective.proof) {
                            routeOwners = routeOwners + (id to effective)
                            routeProfiles = routeProfiles + (id to Result.success(effective.profile))
                            routeChoices = routeChoices + (id to effective.choice)
                        }
                    }
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { repinningRoutes = false }
    }

    // R6, R12: an ABEMA media request, or a Twitch feed's connection,
    // continues while the run still plays through this route. Another edit
    // re-pins it instead of refusing; a changed or removed route moves the
    // feed. Null: a cancelled read.
    private fun routeOwnerCheck(routeRun: ViewerRouteRun, index: Int, instanceId: String,
        owner: ProviderEffectiveRoute): RunFollower =
        routeRun.ownerCheck(index, instanceId, owner.choice.toCore(), owner.candidate.configuration,
            androidRouteSettingsRead(this))

    // Debug builds only: apply shell-requested route faults (#271).
    private fun applyDebugRouteFaults() {
        if (!BuildConfig.DEBUG) return
        val (cleared, slots) = DebugRouteFaults.take()
        if (cleared) {
            routes.values.forEach { it.debugFault = false }
            viewer(ViewerDiagnostic.RouteFaultCleared)
        }
        slots.forEach { index ->
            val id = selection?.slots?.getOrNull(index)?.instanceId
            val owner = id?.let(routeOwners::get)
            val route = id?.let(routes::get)
            val slot = NativeMixedSide.entries[index].core()
            if (owner == null || route == null) viewer(ViewerDiagnostic.RouteFault(slot, null))
            else {
                DebugRouteFaults.fault(owner.routeIdentity)
                route.debugFault = true
                viewer(ViewerDiagnostic.RouteFault(slot, routeOrdinal(owner).toLong()))
            }
        }
    }

    // A viewer action ends the automatic retry bursts and the retry
    // playback intent where the shared core says so (#1315).
    private fun cancelRetryPlaybackIntent(action: FeedRetryBurstAction) {
        if (feedRetryBurstCancelled(action)) cancelRetryPlaybackIntent()
    }

    private fun cancelRetryPlaybackIntent() {
        pairOffsetEvent(PairOffsetRunEvent.BurstsCancelled)
        automaticRecovery.forEachIndexed { index, recovery ->
            if (recovery.automaticAttemptActive && feedRetries[index].requested) feedRetries[index].invalidate()
            recovery.cancel()
        }
        retryAccountCheck?.let {
            if (!it.retry.requested) { retryAccountCheck = null; accountReadiness.cancelCheck() }
        }
        retryPlaybackIntent.cancelAll()
        retryPlaybackJoins.fill(null)
        retryPlaybackStart = null
    }

    private fun explicitPlaybackHeld() = net.fstab.tachiai.core.playbackIntentHoldsRecovery(playbackIntentReason)

    private fun latestFeedTransport(index: Int, snapshot: NativePlaybackDiagnosticSnapshot?, now: Long): NativePlaybackTransportFailure? {
        val early = earlyTransportFailures.get(index)?.takeIf {
            it.run == epoch.get() && it.retry === feedRetries[index] && it.retry.current(it.attempt)
        }?.let { NativePlaybackTransportFailure(it.stage, (now - it.at).coerceAtLeast(0), it.evidence) }
        return latestNativePlaybackTransport(snapshot, early)
    }

    private fun processAutomaticRecovery() {
        automaticRecovery.forEachIndexed { index, state ->
            if (state.pending == null) return@forEachIndexed
            if (!resumed.get() || explicitPlaybackHeld() || !canRetryFeed(index)) { state.cancel(); return@forEachIndexed }
            state.takeDue(SystemClock.elapsedRealtime())?.let { request ->
                if (!requestFeedRetry(index, request)) state.cancel()
            }
        }
    }

    private fun processFeedRetries(currentBudget: NativePlaybackBudget) {
        feedRetries.forEachIndexed { index, retry ->
            if (!retry.requested) return@forEachIndexed
            if (!canRetryFeed(index)) return@forEachIndexed
            val owned = cachedRun ?: return@forEachIndexed
            if (!cachedCleanup.feedClosed(owned, index)) {
                if (SystemClock.elapsedRealtime() >= retryDeadline[index])
                    stopToPicker(PlaybackNotice.PlaybackCleanupUnconfirmed)
                return@forEachIndexed
            }
            if (!cachedCleanup.retireClosedFeed(owned, index)) return@forEachIndexed
            val selected = selection ?: return@forEachIndexed
            val setup = root?.getChildAt(0) as? LinearLayout ?: return@forEachIndexed
            val source = selected.slots[index] ?: return@forEachIndexed
            // A waiting check tries the start directly; only an account failure
            // during waiting sends the next check through readiness (#587).
            if (waiting[index].active && !waiting[index].accountRecheck) retryAccountReady[index] = true
            if (source.service == PrototypeService.ABEMA && !retryAccountReady[index]) {
                if (retryAccountCheck == null) {
                    val check = RetryAccountCheck(index, retry, epoch.get(), currentBudget)
                    val proof = routeOwners[source.instanceId]?.proof
                    if (proof == null) {
                        failures[index] = null
                        failFeed(index, PrototypeFeedFailure(PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE))
                        return@forEachIndexed
                    }
                    retryAccountCheck = check
                    viewer?.refresh()
                    accountReadiness.ensure(listOf(net.fstab.tachiai.provider.abema.account.AbemaReadinessTarget(source.instanceId, proof)),
                        renewing = { if (retryAccountCheck === check) { check.renewing = true; viewer?.refresh() } }) { result ->
                        if (retryAccountCheck !== check) return@ensure
                        retryAccountCheck = null
                        if (epoch.get() != check.run || budget !== currentBudget || !resumed.get() ||
                            feedRetries[index] !== retry || !retry.requested || !canRetryFeed(index)) return@ensure
                        if (result == AbemaAccountReadinessResult.READY) retryAccountReady[index] = true
                        else {
                            val category = net.fstab.tachiai.core.abemaReadinessFailureCategory(
                                net.fstab.tachiai.core.AbemaAccountReadiness.valueOf(result.name)) ?: FailureCategory.ABEMA_READINESS_FAILURE
                            feedDiagnostics(index).reportCategory(FailureStage.CACHED_ABEMA_ACCOUNT_PREPARE, category)
                            failures[index] = null
                            val failure = PrototypeFeedFailure(PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE)
                            accountCheckMessages[index] = abemaAccountReadinessMessage(result)?.let { failure to it }
                            failFeed(index, failure,
                                transientAccountReadiness = result == AbemaAccountReadinessResult.TEMPORARY_FAILURE)
                        }
                        viewer?.refresh()
                    }
                }
                return@forEachIndexed
            }
            failures[index] = null
            prepared[index] = false; initialCatchUp[index] = false; catchUpDeadline[index] = 0
            replayResumeLoads[index] = null
            createFeeds(selected, currentBudget, epoch.get(), setup, setOf(source.service), setOf(index))
        }
    }

    // Leaving the feeds viewer stops playback, so the user confirms it first
    // (#617). Keep watching is focused, and Back on the dialog dismisses it.
    // App-initiated stops (failures, cleanup, deadlines) call stopToPicker
    // directly. While Watch still checks provider connections, before any
    // viewer exists, Back asks the same (#772). The preparation page opened
    // from Status leaves without asking.
    private fun confirmStopToPicker() {
        if (budget != null && viewer?.visibility != View.VISIBLE) { stopToPicker(PlaybackNotice.Stopped); return }
        if (exitConfirmation != null || isFinishing || isDestroyed) return
        exitConfirmation = AlertDialog.Builder(this)
            .setTitle(PickerLine.StopPlayback.render())
            .setMessage(PickerLine.StopPlaybackDetail.render())
            .setNegativeButton(PickerLine.KeepWatching.render(), null)
            .setPositiveButton(PickerLine.Stop.render()) { _, _ -> stopToPicker(PlaybackNotice.Stopped) }
            .create().also { dialog ->
                dialog.setOnShowListener { dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.requestFocus() }
                dialog.setOnDismissListener { if (exitConfirmation === dialog) exitConfirmation = null }
                dialog.show()
            }
    }

    // Main-thread steps are timed as closed counters (#769).
    private fun stopToPicker(notice: PlaybackNotice) { ViewerMainSteps.time<Unit>("stop") {
        exitConfirmation?.let { exitConfirmation = null; it.dismiss() }
        cancelStartingPlayback()
        setPlaybackIntent(false, PlaybackHealthIntent.STOP)
        dispose()
        // A user's own Stop that cleaned up leaves no line (#1496).
        val result = playbackStoppedText(notice, cleanupFailed)?.render()
        if (resumed.get() && !isFinishing) {
            ViewerMainSteps.time("stopPicker") { showPicker(result) }
            // The worker serializes accepted quality writes before this read.
            // A disposed session cannot publish its callback into a new viewer.
            ViewerMainSteps.time("stopRefreshSetup") { refreshSetup() }
        } else { resumeMessage = result.orEmpty(); resumeKeepsExitConfirmation = false }
    } }

    // Stopping while Watch still checks provider connections abandons that
    // check, as leaving the app does; dispose retires its startup scopes.
    private fun cancelStartingPlayback() {
        if (!startingPlayback) return
        accountCheckRevision++; checkingAccount = false
        pendingAccountSelection = null; pendingAccountPlan = null
        accountReadiness.cancelCheck()
    }

    private fun dispose(retainStartups: Boolean = false) { ViewerMainSteps.time<Unit>("dispose") {
        // A route switch's worker registers no startup scope after this (#271).
        stopRouteRun()
        // Leaving, the background and a new viewer all save the last positions first.
        ViewerMainSteps.time("disposeSavePositions") { saveReplayPositions(force = true) }
        replayPositionKeys = listOf(null, null); replayPositionsLoading = false; replayResumeNoticePending = false
        cancelRetryPlaybackIntent()
        // Leaving the viewer (including the background) stops monitoring.
        waiting.forEach { it.cancel() }
        window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (pairMediaSession != null) mediaController = null
        ViewerMainSteps.time("disposeMediaSession") { pairMediaSession?.close() }; pairMediaSession = null
        if (!retainStartups) ViewerMainSteps.time("disposeStartupScopes") { retireStartupScopes() }
        disposing = true
        feedRetries.forEach { it.invalidate() }
        cancelRoutePreparation()
        epoch.incrementAndGet(); invalidatePlay(); handler.removeCallbacks(ticker)
        budget?.stop()
        // Detaching a surface blocks main until the playback thread applies it
        // (#769), so detach before closing feeds stops their players: behind a
        // stop, the detach would wait for the whole renderer reset.
        ViewerMainSteps.time("disposeSurfaces") { surfaces.forEach { it.player = null } }
        // Closes each feed: its session, the player's stop and helper teardown.
        ViewerMainSteps.time("disposeFeeds") { cachedRun?.let(cachedCleanup::end) }
        if (!diagnostics.cleanupAll(FailureStage.VIEWER_END) { ViewerMainSteps.time("disposeViewer") { viewer?.endSession() } }) cleanupFailed = true
        viewer = null
        qualitySession?.clearOverrides(); qualitySession = null; savingQuality = false; qualityMessage = null
        pairOffsetSession = null; pairOffsetIdentity = null; pairOffsetOwner = null
        pairOffsetRetryEstimate = PairOffsetRetryEstimate()
        pairOffsetDeviation = PairOffsetDeviationGuard()
        pairOffsetDrift.clear()
        timingEvidenceRequest = null
        pairOffsetRun = PairOffsetRun(false); pairOffsetSaveId = null
        if (useCachedAbema) {
            if (!diagnostics.cleanupAll(FailureStage.PLAYBACK_CLOSE) { ViewerMainSteps.time("disposePlayback") { playback?.close() } }) cleanupFailed = true
        } else playback?.close()
        playback = null
        surfaces = emptyList()
        if (cachedRun == null) sessions.forEachIndexed { index, session ->
            if (!feedDiagnostics(index).cleanupAll(FailureStage.FEED_CLOSE) { session?.close() } || session?.cleanupFailed == true) {
                feedDiagnostics(index).report(FailureStage.FEED_CLEANUP_UNCONFIRMED)
                cleanupFailed = true
            }
        }
        sessions = listOf(null, null)
        ViewerMainSteps.time("disposeRoutes") { releaseRoutes() }
        if (!diagnostics.cleanupAll(FailureStage.AUDIO_FOCUS_CLOSE) { focus?.close() }) cleanupFailed = true
        focus = null
        // Debug builds only (#784): a shell-armed fault reports this viewer's cleanup as unconfirmed.
        if (budget != null && DebugViewerCleanupFaults.take()) cleanupFailed = true
        budget = null
        disposing = false
        updateRecoveryState()
        if (cleanupFailed) viewer(ViewerDiagnostic.CleanupFailed)
    } }

    private fun releaseRoutes() {
        // Without routes no waiting check can run (#587), and no feed can
        // move: the run releases its holds with them (R6, D8).
        waiting.forEach { it.cancel() }
        stopRouteRun()
        cachedRun?.let { owned ->
            cachedCleanup.end(owned)
            if (cachedCleanup.failed) cleanupFailed = true
            cachedRun = null
            routePreparation = null
            routes = emptyMap(); routeProfiles = emptyMap(); routeChoices = emptyMap(); routeOwners = emptyMap()
            updateRecoveryState(); recoveryState.notifyChanged()
            return
        }
        // Cached resources are owned by the process coordinator even when the
        // Activity has already relinquished its local handle.
        if (useCachedAbema) return
        cancelRoutePreparation()
        val oldRoutes = routes.values.distinct()
        routes = emptyMap()
        routeProfiles = emptyMap()
        routeChoices = emptyMap()
        routeOwners = emptyMap()
        if (oldRoutes.isEmpty()) return
        routeCleanupPending = true
        recoveryState.notifyChanged()
        var completed = false
        fun closeRoutes(confirmed: Boolean) {
            if (completed) return
            completed = true
            closeRoutesAsync(oldRoutes) { accepted ->
                if (!accepted || !confirmed) { cleanupFailed = true; routeCleanupFailed = true }
                routeCleanupPending = routeCleanupFailed
                updateRecoveryState(); recoveryState.notifyChanged()
            }
            // A lost/failed Chromium clear keeps the coordinator busy: no next run can load directly.
            if (!confirmed) { cleanupFailed = true; routeCleanupFailed = true }
            updateRecoveryState(); recoveryState.notifyChanged()
        }
        closeRoutes(true) // Noncached route lifecycle only; cached ownership returned above.
    }

    private fun closeRoutesAsync(owned: List<RouteSession>, onComplete: (Boolean) -> Unit) {
        val reporter = diagnostics
        routeCloser.execute {
            val accepted = owned.map { reporter.cleanupAll(FailureStage.ROUTE_CLOSE) { it.close() } }.all { it }
            handler.post { onComplete(accepted) }
        }
    }

    private fun cancelRoutePreparation() {
        if (cachedRun != null) return // The process owner signals and retains it.
        if (routePreparation?.cancel() == false) {
            diagnostics.report(FailureStage.ROUTE_CANCEL_UNCONFIRMED)
            cleanupFailed = true; routeCleanupFailed = true; routeCleanupPending = true
        }
        routePreparation = null
        updateRecoveryState(); recoveryState.notifyChanged()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val changes = appliedConfiguration?.diff(newConfig) ?: 0
        appliedConfiguration = Configuration(newConfig)
        // These changes are handled only to keep an active run playing. Without
        // one, recreate as before so View colours and sizes are resolved again.
        if (budget == null && changes and (ActivityInfo.CONFIG_UI_MODE or ActivityInfo.CONFIG_DENSITY or ActivityInfo.CONFIG_FONT_SCALE) != 0) { recreate(); return }
        styleSystemBars(systemBarsVideo)
        viewer?.requestLayout()
    }
    // Checks the saved ABEMA account before a collection's first episode page,
    // as Watch and Manage streams do before discovery. An expired grant starts
    // or joins renewal here instead of failing inside the catalog (#581).
    private fun episodeAccountReady(source: ConfiguredSource, progress: (String) -> Unit, done: (String?) -> Unit) {
        if (source.entry.resource.providerId != ProviderId("abema")) { done(null); return }
        episodeAccountPending?.let { episodeAccountPending = null; it(collectionEpisodesFailureMessage(CatalogFailure.ACCESS_REQUIRED)) }
        val revision = ++episodeAccountRevision
        episodeAccountPending = done
        fun answer(message: String?) {
            if (revision != episodeAccountRevision || episodeAccountPending !== done) return
            episodeAccountPending = null; done(message)
        }
        net.fstab.tachiai.provider.abema.account.AbemaAccountWorkers.worker.execute {
            val target = runCatching {
                fun instances() = providerInstanceStore(applicationContext).read { legacyProviderSettings(applicationContext) }
                val owner = net.fstab.tachiai.provider.abema.captureAbemaCatalogRouteOwner(source.instanceId, ::instances,
                    { ids -> connectionProfileStore(applicationContext).snapshot(ids) })
                net.fstab.tachiai.provider.abema.account.AbemaReadinessTarget(source.instanceId, owner.proof())
            }.getOrNull()
            handler.post {
                if (revision != episodeAccountRevision) return@post
                // An unreadable owner is left to the catalog, which reports it as before.
                if (target == null || !resumed.get() || isFinishing || isDestroyed) { answer(null); return@post }
                episodeAccountReadiness.ensure(listOf(target), renewing = {
                    if (revision == episodeAccountRevision && episodeAccountPending === done) progress(ABEMA_ACCOUNT_RENEWING_MESSAGE)
                }) { result -> answer(abemaAccountReadinessMessage(result)) }
            }
        }
    }

    override fun onResume() {
        super.onResume(); resumed.set(true)
        // The JSA names list is checked about once a day while the app runs (#1752).
        JsaNamesUpdates.resume(this)
        accountReadiness.onResume()
        episodeAccountReadiness.onResume()
        recoveryState.addObserver(recoveryObserver)
        handler.post { updateRecoveryState() }
        resumeMessage?.let { resumeMessage = null; showPicker(it.ifEmpty { null }, resumeKeepsExitConfirmation) }
        resumeKeepsExitConfirmation = false
        syncPickerLive(budget == null)
        if (budget == null) refreshSetup()
    }

    private fun refreshSetup() {
        if (budget != null || !resumed.get() || isDestroyed || isFinishing) return
        val current = ++setupRevision
        val restoreSelection = pickerSelectionRestore.pending
        val selectionRevisionAtLoad = pickerSelectionRevision
        setupReady = false; setupMessage = null; obsoleteSetup = false
        worker.execute {
            val remembered = if (restoreSelection) runCatching {
                selectionPersistence.submit<ConfiguredFeedAssignments?> { viewerSelectionStore(applicationContext).read() }.get()
            } else null
            val result = runCatching {
                // Still validates the legacy stream-settings record for its reset flow.
                sourceSetupStore(this).read()
                val instances = providerInstanceStore(this).read { legacyProviderSettings(this) }
                val sources = instances.flatMap { instance ->
                    (if (instance.service == PrototypeService.ABEMA) comparisonAbemaSources(instance) else null)
                        ?: configuredSourceStore(this, instance).read()
                }
                PickerSetup(instances, sources)
            }
            handler.post {
                if (isDestroyed || isFinishing || !resumed.get() || setupRevision != current || budget != null) return@post
                if (restoreSelection && pickerSelectionRestore.pending) {
                    pickerSelectionRestore.loaded(remembered?.getOrNull(), remembered?.isSuccess == true)?.let { assignments ->
                        pickerAssignments = assignments
                        pickerRestoreGeneration++
                    }
                    if (remembered?.isFailure == true && pickerSelectionRevision == selectionRevisionAtLoad)
                        pickerSelectionMessage = noticeLine(PlaybackNotice.ChoicesUnreadable)
                    if (persistRestoredSelection && remembered?.isSuccess == true &&
                        pickerSelectionRevision == selectionRevisionAtLoad && remembered.getOrNull() != pickerAssignments)
                        rememberPickerAssignments(pickerAssignments)
                    persistRestoredSelection = false
                }
                setupLoaded = true
                result.fold(onSuccess = {
                    providerInstances = it.instances
                    configuredSources = it.sources; qualityDefaults = it.sources.associate { source -> source.choice to source.quality }
                    setupReady = true
                    pickerLive.setup(configuredSources)
                    // An unresolved restored choice becomes an empty slot so Watch never stays
                    // blocked. The debug comparison lists other ABEMA items, so it never persists this.
                    val resolved = pickerAssignments.resolvedIn(it.sources)
                    if (resolved != pickerAssignments) {
                        if (useCachedAbema && remembered?.isFailure != true) rememberPickerAssignments(resolved)
                        else pickerAssignments = resolved
                        pickerRestoreGeneration++
                    }
                    pendingAccountSelection?.let { assignments ->
                        val captured = pendingAccountPlan
                        pendingAccountSelection = null
                        pendingAccountPlan = null
                        if (captured != null) watchScoped(assignments, captured)
                        else showPicker(noticeLine(PlaybackNotice.ConnectionCheckEnded))
                    }
                }, onFailure = {
                    if (it !is ObsoleteSourceSetupException) diagnostics.report(FailureStage.PROVIDER_SETUP_READ, it)
                    if (it is ObsoleteSourceSetupException) {
                        obsoleteSetup = true
                        setupMessage = noticeLine(PlaybackNotice.SetupObsolete)
                    } else {
                        setupMessage = noticeLine(PlaybackNotice.SetupUnreadable)
                    }
                })
            }
        }
    }

    private fun resetStreamSettings() {
        if (!obsoleteSetup || budget != null || !resumed.get() || isDestroyed || isFinishing) return
        val current = ++setupRevision
        obsoleteSetup = false; setupReady = false
        setupMessage = noticeLine(PlaybackNotice.SetupResetting)
        worker.execute {
            val result = runCatching { sourceSetupStore(this).resetObsolete() }
            handler.post {
                if (isDestroyed || isFinishing || !resumed.get() || setupRevision != current || budget != null) return@post
                result.fold(onSuccess = { refreshSetup() }, onFailure = {
                    diagnostics.report(FailureStage.STREAM_SETTINGS_RESET, it)
                    setupMessage = noticeLine(PlaybackNotice.SetupResetFailed)
                })
            }
        }
    }
    override fun onPause() {
        // The shared core decides what Watch does in the background (#1249),
        // and the picker's line on resume (#1262). Abandoning a start is the
        // account check's and startup scopes' ending below.
        val background = watchBackground(watchPhase(budget != null, checkingAccount, pendingAccountSelection != null))
        setPlaybackIntent(false, PlaybackHealthIntent.BACKGROUND)
        JsaNamesUpdates.pause()
        accountReadiness.onPause()
        accountCheckRevision++; checkingAccount = false
        // A paused readiness check never answers; end the episode page's wait
        // the same way an interrupted catalog load ends.
        episodeAccountReadiness.onPause(); episodeAccountRevision++
        episodeAccountPending?.let { episodeAccountPending = null; it(collectionEpisodesFailureMessage(CatalogFailure.ACCESS_REQUIRED)) }
        recoveryState.removeObserver(recoveryObserver)
        dismissRecoveryDialog()
        setupRevision++
        resumed.set(false); syncPickerLive(false)
        retireStartupScopes()
        if (background.action == WatchBackgroundAction.STOP_VIEWER) dispose()
        resumeLine(background.line, ::noticeLine)?.let {
            resumeMessage = it; resumeKeepsExitConfirmation = background.action == WatchBackgroundAction.ABANDON_START
        }
        super.onPause()
    }
    override fun onDestroy() {
        accountReadiness.close()
        episodeAccountReadiness.close(); episodeAccountPending = null
        pendingAccountSelection = null
        pendingAccountPlan = null
        recoveryState.removeObserver(recoveryObserver)
        dismissRecoveryDialog()
        resumed.set(false); dispose()
        // Let queued route preparation reach its cancellation/result cleanup;
        // dropping the task would strand process-wide routesPending forever.
        pickerEpisodes.close(); episodeWorker.shutdown(); airingWorker.shutdown(); routeSwitchWorker.shutdown()
        liveWorker.shutdown()
        routeSettingsWorker.shutdown()
        worker.shutdown()
        super.onDestroy()
    }

    private fun sourceLabel(index: Int): String {
        val feed = selection?.slots?.getOrNull(index) ?: return viewerFeedLabel(NativeMixedSide.entries[index].name, null)
        val instance = checkNotNull(feed.resolve(activeInstances))
        val episodeTitle = feed.episodeTitle
        // Display only (#643): the label shows a translation once ready; the
        // selection, matching and saved state keep the original title.
        val title = if (episodeTitle != null) {
            if (tachiaiCatalogTitle(feed.resource, episodeTitle)) episodeTitle else viewerProviderText(index, episodeTitle)
        }
            else checkNotNull(activeConfiguredSources[index]).let { configured -> configuredSourceDisplayTitle(configured).let { original ->
                if (configuredSourceTextSource(configured) == null) original else viewerProviderText(index, original)
            } }
        return net.fstab.tachiai.presentation.providerDisplayNames(instance).let { names ->
            viewerFeedLabel(if (index == 0) "A" else "B", viewerSourceLabel(names.primary, names.provider, title))
        }
    }

    private fun viewerProviderText(index: Int, text: String): String {
        val feed = selection?.slots?.getOrNull(index) ?: return text
        // The stream's names choose the glossary (#1771), as for text in the video.
        return ProviderTextTranslation.displayNow(this, text,
            ProviderTextSource(feed.service, feed.instanceId, frameTextStreamNames(index))) {
            val shown = viewer ?: return@displayNow
            // The selection may have changed since the request; keep the old labels then.
            if (!isDestroyed) runCatching { sourceLabel(0) to sourceLabel(1) }
                .onSuccess { (a, b) -> if (viewer === shown) shown.updateLabels(a, b) }
        }
    }

    private fun selectedSlotIndices(): List<Int> = selection?.slots?.indices?.filter { selection?.slots?.get(it) != null }.orEmpty()

    private fun retireStartupScopes() {
        val previous = synchronized(startupLock) { startupScopes.also { startupScopes = emptyMap() } }
        previous.forEach { (id, startup) -> ProviderStartupScopeCleanup.retire(id, startup) }
        startupTwitchValidation = emptyMap()
    }

    private data class PickerSetup(val instances: List<ProviderInstance>, val sources: List<ConfiguredSource>)
}
