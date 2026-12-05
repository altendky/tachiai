package net.fstab.tachiai.platform.diagnostics

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.util.Collections
import java.util.IdentityHashMap
import java.util.UUID
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.platform.media.NativeMediaRequestException
import net.fstab.tachiai.platform.media.NativeMediaRequestFailure
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativePlayerReleaseTimeoutException
import net.fstab.tachiai.platform.network.ProviderStartupFailure
import net.fstab.tachiai.platform.network.ProviderStartupRejection
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportException
import net.fstab.tachiai.platform.network.ProviderTransportExceptionKind
import net.fstab.tachiai.platform.network.ProviderTransportFailure
import net.fstab.tachiai.provider.abema.AbemaChannelException
import net.fstab.tachiai.provider.abema.AbemaChannelFailure
import net.fstab.tachiai.provider.twitch.DeviceNetworkFailure
import net.fstab.tachiai.provider.twitch.TwitchPlaybackForbiddenException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogAuthException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogAuthFailure
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogNetworkException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogStoreException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogStoreFailure
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixException
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixFailure
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixNetworkException
import net.fstab.tachiai.provider.abema.account.AbemaAccountException
import net.fstab.tachiai.provider.abema.account.AbemaAccountFailure

internal enum class FailureStage {
    VIEWER_OPEN, VIEWER_BLOCKED, VIEWER_END_SESSION, VIEWER_DISPOSE, FEED_CLOSE,
    PLAYBACK_CLOSE, AUDIO_FOCUS_CLOSE, AUDIO_FOCUS_ACQUIRE, AUDIO_FOCUS_RELEASE,
    SETUP_READ, SETUP_WRITE, QUALITY_READ, QUALITY_WRITE,
    ROUTE_PREPARATION, ROUTE_CANCEL, ROUTE_CREATE, ROUTE_CREATE_ROLLBACK,
    ROUTE_DISCONNECT, ROUTE_CANCEL_REQUESTS, ROUTE_CONNECTION_POOL, ROUTE_EXECUTOR, ROUTE_BACKEND_CLOSE,
    WEB_ROUTE_INSTALL, WEB_ROUTE_CLEAR, WEB_ROUTE_CLEAR_TIMEOUT,
    PROVIDER_PREPARE, PROVIDER_PLAYER_CREATE, PROVIDER_REQUESTS_CLOSE,
    PROVIDER_PLAYER_CLOSE, PROVIDER_EXECUTOR_CLOSE, PROVIDER_CLOSE,
    PLAYER_CREATE, PLAYER_ERROR, PLAYER_REQUESTS_CLOSE, PLAYER_RELEASE,
    MEDIA_REQUEST, MEDIA_REQUEST_CLOSE, DRM_CLOSE, HELPER_CLOSE,
    ROUTE_BLOCKED, FEED_CONSTRUCT, FEED_PREPARE, FEED_POLL, FEED_AUTHORIZATION, FEED_FAILURE,
    PROVIDER_SETUP_READ, STREAM_SETTINGS_RESET, QUALITY_SETTINGS_SAVE, ORIGINAL_PLAYER_PAUSE,
    VIEWER_END, FEED_CLEANUP_UNCONFIRMED, ROUTE_CLEAR_TIMEOUT, ROUTE_INSTALL_TIMEOUT,
    ROUTE_CLOSE, ROUTE_CANCEL_UNCONFIRMED, DISPOSING_FEED_FAILED,
    CACHED_ABEMA_BUNDLE_PREPARE, CACHED_ABEMA_SOURCE_PREPARE, CACHED_ABEMA_ACCOUNT_PREPARE, ABEMA_SOURCE_PREPARE,
    ABEMA_PLAYER_CREATE, TWITCH_PREPARE, TWITCH_PLAYER_CREATE, BUNDLE_TRANSPORT_CLOSE,
    SOURCE_REQUESTS_CLOSE, HELPER_STOP, NATIVE_HOST_CLOSE, SCRIPT_REGISTRATION_REMOVE,
    WEBVIEW_STOP, WEBVIEW_PAUSE, WEBVIEW_DETACH, WEBVIEW_DESTROY, RESOURCES_CLEAR,
    WORKER_SHUTDOWN, TWITCH_PREPARATION_CLOSE, MEDIA_REQUEST_OPEN, MEDIA_REQUEST_READ, MEDIA_DISCONNECT, QUALITY_RELEASE,
    BEFORE_PLAYER_RELEASE, BUNDLE_DISCONNECT, DRM_ERROR, OPENVPN_PREPARE, OPENCONNECT_PREPARE,
    RECOVERY_RESTART, CONFIGURED_SOURCES_READ, CONFIGURED_SOURCES_WRITE, CATALOG_LOAD, CATALOG_CLOSE,
    CATALOG_AUTH_REQUEST, CATALOG_AUTH_STORAGE, CATALOG_AUTH_OWNER, CATALOG_AUTH_CLEANUP,
    MEDIA_REQUEST_SETUP, MEDIA_CONNECTION_OPEN, MEDIA_RESPONSE_OPEN, MEDIA_RESPONSE_POLICY, MEDIA_INPUT_OPEN,
    STARTUP_STATUS_IGNORED, CACHED_ABEMA_RESOURCE_REFUSED,
    CACHED_ABEMA_CONNECTION_REFUSED, CACHED_ABEMA_RENDERER_GONE, CACHED_ABEMA_CLEANUP,
}

