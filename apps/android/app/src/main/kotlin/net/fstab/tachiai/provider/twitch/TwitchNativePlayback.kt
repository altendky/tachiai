package net.fstab.tachiai.provider.twitch

import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.net.URI
import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.TwitchManifestRejection
import net.fstab.tachiai.core.TwitchPlaybackAccessOutcome
import net.fstab.tachiai.core.TwitchPlaybackAccessRequest
import net.fstab.tachiai.core.TwitchPlaybackKind
import net.fstab.tachiai.core.revealTwitchPlaybackUri
import net.fstab.tachiai.core.twitchPlaybackAccessAnswer
import net.fstab.tachiai.core.twitchPlaybackAccessRequest
import net.fstab.tachiai.core.twitchManifestRejection
import net.fstab.tachiai.core.twitchMediaAdmitted
import net.fstab.tachiai.core.twitchPlaybackResourceValid
import net.fstab.tachiai.core.twitchReplayMediaAdmitted
import net.fstab.tachiai.core.twitchReplayPlaces
import net.fstab.tachiai.platform.net.AccessProbeEndpoint
import net.fstab.tachiai.platform.net.AccessProbeHttp

// Never a data class: generated toString/copy would expose signed authorization.
internal class TwitchPlaybackSource(val uri: URI) {
    override fun toString() = "TwitchPlaybackSource(redacted)"
}

// A live answer Twitch does not explicitly permit (the core's FORBIDDEN outcome).
internal class TwitchPlaybackForbiddenException : IOException("Playback access forbidden")

internal val TwitchAccessCase.core: TwitchPlaybackKind
    get() = if (this == TwitchAccessCase.LIVE) TwitchPlaybackKind.LIVE else TwitchPlaybackKind.REPLAY

// The core's rule; text it cannot read (an unpaired surrogate) is refused.
internal fun validTwitchPlaybackResource(kind: TwitchAccessCase, resource: String): Boolean =
    try { twitchPlaybackResourceValid(kind.core, resource) } catch (_: CharacterCodingException) { false }

// The core's usher URI for a usable 200 answer. Independently implemented from
// observed protocol, not a public playback API. No ad suppression, integrity
// identity or proxy. Live requests ask for Twitch's low-latency playlists
// (user approval, 2026-11-22).
internal fun twitchPlaybackSource(kind: TwitchAccessCase, resource: String, body: String): TwitchPlaybackSource {
    require(validTwitchPlaybackResource(kind, resource))
    val uri = try {
        when (twitchPlaybackAccessAnswer(kind.core, body).outcome) {
            TwitchPlaybackAccessOutcome.USABLE -> revealTwitchPlaybackUri(kind.core, resource, body)
            TwitchPlaybackAccessOutcome.FORBIDDEN -> throw TwitchPlaybackForbiddenException()
            else -> null
        }
    } catch (_: CharacterCodingException) { null }
    return TwitchPlaybackSource(URI(uri ?: throw IOException("Playback access rejected")))
}

// The core's GraphQL playback access request for a valid resource.
internal fun twitchPlaybackAccess(kind: TwitchAccessCase, resource: String): TwitchPlaybackAccessRequest {
    require(validTwitchPlaybackResource(kind, resource))
    return checkNotNull(twitchPlaybackAccessRequest(kind.core, resource))
}

// Playback access that failed before Twitch answered (#1238): a connection,
// timeout or TLS failure. Not a local cancellation or the exchange's own
// deadline, which end as before.
internal class TwitchAccessUnanswered(cause: IOException) : IOException("Playback access unanswered", cause)

internal fun resolveTwitchPlayback(http: AccessProbeHttp, kind: TwitchAccessCase,
    resource: String, token: String, onHttpStatus: (Int) -> Unit = {}): TwitchPlaybackSource {
    val request = twitchPlaybackAccess(kind, resource)
    var answered = false
    try {
        return http.exchange(
            AccessProbeEndpoint.TWITCH_ACCESS, URI(request.url),
            request.body.toByteArray(), token, SMART_TV_TWITCH_CLIENT_ID,
            inspectTwitchErrors = true, blankTwitchClientHeader = true,
        ) { status, body ->
            answered = true
            onHttpStatus(status)
            if (status != 200) throw IOException("Playback access rejected")
            twitchPlaybackSource(kind, resource, body)
        }
    } catch (error: IOException) {
        if (answered || error is InterruptedIOException && error !is SocketTimeoutException) throw error
        throw TwitchAccessUnanswered(error)
    }
}

// The shared core's media admission (#1372) for a live feed: the ttvnw.net
// and twitchcdn.net families over https without user information, fragment or
// a port but 443. Text the core cannot read (an unpaired surrogate) is refused.
internal fun allowedTwitchMediaUri(uri: URI): Boolean = try {
    twitchMediaAdmitted(TwitchPlaybackKind.LIVE, uri.toString())
} catch (_: CharacterCodingException) { false }

// What one feed's player may request: a live feed the rule above; a replay
// also the storage directories its own playlists named (#1658), so each
// playlist's text must be read here before the player loads what it names.
// One for each player, never shared; its loader threads call it.
internal class TwitchMediaScope(private val replay: Boolean) {
    private var places = emptyList<String>()

    @Synchronized fun admits(uri: URI): Boolean = if (!replay) allowedTwitchMediaUri(uri) else try {
        twitchReplayMediaAdmitted(uri.toString(), places)
    } catch (_: CharacterCodingException) { false }

    @Synchronized fun read(playlist: String, text: String) {
        if (!replay) return
        places = try { twitchReplayPlaces(places, playlist, text) } catch (_: CharacterCodingException) { return }
    }

    override fun toString() = "TwitchMediaScope(redacted)"
}

// The shared core's reading of a refused manifest (#1372), for diagnostics.
internal fun parseTwitchManifestRejection(status: Int, body: String): TwitchManifestRejection = try {
    twitchManifestRejection(status, body)
} catch (_: CharacterCodingException) { TwitchManifestRejection.UNCLASSIFIED }
