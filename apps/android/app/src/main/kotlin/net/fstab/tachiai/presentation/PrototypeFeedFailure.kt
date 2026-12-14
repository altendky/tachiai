package net.fstab.tachiai.presentation

import java.util.concurrent.atomic.AtomicReference
import androidx.media3.common.PlaybackException
import net.fstab.tachiai.core.FeedFailureLatchEvent
import net.fstab.tachiai.core.FeedFailureLatchSlot
import net.fstab.tachiai.core.FeedFailureLatchState
import net.fstab.tachiai.core.FeedFailureReason
import net.fstab.tachiai.core.MediaAttemptOutcome
import net.fstab.tachiai.core.feedFailureIsValid
import net.fstab.tachiai.core.feedFailureLatchApply
import net.fstab.tachiai.core.feedFailureMessage
import net.fstab.tachiai.core.feedFailureText
import net.fstab.tachiai.core.liveStreamMissing
import net.fstab.tachiai.core.mediaRetryGaveUpReason
import net.fstab.tachiai.core.providerStartupFailureReason as coreProviderStartupFailureReason
import net.fstab.tachiai.core.providerStartupFeedFailure as coreProviderStartupFeedFailure
import net.fstab.tachiai.core.render
import net.fstab.tachiai.platform.network.ProviderStartupRejection

// The shared core's FeedFailureReason under its Android name (#1380). The
// failure journal writes a reason by this enum's name; its English is the
// core's (feedFailureText).
internal typealias PrototypeFailureReason = FeedFailureReason

// Loader callbacks and main-thread teardown may report the same failure. The
// shared core's latch decides which observed cause is reported; this keeps
// the reported failure's own object for each of its slots.
internal class PrototypeFeedFailureLatch {
    private class State(val core: FeedFailureLatchState?, val first: PrototypeFeedFailure? = null,
        val terminal: PrototypeFeedFailure? = null, val specific: PrototypeFeedFailure? = null)
    private val state = AtomicReference(State(null))
    val failure: PrototypeFeedFailure? get() {
        val value = state.get()
        return when (value.core?.reported) {
            FeedFailureLatchSlot.FIRST -> value.first
            FeedFailureLatchSlot.TERMINAL -> value.terminal
            FeedFailureLatchSlot.SPECIFIC -> value.specific
            null -> null
        }
    }
    private fun apply(value: PrototypeFeedFailure, event: FeedFailureLatchEvent) {
        state.updateAndGet { previous ->
            val next = feedFailureLatchApply(previous.core, listOf(event))
            // A slot that changed now holds this observation.
            fun slot(old: net.fstab.tachiai.core.FeedFailure?, new: net.fstab.tachiai.core.FeedFailure?,
                kept: PrototypeFeedFailure?) = when {
                new == null -> null
                new == old -> kept
                else -> value
            }
            State(next, slot(previous.core?.first, next.first, previous.first),
                slot(previous.core?.terminal, next.terminal, previous.terminal),
                slot(previous.core?.specific, next.specific, previous.specific))
        }
    }
    fun remember(value: PrototypeFeedFailure) = apply(value, FeedFailureLatchEvent.Remember(value.toCore()))
    fun rememberPlayerFailure(code: Int?) = apply(PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED, playerCode = code),
        FeedFailureLatchEvent.RememberPlayerFailure(media3PlayerFailure(code)))
    fun rememberFallbackIfEmpty(value: PrototypeFeedFailure) =
        apply(value, FeedFailureLatchEvent.RememberFallbackIfEmpty(value.toCore()))
    fun rememberTerminalFailure(value: PrototypeFeedFailure, fromInactivePlayerBudget: Boolean = false) =
        apply(value, FeedFailureLatchEvent.RememberTerminal(value.toCore(), fromInactivePlayerBudget))
    // The core's retry rule gave up on a media request after an attempt that
    // failed this way (#1346). When the core reports that request's own
    // failure, it is final: the player failure that follows does not replace
    // it, as in the browser. An HTTP refusal keeps the last answer's status
    // (#1348). A live stream's 404 stays the player failure, with its cause,
    // so the text names the missing stream and recovery is unchanged (#1639).
    fun rememberMediaGaveUp(outcome: MediaAttemptOutcome, live: Boolean) {
        if (liveStreamMissing(outcome, live)) {
            val missing = PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED,
                playerCode = PlaybackException.ERROR_CODE_IO_UNSPECIFIED, liveStreamMissing = true)
            return apply(missing, FeedFailureLatchEvent.RememberMediaGaveUp(missing.toCore()))
        }
        val reason = mediaRetryGaveUpReason(outcome) ?: return
        val value = PrototypeFeedFailure(reason,
            httpStatus = reason.failureHttpStatus((outcome as? MediaAttemptOutcome.Answered)?.httpStatus))
        apply(value, FeedFailureLatchEvent.RememberMediaGaveUp(value.toCore()))
    }
}