internal enum class FailureSlot { NONE, A, B }
internal enum class FailureThread { MAIN, WORKER }
// SECONDARY is chronological association with a run, not inferred causality.
internal enum class FailureRelation { FIRST, SECONDARY, BLOCKED }
internal enum class FailureCategory {
    ABEMA_RENDERER_CRASHED, ABEMA_RENDERER_KILLED,
    ABEMA_BOOTSTRAP_POLICY, ABEMA_BOOTSTRAP_CLOSED, ABEMA_BOOTSTRAP_SUPERSEDED,
    ABEMA_BOOTSTRAP_OWNER_INACTIVE, ABEMA_BOOTSTRAP_BUDGET_INACTIVE, ABEMA_BOOTSTRAP_DEADLINE,
    ABEMA_BOOTSTRAP_SELECTION, ABEMA_BOOTSTRAP_ROUTE, ABEMA_BOOTSTRAP_ACCOUNT,
    ABEMA_BOOTSTRAP_AVAILABILITY, ABEMA_BOOTSTRAP_PREMIUM, ABEMA_BOOTSTRAP_CHASE,
    NONE, NETWORK_ON_MAIN_THREAD, IO, ILLEGAL_STATE, ILLEGAL_ARGUMENT, SECURITY, CANCELLED, OTHER,
    ABEMA_CHANNEL_INVALID_RESPONSE, ABEMA_CHANNEL_RESPONSE_LIMIT, ABEMA_CHANNEL_POLICY_REFUSED, ABEMA_CHANNEL_COOKIE_HANDLER_REFUSED, ABEMA_CHANNEL_CANCELLED, ABEMA_CHANNEL_TIME_LIMIT_REACHED, ABEMA_CHANNEL_NETWORK_FAILED, ABEMA_CHANNEL_CLEANUP_FAILED,
    TWITCH_CATALOG_AUTH_INVALID_RESPONSE, TWITCH_CATALOG_AUTH_REJECTED, TWITCH_CATALOG_AUTH_CLIENT_MISMATCH, TWITCH_CATALOG_AUTH_USER_MISMATCH, TWITCH_CATALOG_AUTH_SCOPE_MISMATCH, TWITCH_CATALOG_AUTH_EXPIRED, TWITCH_CATALOG_AUTH_NETWORK,
    TWITCH_HELIX_INVALID_INPUT, TWITCH_HELIX_INVALID_RESPONSE,
    TWITCH_CATALOG_NETWORK_DNS, TWITCH_CATALOG_NETWORK_TIMEOUT, TWITCH_CATALOG_NETWORK_TLS, TWITCH_CATALOG_NETWORK_CONNECTION, TWITCH_CATALOG_NETWORK_INTERRUPTED, TWITCH_CATALOG_NETWORK_BUDGET, TWITCH_CATALOG_NETWORK_BACKGROUND, TWITCH_CATALOG_NETWORK_IO,
    TWITCH_CATALOG_STORE_STORAGE, TWITCH_CATALOG_STORE_INVALID_RECORD, TWITCH_CATALOG_STORE_CLIENT_MISMATCH,
    ABEMA_CACHED_TIMER_EXPIRED, ABEMA_CACHED_OWNED_CANCELLED, ABEMA_CACHED_FETCH_REJECTED_BEFORE_HTTP,
    ABEMA_CACHED_HTTP_REFUSED, ABEMA_CACHED_RESPONSE_VALIDATION_REFUSED, ABEMA_CACHED_UNKNOWN,
    ABEMA_ACCOUNT_REFUSED, ABEMA_ACCOUNT_NOT_VERIFIED, ABEMA_ACCOUNT_TEMPORARY,
    ABEMA_ACCOUNT_TIME_LIMIT_REACHED, ABEMA_ACCOUNT_EXPIRED, ABEMA_ACCOUNT_CANCELLED,
    ABEMA_ACCOUNT_CLEANUP_FAILED, ABEMA_ACCOUNT_STORAGE_FAILED,
    ABEMA_READINESS_FAILURE, ABEMA_READINESS_TEMPORARY_FAILURE, ABEMA_READINESS_CLEANUP_UNCONFIRMED,
    ABEMA_READINESS_INTERACTION_REQUIRED, ABEMA_READINESS_STORAGE_FAILURE,
    TRANSPORT_DNS, TRANSPORT_CONNECT, TRANSPORT_TIMEOUT, TRANSPORT_TLS, TRANSPORT_CANCELLED, TRANSPORT_UNKNOWN,
    TRANSPORT_ROUTE_REFUSED,
    MEDIA_REQUEST_DEADLINE, MEDIA_REQUEST_ADMISSION_REFUSED, MEDIA_PLAYBACK_INACTIVE,
    MEDIA_HTTP_REJECTED, MEDIA_RANGE_NOT_HONORED, MEDIA_RESPONSE_LIMIT,
    PLAYER_RELEASE_TIMEOUT,
    // #783: closed cleanup parts and first viewer cleanup causes.
    CACHED_CLEANUP_TRANSPORT_RECEIPT, CACHED_CLEANUP_BUNDLE_DISCONNECT, CACHED_CLEANUP_BUNDLE_CLOSE, CACHED_CLEANUP_SLOT_PROFILE_READ, CACHED_CLEANUP_SLOT_PROFILE_FINAL, CACHED_CLEANUP_SLOT_PROFILE_CANCEL_REJECTED, CACHED_CLEANUP_SOURCE_DISCONNECT, CACHED_CLEANUP_SOURCE_CLOSE, CACHED_CLEANUP_NATIVE_RECEIPT, CACHED_CLEANUP_NATIVE_DISPATCH, CACHED_CLEANUP_TRANSPORT_CANCEL, CACHED_CLEANUP_TRANSPORT_CANCEL_REJECTED, CACHED_CLEANUP_TRANSPORT_CLOSE, CACHED_CLEANUP_TRANSPORT_CLOSE_REJECTED, CACHED_CLEANUP_HELPER_DISPATCH, CACHED_CLEANUP_HELPER_DESTROY, CACHED_CLEANUP_ACCOUNT_CLIENT, CACHED_CLEANUP_ACCOUNT_CLEANUP_REJECTED, CACHED_CLEANUP_FINISH_STAGE,
    VIEWER_CLEANUP_CANCEL_PREPARATION, VIEWER_CLEANUP_PREPARATION_UNCONFIRMED, VIEWER_CLEANUP_FEED_CLOSE, VIEWER_CLEANUP_FEED_KNOWN_FAILED, VIEWER_CLEANUP_FEED_UNCONFIRMED, VIEWER_CLEANUP_HELPER_DESTROY, VIEWER_CLEANUP_HELPER_UNCONFIRMED, VIEWER_CLEANUP_ROUTE_RETIRE, VIEWER_CLEANUP_ROUTE_CLOSE, VIEWER_CLEANUP_PROXY_CLEAR, VIEWER_CLEANUP_TIMEOUT,
    // Why a provider startup selected no route, one per ProviderStartupFailure.
    STARTUP_TRANSPORT, STARTUP_CONFIGURATION_UNAVAILABLE, STARTUP_CHOICE_REQUIRED, STARTUP_AUTHENTICATION,
    STARTUP_ENTITLEMENT, STARTUP_DRM, STARTUP_TLS, STARTUP_REGION, STARTUP_HTTP, STARTUP_RATE_LIMITED,
    STARTUP_MALFORMED, STARTUP_UNKNOWN, STARTUP_CANCELLED, STARTUP_DEADLINE, STARTUP_REVOKED,
    STARTUP_CLEANUP_UNCONFIRMED,
    // Twitch refused live playback for this account (the web's "permission" stage).
    TWITCH_PLAYBACK_FORBIDDEN,
}

