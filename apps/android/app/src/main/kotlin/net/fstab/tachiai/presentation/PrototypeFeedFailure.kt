package net.fstab.tachiai.presentation

import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.platform.network.ProviderStartupFailure
import net.fstab.tachiai.platform.network.ProviderStartupRejection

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
}

// Loader callbacks and main-thread teardown may report the same failure.
// Preserve its first cause through later request/player/cleanup notifications.
// An explicit terminal failure can supersede an earlier retryable observation
// observation, but must never hide a more specific refusal observed around it.
internal class PrototypeFeedFailureLatch {
    private data class State(val first: PrototypeFeedFailure? = null,
        val terminal: PrototypeFeedFailure? = null, val specific: PrototypeFeedFailure? = null,
        val playerFailureObserved: Boolean = false)
    private val state = AtomicReference(State())
    private fun bareNetwork(value: PrototypeFeedFailure?) = value?.reason == PrototypeFailureReason.NETWORK_FAILED &&
        value.httpStatus == null && value.playerCode == null
    private fun blocksTerminalRecovery(value: PrototypeFeedFailure): Boolean {
        if (value.httpStatus in setOf(401, 403)) return true
        return when (value.reason) {
            PrototypeFailureReason.NETWORK_FAILED -> !bareNetwork(value)
            PrototypeFailureReason.HTTP_REJECTED -> value.playerCode != null ||
                !(value.httpStatus in setOf(408, 429) || value.httpStatus?.let { it in 500..599 } == true)
            PrototypeFailureReason.MEDIA_NOT_FOUND -> value.playerCode != null ||
                value.httpStatus?.let { it != 404 } == true
            PrototypeFailureReason.LIVE_WINDOW_EXPIRED, PrototypeFailureReason.LIVE_POSITION_FAILED ->
                value.httpStatus != null || value.playerCode != null
            PrototypeFailureReason.PLAYER_FAILED -> value.playerCode != 1002 || value.httpStatus != null
            else -> true
        }
    }
    private fun conditionalRecovery(value: PrototypeFeedFailure) = value.httpStatus == null && value.playerCode == null &&
        value.reason in setOf(PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE, PrototypeFailureReason.LOGIN_EXPIRED,
            PrototypeFailureReason.LOGIN_UNAVAILABLE, PrototypeFailureReason.PREPARATION_TIMEOUT)
    private fun replaceable(value: PrototypeFeedFailure?) = value != null &&
        (!blocksTerminalRecovery(value) || conditionalRecovery(value))
    private fun specific(previous: PrototypeFeedFailure?, value: PrototypeFeedFailure): PrototypeFeedFailure =
        if (previous == null || priority(value) > priority(previous)) value else previous
    private fun priority(value: PrototypeFeedFailure) = when {
        !conditionalRecovery(value) -> 3
        value.reason == PrototypeFailureReason.PREPARATION_TIMEOUT -> 2
        else -> 1
    }
    val failure: PrototypeFeedFailure? get() {
        val value = state.get()
        return if (replaceable(value.first) && value.terminal != null)
            value.specific ?: value.terminal else value.first
    }
    fun remember(value: PrototypeFeedFailure) {
        state.updateAndGet { previous -> when {
            previous.first == null -> previous.copy(first = value,
                specific = value.takeIf(::blocksTerminalRecovery))
            // Retryable availability observations cannot become stale recovery
            // authority or outrank a later authentication/policy refusal.
            replaceable(previous.first) && blocksTerminalRecovery(value) &&
                value != previous.terminal &&
                // Internal player teardown emits STOPPED after PLAYER_FAILED.
                !(value.reason == PrototypeFailureReason.STOPPED && previous.terminal != null) ->
                previous.copy(specific = specific(previous.specific, value))
            else -> previous
        } }
    }
    fun rememberPlayerFailure(code: Int?) {
        val value = PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED, playerCode = code)
        rememberTerminalFailure(value)
    }
    fun rememberFallbackIfEmpty(value: PrototypeFeedFailure) {
        state.updateAndGet { previous -> if (previous.first == null)
            previous.copy(first = value, specific = value.takeIf(::blocksTerminalRecovery)) else previous }
    }
    fun rememberTerminalFailure(value: PrototypeFeedFailure, fromInactivePlayerBudget: Boolean = false) {
        state.updateAndGet { previous ->
            val updated = when {
                // Native close stops its child budget before posted failure
                // delivery. A poll during asynchronous cleanup is consequential;
                // it must not turn the recorded player failure into a new refusal.
                fromInactivePlayerBudget && value.reason == PrototypeFailureReason.STOPPED &&
                    value.httpStatus == null && value.playerCode == null && previous.playerFailureObserved -> previous
                previous.first == null -> previous.copy(first = value, terminal = value,
                    specific = value.takeIf(::blocksTerminalRecovery))
                replaceable(previous.first) && previous.terminal == null -> previous.copy(terminal = value,
                    specific = if (blocksTerminalRecovery(value)) specific(previous.specific, value)
                        else previous.specific)
                replaceable(previous.first) && blocksTerminalRecovery(value) && value != previous.terminal ->
                    previous.copy(specific = specific(previous.specific, value))
                else -> previous
            }
            if (value.reason == PrototypeFailureReason.PLAYER_FAILED) updated.copy(playerFailureObserved = true) else updated
        }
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

private const val NO_SYSTEM_NETWORK_FALLBACK = "Tachiai doesn't fall back to the System network."

// Feed text for a route failure (user decision 2026-12-02). ROUTE_FAILED names
// its one route; ROUTES_EXHAUSTED names every configured route in order.
internal fun routeFailureMessage(reason: PrototypeFailureReason, routes: List<PrototypeFailureRoute>): String? = when {
    routes.isEmpty() -> null
    reason == PrototypeFailureReason.ROUTE_FAILED -> when (val route = routes.single()) {
        PrototypeFailureRoute.SystemNetwork -> "The System network connection could not be prepared."
        is PrototypeFailureRoute.Imported -> "The route ${route.title} could not be prepared. $NO_SYSTEM_NETWORK_FALLBACK"
    }
    reason == PrototypeFailureReason.ROUTES_EXHAUSTED ->
        "No configured route is working (${routes.joinToString(", ") { it.title }})." +
            if (PrototypeFailureRoute.SystemNetwork in routes) "" else " $NO_SYSTEM_NETWORK_FALLBACK"
    else -> null
}

// A feed whose one route could not be prepared, named when known.
internal fun routeFailedFeed(route: SourceRouteChoice?) = PrototypeFeedFailure(PrototypeFailureReason.ROUTE_FAILED,
    routes = listOfNotNull(route?.let(PrototypeFailureRoute::of)))

// A feed whose provider's configured routes, in order, all failed.
internal fun routesExhaustedFeed(configured: List<SourceRouteChoice>) = PrototypeFeedFailure(
    PrototypeFailureReason.ROUTES_EXHAUSTED, routes = configured.mapNotNull(PrototypeFailureRoute::of).distinct())

// The existing feed reason for a provider startup that selected no route, or
// null when the route itself failed: no route reached the provider
// (TRANSPORT), its configuration is unavailable or missing, or the startup was
// revoked or cancelled. An account, login or provider refusal keeps its own
// message rather than naming a route (user decision 2026-12-02).
internal fun providerStartupFailureReason(service: PrototypeService, startup: ProviderStartupRejection): PrototypeFailureReason? {
    val twitch = service == PrototypeService.TWITCH
    return when (startup.reason) {
        ProviderStartupFailure.TLS -> PrototypeFailureReason.NETWORK_SECURITY_FAILED
        ProviderStartupFailure.AUTHENTICATION ->
            if (twitch) PrototypeFailureReason.CATALOG_CONNECTION_REQUIRED else PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE
        // A Twitch startup validates the saved Twitch connection; an ABEMA
        // startup checks the saved ABEMA account.
        ProviderStartupFailure.HTTP, ProviderStartupFailure.UNKNOWN ->
            if (twitch) PrototypeFailureReason.CATALOG_UNAVAILABLE else PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE
        ProviderStartupFailure.MALFORMED ->
            if (twitch) PrototypeFailureReason.CATALOG_UNAVAILABLE else PrototypeFailureReason.PREPARATION_FAILED
        ProviderStartupFailure.RATE_LIMITED -> PrototypeFailureReason.CATALOG_RATE_LIMITED.takeIf { twitch }
        ProviderStartupFailure.DRM -> PrototypeFailureReason.LICENSE_FAILED
        ProviderStartupFailure.DEADLINE -> PrototypeFailureReason.PREPARATION_TIMEOUT
        ProviderStartupFailure.CLEANUP_UNCONFIRMED -> PrototypeFailureReason.CLEANUP_FAILED
        ProviderStartupFailure.TRANSPORT, ProviderStartupFailure.CONFIGURATION_UNAVAILABLE,
        ProviderStartupFailure.CHOICE_REQUIRED, ProviderStartupFailure.REVOKED, ProviderStartupFailure.CANCELLED,
        ProviderStartupFailure.ENTITLEMENT, ProviderStartupFailure.REGION -> null
    }
}

// A feed whose provider startup selected no route: its refusal's own message,
// or its named route when the route failed. Either keeps the closed rejection.
internal fun providerStartupFeedFailure(service: PrototypeService, startup: ProviderStartupRejection?,
    route: SourceRouteChoice?): PrototypeFeedFailure {
    val reason = startup?.let { providerStartupFailureReason(service, it) }
    return if (reason == null) routeFailedFeed(route).copy(startup = startup) else PrototypeFeedFailure(reason, startup = startup)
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
        require(httpStatus == null || httpStatus in 100..599)
        require(playerCode == null || playerCode in 1000..9999)
        require(scheduledStartEpochMs == null ||
            reason == PrototypeFailureReason.NOT_LIVE_YET && scheduledStartEpochMs in 1..MAX_SCHEDULED_START_EPOCH_MS)
        require(routes.isEmpty() || reason == PrototypeFailureReason.ROUTE_FAILED && routes.size == 1 ||
            reason == PrototypeFailureReason.ROUTES_EXHAUSTED && routes.size <= MAX_PROVIDER_ROUTES && routes.distinct() == routes)
    }

    val message: String get() = buildString {
        append(routeFailureMessage(reason, routes) ?: reason.message)
        httpStatus?.let { append(" HTTP ").append(it).append('.') }
        playerCode?.let { append(" Player error ").append(it).append('.') }
    }
}

// Year 5138; matches the bootstrap's own seconds bound (< 1e11 s).
internal const val MAX_SCHEDULED_START_EPOCH_MS = 99_999_999_999_000L