// A route a feed's route failure names: the System network, or an imported
// route by the user's own display name. Never an endpoint, credential,
// profile content, proof or identity.
internal sealed interface PrototypeFailureRoute {
    val title: String
    data object SystemNetwork : PrototypeFailureRoute { override val title get() = SourceRouteChoice.system.title }
    data class Imported(override val title: String) : PrototypeFailureRoute {
        init { require(validSourceSetupName(title)) }
        override fun toString() = "Imported(redacted)"
    }
    companion object {
        fun of(choice: SourceRouteChoice): PrototypeFailureRoute? = when (choice.mode) {
            SourceRouteMode.SYSTEM -> SystemNetwork
            SourceRouteMode.SAVED_CONNECTION -> Imported(choice.title)
            SourceRouteMode.SOURCE_DEFAULT -> null
        }
    }
}

// A feed whose one route could not be prepared, named when known.
internal fun routeFailedFeed(route: SourceRouteChoice?) = PrototypeFeedFailure(PrototypeFailureReason.ROUTE_FAILED,
    routes = listOfNotNull(route?.let(PrototypeFailureRoute::of)))

// A feed whose provider's configured routes, in order, all failed.
internal fun routesExhaustedFeed(configured: List<SourceRouteChoice>) = PrototypeFeedFailure(
    PrototypeFailureReason.ROUTES_EXHAUSTED, routes = configured.mapNotNull(PrototypeFailureRoute::of).distinct())

// The existing feed reason for a provider startup that selected no route, or
// null when the route itself failed (the shared core's rule). An account,
// login or provider refusal keeps its own message rather than naming a route
// (user decision 2026-12-02).
internal fun providerStartupFailureReason(service: PrototypeService, startup: ProviderStartupRejection): PrototypeFailureReason? =
    coreProviderStartupFailureReason(service.toCore(), startup.reason)

// A feed whose provider startup selected no route: its refusal's own message,
// or its named route when the route failed. Either keeps the closed rejection.
internal fun providerStartupFeedFailure(service: PrototypeService, startup: ProviderStartupRejection?,
    route: SourceRouteChoice?): PrototypeFeedFailure {
    val failure = coreProviderStartupFeedFailure(service.toCore(), startup?.reason,
        route?.let(PrototypeFailureRoute::of)?.toCore())
    return PrototypeFeedFailure(failure.reason, routes = failure.routes.map { it.toPrototype() }, startup = startup)
}

// Only closed reasons and bounded numeric diagnostics cross the provider boundary.
// Never carry provider messages, exceptions, response bodies or source URLs here.
// Route failures also carry the user's own route display names.
internal data class PrototypeFeedFailure(
    val reason: PrototypeFailureReason,
    val httpStatus: Int? = null,
    val playerCode: Int? = null,
    // A temporary provider failure before playback (for example the account
    // check), without media evidence. It may continue an active recovery.
    val transientPreparation: Boolean = false,
    // A provider's scheduled start for a show that isn't live yet (#587). A
    // bounded number only; never a title, identity or provider payload.
    val scheduledStartEpochMs: Long? = null,
    // ROUTE_FAILED's one route, or ROUTES_EXHAUSTED's configured routes in
    // order. Empty when unknown.
    val routes: List<PrototypeFailureRoute> = emptyList(),
    // A provider startup that selected no route: its closed reason and
    // transport evidence, for diagnostics. Such a feed has no route session.
    val startup: ProviderStartupRejection? = null,
    // The player failed because its live stream answered 404 (#1639). Only
    // the text tells it apart from the player failure with the same code.
    val liveStreamMissing: Boolean = false,
) {
    init {
        require(!liveStreamMissing || playerCode == PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
        // Media3's code range; the core's record rules cover the rest.
        require(playerCode == null || playerCode in 1000..9999)
        require(feedFailureIsValid(toCore()))
    }

    val message: String get() = feedFailureText(feedFailureMessage(toCore(), false, null)).render()
}

// Year 5138; matches the bootstrap's own seconds bound (< 1e11 s).
internal val MAX_SCHEDULED_START_EPOCH_MS: Long = MODEL_LIMITS.maxScheduledStartMs