// An allowlist translates stack metadata into our own fixed vocabulary. There
// is no raw class, method, filename, thread name, message or cause text field.
internal enum class FailureOwner(val className: String) {
    PROTOTYPE_ACTIVITY("net.fstab.tachiai.feature.presentation.PrototypeActivity"),
    CACHED_PROTOTYPE_ACTIVITY("net.fstab.tachiai.feature.presentation.CachedPrototypeActivity"),
    NATIVE_PAIR_VIEWER("net.fstab.tachiai.feature.presentation.NativePairViewer"),
    CACHED_ABEMA("net.fstab.tachiai.provider.abema.CachedPrototypeAbemaSession"),
    ABEMA("net.fstab.tachiai.provider.abema.PrototypeAbemaSession"),
    TWITCH("net.fstab.tachiai.provider.twitch.PrototypeTwitchSession"),
    ROUTE_SESSION("net.fstab.tachiai.platform.network.RouteSession"),
    ROUTE_PREPARATION("net.fstab.tachiai.platform.network.RoutePreparation"),
    WEB_ROUTE("net.fstab.tachiai.platform.network.AbemaWebViewRoute"),
    OPENVPN_ROUTE("net.fstab.tachiai.platform.network.OpenVpnRouteProtocol"),
    OPENCONNECT_ROUTE("net.fstab.tachiai.platform.network.OpenConnectRouteProtocol"),
    ROUTED_HTTPS("net.fstab.tachiai.platform.network.RoutedHttpsConnection"),
    NATIVE_PLAYER("net.fstab.tachiai.platform.media.BoundedNativePlayer"),
    MEDIA_REQUESTS("net.fstab.tachiai.platform.media.BoundedMediaRequests"),
    MEDIA_SOURCE("net.fstab.tachiai.platform.media.BoundedMediaDataSource"),
    NATIVE_MIXED_PAIR("net.fstab.tachiai.platform.media.NativeMixedPair"),
    NATIVE_REPLAY_PAIR("net.fstab.tachiai.platform.media.NativeReplayPair"),
    PLAYBACK("net.fstab.tachiai.platform.media.PrototypePlaybackController"),
    AUDIO_GROUP("net.fstab.tachiai.platform.media.NativePlaybackAudioGroup"),
    TWITCH_PREPARATION("net.fstab.tachiai.provider.twitch.NativePairTwitchPreparation"),
    ABEMA_PREPARATION("net.fstab.tachiai.provider.abema.NativePairAbemaPreparation"),
    NATIVE_DASH_PLAYER("net.fstab.tachiai.platform.media.BoundedNativeDashPlayer"),
    BUNDLE_HTTP("net.fstab.tachiai.provider.abema.AbemaPublicBundleHttp"),
}

