package net.fstab.tachiai.presentation

import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.core.FeedFailureLatchEvent
import net.fstab.tachiai.core.FeedFailureLatchSlot
import net.fstab.tachiai.core.FeedFailureLatchState
import net.fstab.tachiai.core.feedFailureIsValid
import net.fstab.tachiai.core.feedFailureLatchApply
import net.fstab.tachiai.core.feedFailureMessage
import net.fstab.tachiai.core.providerStartupFailureReason as coreProviderStartupFailureReason
import net.fstab.tachiai.core.providerStartupFeedFailure as coreProviderStartupFeedFailure
import net.fstab.tachiai.platform.network.ProviderStartupRejection

// The shared core's FeedFailureReason, entry for entry by name, with Android's
// English text (pinned by conformance/feed/failure-message.json).
internal enum class PrototypeFailureReason(val message: String) {
    LOGIN_MISSING("No saved Twitch login is available. Connect in Providers → Twitch."),
    LOGIN_EXPIRED("The saved Twitch login expired. Reconnect in Providers → Twitch."),
    LOGIN_UNAVAILABLE("The saved Twitch login could not be read. Reconnect in Providers → Twitch."),
    LOGIN_REJECTED("Twitch rejected the saved login. Reconnect in Providers → Twitch."),
    // Before an account check gives its state; the viewer then shows the shared
    // ABEMA account message for that state (#635 step 7).
    ABEMA_ACCOUNT_UNAVAILABLE("The saved ABEMA account is unavailable. Open ABEMA account in Providers to check the connection."),
    CATALOG_CONNECTION_REQUIRED("Connect or reconnect the Twitch account in Providers."),
    CATALOG_UNAVAILABLE("Twitch channel discovery is unavailable. Check its connection in Providers."),
    CATALOG_RATE_LIMITED("Twitch channel discovery is rate limited. Try again later."),
    MEDIA_NOT_FOUND("The stream could not be found. A live channel may be offline."),
    HTTP_REJECTED("The provider rejected a playback request."),
    NETWORK_FAILED("A playback network request failed. Check your connection."),
    NETWORK_SECURITY_FAILED("A secure playback connection could not be established."),
    // The feed names its route (user decision 2026-12-02); this text is only
    // the fallback when no route is known.
    ROUTE_FAILED("The selected route could not be prepared."),
    // A playback route switch (#271) retired this feed; its pane shows progress.
    ROUTE_SWITCHING("Switching to another configured route."),
    // One pass through the configured routes found none working (#271). The
    // feed names them (user decision 2026-12-02); this text is the fallback.
    ROUTES_EXHAUSTED("No configured route is working."),
    MEDIA_BLOCKED("A media destination was blocked by this prototype's network policy."),
    MEDIA_APPROVAL_REQUIRED("A new media destination is blocked pending approval."),
    UNSUPPORTED_MEDIA("This prototype cannot play the media format or provider configuration."),
    LICENSE_FAILED("The video license could not be prepared."),
    PREPARATION_TIMEOUT("The feed did not finish preparing in time."),
    PREPARATION_FAILED("The provider could not prepare this feed."),
    // One sentence per line keeps it readable beside a floating feed.
    CHANNEL_NOT_AIRING("This channel isn't showing a program Tachiai can play right now.\n" +
        "It may be between broadcasts. Try again when the program starts."),
    // The provider isn't opening this channel for viewing (#632). The viewer
    // waits for it with its own first line; this text is the fallback.
    CHANNEL_NOT_OPEN("This channel isn't open for viewing right now.\n" +
        "It may be between broadcasts. Try again when the program starts."),
    // The provider says this show hasn't started (#587). The viewer shows a
    // waiting state with an optional scheduled start, not this text.
    NOT_LIVE_YET("This show hasn't started yet."),
    PLAYER_FAILED("The video player could not continue."),
    // A feed whose player reached the end of its media (#553). Not failures:
    // they are not journaled as such and never start automatic recovery.
    REPLAY_ENDED("This replay has ended."),
    BROADCAST_ENDED("This broadcast has ended."),
    PLAYBACK_LIMIT("A playback time or media size limit was reached."),
    LIVE_POSITION_FAILED("The current live position could not be prepared."),
    LIVE_WINDOW_EXPIRED("The live position is outside or missing from the current window."),
    ORIGINAL_PLAYER_NOT_PAUSED("The original provider player could not be paused."),
    CLEANUP_FAILED("Playback could not be safely stopped. Close and reopen Tachiai."),
    STOPPED("Playback stopped."),
    // The feed's provider or stream was removed from the setup (user decision
    // 2026-12-03). Android does not yet detect either during playback.
    PROVIDER_REMOVED("This provider was removed."),
    STREAM_REMOVED("This stream was removed."),
}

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
    coreProviderStartupFailureReason(service.toCore(), startup.reason.toCore())?.toPrototype()

// A feed whose provider startup selected no route: its refusal's own message,
// or its named route when the route failed. Either keeps the closed rejection.
internal fun providerStartupFeedFailure(service: PrototypeService, startup: ProviderStartupRejection?,
    route: SourceRouteChoice?): PrototypeFeedFailure {
    val failure = coreProviderStartupFeedFailure(service.toCore(), startup?.reason?.toCore(),
        route?.let(PrototypeFailureRoute::of)?.toCore())
    return PrototypeFeedFailure(failure.reason.toPrototype(), routes = failure.routes.map { it.toPrototype() }, startup = startup)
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
) {
    init {
        // Media3's code range; the core's record rules cover the rest.
        require(playerCode == null || playerCode in 1000..9999)
        require(feedFailureIsValid(toCore()))
    }

    val message: String get() = feedFailureText(feedFailureMessage(toCore(), false, null))
}

// Year 5138; matches the bootstrap's own seconds bound (< 1e11 s).
internal const val MAX_SCHEDULED_START_EPOCH_MS = 99_999_999_999_000L
