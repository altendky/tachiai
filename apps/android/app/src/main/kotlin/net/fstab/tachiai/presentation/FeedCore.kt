package net.fstab.tachiai.presentation

import java.util.concurrent.atomic.AtomicLong
import net.fstab.tachiai.core.FailureRoute
import net.fstab.tachiai.core.FeedFailure
import net.fstab.tachiai.core.FeedFailureReason
import net.fstab.tachiai.core.FeedProvider
import net.fstab.tachiai.core.PlayerFailure
import net.fstab.tachiai.core.PlayerFailureCategory
import net.fstab.tachiai.core.ProviderMediaEvent
import net.fstab.tachiai.core.feedFailureHttpStatus
import net.fstab.tachiai.core.providerMediaFailureReason
import net.fstab.tachiai.platform.media.NativeDashEvent
import net.fstab.tachiai.platform.media.NativeMediaEvent
import net.fstab.tachiai.platform.network.ProviderStartupFailure
import net.fstab.tachiai.core.ProviderStartupFailure as CoreStartupFailure

// The feed-failure decisions and their English live in the shared core (#991).
// This file maps Android's values onto its neutral inputs.

// Host-unique ids for the core's check, lookup, request and member identities.
private val feedIds = AtomicLong()
internal fun nextFeedId(): Long = feedIds.incrementAndGet()

internal fun PrototypeFailureReason.toCore(): FeedFailureReason = FeedFailureReason.valueOf(name)
internal fun FeedFailureReason.toPrototype(): PrototypeFailureReason = PrototypeFailureReason.valueOf(name)
// The HTTP status a failure with this reason carries, from its failed
// request's status: the shared core's rule (#1185).
internal fun PrototypeFailureReason.failureHttpStatus(status: Int?): Int? = feedFailureHttpStatus(toCore(), status)

// Native media events as the core's neutral ones; null for an event that is
// no failure.
internal fun NativeMediaEvent.providerMedia(): ProviderMediaEvent? = when (this) {
    NativeMediaEvent.HTTP_REJECTED -> ProviderMediaEvent.HTTP_REJECTED
    NativeMediaEvent.SOURCE_NOT_ALLOWLISTED -> ProviderMediaEvent.SOURCE_NOT_ALLOWED
    NativeMediaEvent.REQUEST_FAILED -> ProviderMediaEvent.REQUEST_FAILED
    NativeMediaEvent.ENCRYPTION_UNSUPPORTED -> ProviderMediaEvent.ENCRYPTION_UNSUPPORTED
    NativeMediaEvent.PLAYLIST_UNSUPPORTED -> ProviderMediaEvent.PLAYLIST_UNSUPPORTED
    NativeMediaEvent.LIMIT_REACHED -> ProviderMediaEvent.LIMIT_REACHED
    NativeMediaEvent.PLAYER_FAILED -> ProviderMediaEvent.PLAYER_FAILED
    else -> null
}
internal fun NativeDashEvent.providerMedia(): ProviderMediaEvent? = when (this) {
    NativeDashEvent.DRM_REFUSED, NativeDashEvent.DRM_FAILED, NativeDashEvent.DRM_PREWARM_FAILED -> ProviderMediaEvent.LICENSE_FAILED
    NativeDashEvent.LIMIT_REACHED -> ProviderMediaEvent.LIMIT_REACHED
    NativeDashEvent.STOPPED -> ProviderMediaEvent.STOPPED
    NativeDashEvent.PLAYER_FAILED -> ProviderMediaEvent.PLAYER_FAILED
    else -> null
}
// The feed's reason for a media event (the shared core's rule); `code` is
// an HTTP refusal's status.
internal fun ProviderMediaEvent.feedReason(code: Int): PrototypeFailureReason =
    providerMediaFailureReason(this, code).toPrototype()

// Media3's error codes as the core's neutral categories. The code itself is
// only shown in the feed text.
internal fun media3PlayerCategory(code: Int): PlayerFailureCategory = when (code) {
    1000 -> PlayerFailureCategory.UNSPECIFIED
    1001 -> PlayerFailureCategory.REMOTE
    1002 -> PlayerFailureCategory.BEHIND_LIVE_WINDOW
    1003 -> PlayerFailureCategory.TIMEOUT
    2000 -> PlayerFailureCategory.IO_UNSPECIFIED
    2001 -> PlayerFailureCategory.IO_CONNECTION_FAILED
    2002 -> PlayerFailureCategory.IO_CONNECTION_TIMEOUT
    else -> PlayerFailureCategory.OTHER
}
internal fun media3PlayerFailure(code: Int?): PlayerFailure? = code?.let { PlayerFailure(media3PlayerCategory(it), it) }

internal fun PrototypeFailureRoute.toCore(): FailureRoute = when (this) {
    PrototypeFailureRoute.SystemNetwork -> FailureRoute.SystemNetwork
    is PrototypeFailureRoute.Imported -> FailureRoute.Imported(title)
}
internal fun FailureRoute.toPrototype(): PrototypeFailureRoute = when (this) {
    FailureRoute.SystemNetwork -> PrototypeFailureRoute.SystemNetwork
    is FailureRoute.Imported -> PrototypeFailureRoute.Imported(title)
}

internal fun PrototypeService.toCore(): FeedProvider = when (this) {
    PrototypeService.ABEMA -> FeedProvider.ABEMA
    PrototypeService.TWITCH -> FeedProvider.TWITCH
}
internal fun ProviderStartupFailure.toCore(): CoreStartupFailure = CoreStartupFailure.valueOf(name)

internal fun PrototypeFeedFailure.toCore(): FeedFailure = FeedFailure(reason.toCore(), httpStatus,
    media3PlayerFailure(playerCode), transientPreparation, scheduledStartEpochMs, routes.map { it.toCore() },
    startup?.reason?.toCore())