internal enum class FailureMethod(val methodName: String) {
    CLOSE("close"), DISPOSE("dispose"), PREPARE("prepare"), CREATE("create"), CANCEL("cancel"),
    DISCONNECT("disconnect"), OPEN("open"), READ("read"), START("start"), STOP("stop"),
    RUN("run"), INVOKE("invoke"), RESOLVE("resolve"), END_SESSION("endSession"),
    RELEASE_ROUTES("releaseRoutes"), CLOSE_ROUTES("closeRoutesAsync"),
    CANCEL_ROUTE_PREPARATION("cancelRoutePreparation"), FAIL_FEED("failFeed"),
    INSTALL("install"), CLEAR("clear"), RECORD_CLEANUP_FAILURE("recordCleanupFailure"),
    ON_CANCEL("onCancel"), RELEASE("release"), ACQUIRE("acquire"),
    ON_PLAYER_ERROR("onPlayerError"), ON_STOP("onStop"), ON_DESTROY("onDestroy"),
    CONNECTION_RESPONSE("getResponseCode"),
    FINISH("finish"), CREATE_NATIVE("createNative"), PREPARE_NATIVE("prepareNative"), WATCH("watch"),
}

internal data class FailureFrame(val owner: FailureOwner, val method: FailureMethod, val line: Int) {
    init { require(line in 0..100_000) }
}

internal data class SafeFailure(
    val category: FailureCategory,
    val causes: List<FailureCategory> = emptyList(),
    val frames: List<FailureFrame> = emptyList(),
) {
    init { require(causes.size <= 4 && frames.size <= 8) }
    companion object {
        private fun transportCategory(value: ProviderTransportEvidence): FailureCategory =
            if (value.localCancellationRequested) FailureCategory.TRANSPORT_CANCELLED
            else if (value.exceptionKind == ProviderTransportExceptionKind.ROUTE_REFUSED) FailureCategory.TRANSPORT_ROUTE_REFUSED
            else when (value.failure) {
                ProviderTransportFailure.DNS -> FailureCategory.TRANSPORT_DNS
                ProviderTransportFailure.CONNECT -> FailureCategory.TRANSPORT_CONNECT
                ProviderTransportFailure.TIMEOUT -> FailureCategory.TRANSPORT_TIMEOUT
                ProviderTransportFailure.TLS -> FailureCategory.TRANSPORT_TLS
                ProviderTransportFailure.CANCELLED -> FailureCategory.TRANSPORT_CANCELLED
                ProviderTransportFailure.UNKNOWN -> FailureCategory.TRANSPORT_UNKNOWN
            }

        private fun mediaCategory(value: NativeMediaRequestFailure): FailureCategory = when (value) {
            NativeMediaRequestFailure.DNS -> FailureCategory.TRANSPORT_DNS
            NativeMediaRequestFailure.CONNECT -> FailureCategory.TRANSPORT_CONNECT
            NativeMediaRequestFailure.TIMEOUT -> FailureCategory.TRANSPORT_TIMEOUT
            NativeMediaRequestFailure.TLS -> FailureCategory.TRANSPORT_TLS
            NativeMediaRequestFailure.TRANSPORT_CANCELLED -> FailureCategory.TRANSPORT_CANCELLED
            NativeMediaRequestFailure.TRANSPORT_UNKNOWN -> FailureCategory.TRANSPORT_UNKNOWN
            NativeMediaRequestFailure.REQUEST_DEADLINE -> FailureCategory.MEDIA_REQUEST_DEADLINE
            NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED -> FailureCategory.MEDIA_REQUEST_ADMISSION_REFUSED
            NativeMediaRequestFailure.PLAYBACK_INACTIVE -> FailureCategory.MEDIA_PLAYBACK_INACTIVE
            NativeMediaRequestFailure.HTTP_REJECTED -> FailureCategory.MEDIA_HTTP_REJECTED
            NativeMediaRequestFailure.RANGE_NOT_HONORED -> FailureCategory.MEDIA_RANGE_NOT_HONORED
            NativeMediaRequestFailure.RESPONSE_LIMIT -> FailureCategory.MEDIA_RESPONSE_LIMIT
            NativeMediaRequestFailure.IO -> FailureCategory.IO
            NativeMediaRequestFailure.ILLEGAL_STATE -> FailureCategory.ILLEGAL_STATE
            NativeMediaRequestFailure.ILLEGAL_ARGUMENT -> FailureCategory.ILLEGAL_ARGUMENT
            NativeMediaRequestFailure.SECURITY -> FailureCategory.SECURITY
            NativeMediaRequestFailure.CANCELLED -> FailureCategory.CANCELLED
            NativeMediaRequestFailure.NETWORK_ON_MAIN_THREAD -> FailureCategory.NETWORK_ON_MAIN_THREAD
            NativeMediaRequestFailure.OTHER -> FailureCategory.OTHER
        }

        // Map typed, closed adapter values explicitly; provider strings and grant
        // fields never become diagnostic vocabulary.
        private fun providerCategory(value: AbemaAccountFailure): FailureCategory = when (value) {
            AbemaAccountFailure.REFUSED -> FailureCategory.ABEMA_ACCOUNT_REFUSED
            AbemaAccountFailure.NOT_VERIFIED -> FailureCategory.ABEMA_ACCOUNT_NOT_VERIFIED
            AbemaAccountFailure.TEMPORARY -> FailureCategory.ABEMA_ACCOUNT_TEMPORARY
            AbemaAccountFailure.TIME_LIMIT_REACHED -> FailureCategory.ABEMA_ACCOUNT_TIME_LIMIT_REACHED
            AbemaAccountFailure.EXPIRED -> FailureCategory.ABEMA_ACCOUNT_EXPIRED
            AbemaAccountFailure.CANCELLED -> FailureCategory.ABEMA_ACCOUNT_CANCELLED
            AbemaAccountFailure.CLEANUP_FAILED -> FailureCategory.ABEMA_ACCOUNT_CLEANUP_FAILED
            AbemaAccountFailure.STORAGE_FAILED -> FailureCategory.ABEMA_ACCOUNT_STORAGE_FAILED
        }

        private fun providerCategory(value: AbemaChannelFailure): FailureCategory = when (value) {
            AbemaChannelFailure.INVALID_RESPONSE -> FailureCategory.ABEMA_CHANNEL_INVALID_RESPONSE
            AbemaChannelFailure.RESPONSE_LIMIT -> FailureCategory.ABEMA_CHANNEL_RESPONSE_LIMIT
            AbemaChannelFailure.POLICY_REFUSED -> FailureCategory.ABEMA_CHANNEL_POLICY_REFUSED
            AbemaChannelFailure.COOKIE_HANDLER_REFUSED -> FailureCategory.ABEMA_CHANNEL_COOKIE_HANDLER_REFUSED
            AbemaChannelFailure.CANCELLED -> FailureCategory.ABEMA_CHANNEL_CANCELLED
            AbemaChannelFailure.TIME_LIMIT_REACHED -> FailureCategory.ABEMA_CHANNEL_TIME_LIMIT_REACHED
            AbemaChannelFailure.NETWORK_FAILED -> FailureCategory.ABEMA_CHANNEL_NETWORK_FAILED
            AbemaChannelFailure.CLEANUP_FAILED -> FailureCategory.ABEMA_CHANNEL_CLEANUP_FAILED
        }

        private fun providerCategory(value: TwitchCatalogAuthFailure): FailureCategory = when (value) {
            TwitchCatalogAuthFailure.INVALID_RESPONSE -> FailureCategory.TWITCH_CATALOG_AUTH_INVALID_RESPONSE
            TwitchCatalogAuthFailure.REJECTED -> FailureCategory.TWITCH_CATALOG_AUTH_REJECTED
            TwitchCatalogAuthFailure.CLIENT_MISMATCH -> FailureCategory.TWITCH_CATALOG_AUTH_CLIENT_MISMATCH
            TwitchCatalogAuthFailure.USER_MISMATCH -> FailureCategory.TWITCH_CATALOG_AUTH_USER_MISMATCH
            TwitchCatalogAuthFailure.SCOPE_MISMATCH -> FailureCategory.TWITCH_CATALOG_AUTH_SCOPE_MISMATCH
            TwitchCatalogAuthFailure.EXPIRED -> FailureCategory.TWITCH_CATALOG_AUTH_EXPIRED
            TwitchCatalogAuthFailure.NETWORK -> FailureCategory.TWITCH_CATALOG_AUTH_NETWORK
        }

        private fun providerCategory(value: TwitchHelixFailure): FailureCategory = when (value) {
            TwitchHelixFailure.INVALID_INPUT -> FailureCategory.TWITCH_HELIX_INVALID_INPUT
            TwitchHelixFailure.INVALID_RESPONSE -> FailureCategory.TWITCH_HELIX_INVALID_RESPONSE
        }

        private fun providerCategory(value: DeviceNetworkFailure): FailureCategory = when (value) {
            DeviceNetworkFailure.DNS -> FailureCategory.TWITCH_CATALOG_NETWORK_DNS
            DeviceNetworkFailure.TIMEOUT -> FailureCategory.TWITCH_CATALOG_NETWORK_TIMEOUT
            DeviceNetworkFailure.TLS -> FailureCategory.TWITCH_CATALOG_NETWORK_TLS
            DeviceNetworkFailure.CONNECTION -> FailureCategory.TWITCH_CATALOG_NETWORK_CONNECTION
            DeviceNetworkFailure.INTERRUPTED -> FailureCategory.TWITCH_CATALOG_NETWORK_INTERRUPTED
            DeviceNetworkFailure.BUDGET -> FailureCategory.TWITCH_CATALOG_NETWORK_BUDGET
            DeviceNetworkFailure.BACKGROUND -> FailureCategory.TWITCH_CATALOG_NETWORK_BACKGROUND
            DeviceNetworkFailure.IO -> FailureCategory.TWITCH_CATALOG_NETWORK_IO
        }

        private fun providerCategory(value: TwitchCatalogStoreFailure): FailureCategory = when (value) {
            TwitchCatalogStoreFailure.STORAGE -> FailureCategory.TWITCH_CATALOG_STORE_STORAGE
            TwitchCatalogStoreFailure.INVALID_RECORD -> FailureCategory.TWITCH_CATALOG_STORE_INVALID_RECORD
            TwitchCatalogStoreFailure.CLIENT_MISMATCH -> FailureCategory.TWITCH_CATALOG_STORE_CLIENT_MISMATCH
        }

        private fun startupCategory(value: ProviderStartupFailure): FailureCategory = when (value) {
            ProviderStartupFailure.TRANSPORT -> FailureCategory.STARTUP_TRANSPORT
            ProviderStartupFailure.CONFIGURATION_UNAVAILABLE -> FailureCategory.STARTUP_CONFIGURATION_UNAVAILABLE
            ProviderStartupFailure.CHOICE_REQUIRED -> FailureCategory.STARTUP_CHOICE_REQUIRED
            ProviderStartupFailure.AUTHENTICATION -> FailureCategory.STARTUP_AUTHENTICATION
            ProviderStartupFailure.ENTITLEMENT -> FailureCategory.STARTUP_ENTITLEMENT
            ProviderStartupFailure.DRM -> FailureCategory.STARTUP_DRM
            ProviderStartupFailure.TLS -> FailureCategory.STARTUP_TLS
            ProviderStartupFailure.REGION -> FailureCategory.STARTUP_REGION
            ProviderStartupFailure.HTTP -> FailureCategory.STARTUP_HTTP
            ProviderStartupFailure.RATE_LIMITED -> FailureCategory.STARTUP_RATE_LIMITED
            ProviderStartupFailure.MALFORMED -> FailureCategory.STARTUP_MALFORMED
            ProviderStartupFailure.UNKNOWN -> FailureCategory.STARTUP_UNKNOWN
            ProviderStartupFailure.CANCELLED -> FailureCategory.STARTUP_CANCELLED
            ProviderStartupFailure.DEADLINE -> FailureCategory.STARTUP_DEADLINE
            ProviderStartupFailure.REVOKED -> FailureCategory.STARTUP_REVOKED
            ProviderStartupFailure.CLEANUP_UNCONFIRMED -> FailureCategory.STARTUP_CLEANUP_UNCONFIRMED
        }

        // A provider startup's closed reason, with its transport evidence's
        // category as the cause when it has one.
        fun startup(value: ProviderStartupRejection): SafeFailure =
            SafeFailure(startupCategory(value.reason), listOfNotNull(value.transport?.let(::transportCategory)))

        fun capture(error: Throwable?): SafeFailure {
            if (error == null) return SafeFailure(FailureCategory.NONE)
            fun category(value: Throwable): FailureCategory = when {
                // Avoid an Android dependency in the pure JVM codec/tests.
                value.javaClass.name == "android.os.NetworkOnMainThreadException" -> FailureCategory.NETWORK_ON_MAIN_THREAD
                value is AbemaChannelException -> providerCategory(value.category)
                value is AbemaAccountException -> providerCategory(value.category)
                value is TwitchCatalogAuthException -> providerCategory(value.failure)
                value is TwitchHelixException -> providerCategory(value.failure)
                value is TwitchCatalogNetworkException -> providerCategory(value.category)
                value is TwitchHelixNetworkException -> providerCategory(value.category)
                value is TwitchCatalogStoreException -> providerCategory(value.failure)
                value is TwitchPlaybackForbiddenException -> FailureCategory.TWITCH_PLAYBACK_FORBIDDEN
                value is NativeMediaRequestException -> value.transportEvidence
                    ?.takeIf { it.exceptionKind == ProviderTransportExceptionKind.ROUTE_REFUSED }
                    ?.let(::transportCategory) ?: mediaCategory(value.failure)
                value is NativePlayerReleaseTimeoutException -> FailureCategory.PLAYER_RELEASE_TIMEOUT
                value is ProviderTransportException -> transportCategory(value.evidence)
                value is java.util.concurrent.CancellationException -> FailureCategory.CANCELLED
                value is IOException -> FailureCategory.IO
                value is IllegalStateException -> FailureCategory.ILLEGAL_STATE
                value is IllegalArgumentException -> FailureCategory.ILLEGAL_ARGUMENT
                value is SecurityException -> FailureCategory.SECURITY
                else -> FailureCategory.OTHER
            }
            val seen = Collections.newSetFromMap(IdentityHashMap<Throwable, Boolean>())
            val causes = mutableListOf<FailureCategory>()
            val frames = mutableListOf<FailureFrame>()
            var current: Throwable? = error
            while (current != null && seen.add(current) && seen.size <= 5) {
                if (current !== error) causes.add(category(current))
                current.stackTrace.take(64).forEach { element ->
                    val owner = FailureOwner.entries.firstOrNull { it.className == element.className.substringBefore('$') }
                    val method = FailureMethod.entries.firstOrNull { it.methodName == element.methodName }
                    if (owner != null && method != null && frames.size < 8) {
                        val frame = FailureFrame(owner, method, element.lineNumber.coerceIn(0, 100_000))
                        if (frame !in frames) frames.add(frame)
                    }
                }
                current = current.cause
            }
            return SafeFailure(category(error), causes, frames)
        }
    }
}

internal data class FailureObservation(
    val timestampMs: Long,
    val sessionId: String,
    val stage: FailureStage,
    val slot: FailureSlot,
    val thread: FailureThread,
    val blocked: Boolean,
    val failure: SafeFailure,
    val reason: PrototypeFailureReason? = null,
)

internal class FailureReporter(
    private val sink: (FailureObservation) -> Unit,
    private val clock: () -> Long = System::currentTimeMillis,
    private val thread: () -> FailureThread = { FailureThread.WORKER },
    private val fallback: () -> Unit = {},
    private val sessionId: String = newId(),
    private val slot: FailureSlot = FailureSlot.NONE,
    private val nativeEvidence: ((FailureSlot, NativeFailureStage, ProviderTransportEvidence) -> Unit)? = null,
) {
    companion object {
        val NONE = FailureReporter({})
        internal fun newId(): String = UUID.randomUUID().toString().replace("-", "")
    }
    fun newSession(): FailureReporter = FailureReporter(sink, clock, thread, fallback, slot = slot, nativeEvidence = nativeEvidence)
    fun forSlot(value: FailureSlot): FailureReporter = FailureReporter(sink, clock, thread, fallback, sessionId, value, nativeEvidence)
    fun withNativeEvidence(sink: (FailureSlot, NativeFailureStage, ProviderTransportEvidence) -> Unit) =
        FailureReporter(this.sink, clock, thread, fallback, sessionId, slot, sink)
    fun observeNativeEvidence(stage: NativeFailureStage, evidence: ProviderTransportEvidence) {
        try { nativeEvidence?.invoke(slot, stage, evidence) } catch (_: Throwable) {
            try { fallback() } catch (_: Throwable) { /* Diagnostics cannot replace playback failure. */ }
        }
    }
    internal val diagnosticSlot: FailureSlot get() = slot
    fun report(stage: FailureStage, error: Throwable? = null, reason: PrototypeFailureReason? = null) =
        record(stage, { SafeFailure.capture(error) }, false, reason)
    // Typed app-owned evidence has no throwable, stack, causes or arbitrary text.
    fun reportCategory(stage: FailureStage, category: FailureCategory, reason: PrototypeFailureReason? = null) =
        record(stage, { SafeFailure(category) }, false, reason)
    fun reportFailure(stage: FailureStage, failure: SafeFailure, reason: PrototypeFailureReason? = null) =
        record(stage, { failure }, false, reason)
    fun blocked(stage: FailureStage) = record(stage, { SafeFailure(FailureCategory.NONE) }, true, null)
    private fun record(stage: FailureStage, safe: () -> SafeFailure, blocked: Boolean, reason: PrototypeFailureReason?) {
        try {
            sink(FailureObservation(clock().coerceIn(0, 9_999_999_999_999), sessionId, stage, slot, thread(), blocked,
                safe(), reason))
        } catch (_: Throwable) {
            try { fallback() } catch (_: Throwable) { /* Diagnostics cannot replace the original failure. */ }
        }
    }
    fun cleanup(stage: FailureStage, action: () -> Unit): Boolean = cleanupException(stage, action)
    fun cleanupException(stage: FailureStage, action: () -> Unit): Boolean = try {
        action(); true
    } catch (error: Exception) { report(stage, error); false }
    // Preserve runCatching's behavior only at sites that previously caught all
    // Throwable values. Provider catches retain their original Exception scope.
    fun cleanupAll(stage: FailureStage, action: () -> Unit): Boolean = try {
        action(); true
    } catch (error: Throwable) { report(stage, error); false }
}

internal data class FailureRecord(
    val timestampMs: Long,
    val recordId: String,
    val rootId: String,
    val sessionId: String,
    val stage: FailureStage,
    val slot: FailureSlot,
    val relation: FailureRelation,
    val count: Int,
    val thread: FailureThread,
    val failure: SafeFailure,
    val reason: PrototypeFailureReason? = null,
) {
    val identity: FailureIdentity get() = FailureIdentity(
        sessionId, stage, slot, relation == FailureRelation.BLOCKED, failure, reason,
    )
}

// Different sanitized evidence at the same stage must remain distinct. Only
// an identical safe observation contributes to the retained repetition count.
internal data class FailureIdentity(
    val sessionId: String,
    val stage: FailureStage,
    val slot: FailureSlot,
    val blocked: Boolean,
    val failure: SafeFailure,
    val reason: PrototypeFailureReason?,
)

internal object FailureJournalCodec {
    const val MAX_BYTES = 64 * 1024
    const val MAX_RECORDS = 128
    const val RETENTION_MS = 7L * 24 * 60 * 60 * 1_000
    const val HEADER = "tachiai-failure-diagnostics-v1"
    private val id = Regex("[0-9a-f]{32}")

    private fun serialize(records: List<FailureRecord>): ByteArray = buildString {
            append(HEADER).append('\n')
            records.forEach { value ->
                append(listOf(value.timestampMs, value.recordId, value.rootId, value.sessionId, value.stage.name,
                    value.slot.name, value.relation.name, value.count, value.thread.name, value.failure.category.name,
                    value.failure.causes.joinToString(",") { it.name },
                    value.failure.frames.joinToString(",") { "${it.owner.name}:${it.method.name}:${it.line}" }, value.reason?.name ?: "NONE")
                    .joinToString("\t")).append('\n')
            }
        }.toByteArray(Charsets.US_ASCII)
    fun size(records: List<FailureRecord>): Int = serialize(records).size
    fun encode(records: List<FailureRecord>): ByteArray {
        val bytes = serialize(records)
        check(decode(bytes) == records)
        return bytes
    }

    fun decode(bytes: ByteArray): List<FailureRecord> {
        check(bytes.size <= MAX_BYTES && bytes.all { it.toInt() in 9..126 })
        val lines = bytes.toString(Charsets.US_ASCII).split('\n')
        check(lines.first() == HEADER && lines.last() == "" && lines.size <= MAX_RECORDS + 2)
        val records = lines.drop(1).dropLast(1).map { row ->
            val fields = row.split('\t')
            check(fields.size == 13 && Regex("[0-9]{1,13}").matches(fields[0]))
            check(fields.slice(1..3).all(id::matches))
            check(Regex("[0-9]{1,5}").matches(fields[7]) && fields[7].toInt() in 1..65_535)
            val causes = if (fields[10].isEmpty()) emptyList() else fields[10].split(',').map(FailureCategory::valueOf)
            val frames = if (fields[11].isEmpty()) emptyList() else fields[11].split(',').map { raw ->
                val parts = raw.split(':')
                check(parts.size == 3 && Regex("[0-9]{1,6}").matches(parts[2]))
                FailureFrame(FailureOwner.valueOf(parts[0]), FailureMethod.valueOf(parts[1]), parts[2].toInt())
            }
            FailureRecord(fields[0].toLong(), fields[1], fields[2], fields[3], FailureStage.valueOf(fields[4]),
                FailureSlot.valueOf(fields[5]), FailureRelation.valueOf(fields[6]), fields[7].toInt(),
                FailureThread.valueOf(fields[8]), SafeFailure(FailureCategory.valueOf(fields[9]), causes, frames),
                if (fields[12] == "NONE") null else PrototypeFailureReason.valueOf(fields[12]))
        }
        check(records.map { it.recordId }.toSet().size == records.size)
        val roots = records.filter { it.relation == FailureRelation.FIRST }.associateBy { it.recordId }
        check(roots.values.map { it.sessionId }.toSet().size == roots.size)
        records.forEach { value ->
            val root = roots[value.rootId]
            check(root != null && root.sessionId == value.sessionId && root.timestampMs <= value.timestampMs)
            check((value.relation == FailureRelation.FIRST) == (value.recordId == value.rootId))
            check(value.relation != FailureRelation.BLOCKED || (value.failure == SafeFailure(FailureCategory.NONE) && value.reason == null))
        }
        check(records.map { it.identity }.toSet().size == records.size)
        return records
    }
}

// The static lock serializes threads/instances; a stable sidecar file lock also
// coordinates the debug prototype's separate processes across atomic renames.
// Only fixed validated records reach disk. Reporters reach it through
// FailureJournalWriter (#757); recordAll applies a batch in order with one
// read, replace and sync, exactly as the same sequence of single records would.
internal class FailureJournal(private val file: File) {
    companion object { private val lock = Any() }
    fun record(value: FailureObservation) = recordAll(listOf(value))
    fun recordAll(values: List<FailureObservation>) = locked {
        val records = values.fold(readUnlocked(), ::apply)
        val bytes = FailureJournalCodec.encode(records)
        val parent = checkNotNull(file.parentFile)
        val temporary = File.createTempFile(".failure-diagnostics-", ".tmp", parent)
        try {
            FileOutputStream(temporary).use { output -> output.write(bytes); output.fd.sync() }
            checkSafe(file)
            Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally { check(!temporary.exists() || temporary.delete()) }
    }

    private fun apply(existing: List<FailureRecord>, value: FailureObservation): List<FailureRecord> {
        var records = existing
        val cutoff = (value.timestampMs - FailureJournalCodec.RETENTION_MS).coerceAtLeast(0)
        val expired = records.filter { it.relation == FailureRelation.FIRST && it.timestampMs < cutoff }
            .map { it.sessionId }.toSet()
        records = records.filter { it.sessionId !in expired }
        val root = records.firstOrNull { it.sessionId == value.sessionId && it.relation == FailureRelation.FIRST }
        val identity = FailureIdentity(value.sessionId, value.stage, value.slot, value.blocked, value.failure, value.reason)
        val duplicate = records.indexOfFirst { it.identity == identity }
        if (duplicate >= 0) {
            records = records.mapIndexed { index, record ->
                if (index == duplicate) record.copy(count = (record.count + 1).coerceAtMost(65_535)) else record
            }
        } else {
            val id = FailureReporter.newId()
            val relation = when { root == null -> FailureRelation.FIRST; value.blocked -> FailureRelation.BLOCKED; else -> FailureRelation.SECONDARY }
            records = records + FailureRecord(value.timestampMs.coerceAtLeast(root?.timestampMs ?: 0), id, root?.recordId ?: id,
                value.sessionId, value.stage, value.slot, relation, 1, value.thread, value.failure, value.reason)
        }
        while (records.size > FailureJournalCodec.MAX_RECORDS || FailureJournalCodec.size(records) > FailureJournalCodec.MAX_BYTES) {
            val oldest = records.firstOrNull { it.sessionId != value.sessionId }?.sessionId
            records = if (oldest != null) records.filter { it.sessionId != oldest } else {
                // Retain this run's root even if many distinct secondary stages
                // fill the bounded history. The newest evidence remains useful.
                val secondary = records.indexOfFirst { it.relation != FailureRelation.FIRST }
                check(secondary >= 0)
                records.filterIndexed { index, _ -> index != secondary }
            }
        }
        return records
    }

    fun read(): List<FailureRecord> = locked { readUnlocked() }
    private fun readUnlocked(): List<FailureRecord> {
        checkSafe(file)
        if (!file.exists()) return emptyList()
        check(file.isFile && file.length() <= FailureJournalCodec.MAX_BYTES)
        return file.inputStream().use { input ->
            val bytes = ByteArrayOutputStream()
            val buffer = ByteArray(4_096)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                check(bytes.size() + count <= FailureJournalCodec.MAX_BYTES)
                bytes.write(buffer, 0, count)
            }
            FailureJournalCodec.decode(bytes.toByteArray())
        }
    }
    private fun checkSafe(target: File) {
        val parent = checkNotNull(target.parentFile)
        check(parent.isDirectory && !Files.isSymbolicLink(parent.toPath()) && !Files.isSymbolicLink(target.toPath()))
    }
    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        checkSafe(file)
        val lockFile = File(file.parentFile, "${file.name}.lock")
        checkSafe(lockFile)
        FileChannel.open(lockFile.toPath(), StandardOpenOption.CREATE, StandardOpenOption.WRITE).use { channel ->
            channel.lock().use { action() }
        }
    }
}
