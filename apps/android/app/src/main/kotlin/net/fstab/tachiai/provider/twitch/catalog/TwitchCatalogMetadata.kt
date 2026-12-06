package net.fstab.tachiai.provider.twitch.catalog

import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.TwitchHelixBroadcaster
import net.fstab.tachiai.core.TwitchHelixBroadcasterPage
import net.fstab.tachiai.core.TwitchFollowingAnswer
import net.fstab.tachiai.core.TwitchHelixResponseException
import net.fstab.tachiai.core.TwitchHelixStream
import net.fstab.tachiai.core.TwitchHelixStreamPage
import net.fstab.tachiai.core.TwitchHelixVideo
import net.fstab.tachiai.core.TwitchHelixVideoPage
import net.fstab.tachiai.core.twitchHelixFollowing
import net.fstab.tachiai.core.twitchHelixScheduleStart
import net.fstab.tachiai.core.twitchHelixSearch
import net.fstab.tachiai.core.twitchHelixStreams
import net.fstab.tachiai.core.twitchHelixUsers
import net.fstab.tachiai.core.twitchHelixVideos
import net.fstab.tachiai.provider.catalog.MAX_CATALOG_DURATION_SECONDS

internal enum class TwitchHelixFailure { INVALID_INPUT, INVALID_RESPONSE }
internal class TwitchHelixException(val failure: TwitchHelixFailure) : Exception(failure.name)

internal class TwitchCatalogBroadcaster(val id: String, val login: String, val name: String, val live: Boolean? = null) {
    init { require(validTwitchCatalogId(id) && validTwitchCatalogLogin(login) && validTwitchCatalogText(name)) }
    override fun toString() = "TwitchCatalogBroadcaster(redacted)"
}
internal class TwitchCatalogLiveStream(val broadcastId: String, val broadcaster: TwitchCatalogBroadcaster) {
    init { require(validTwitchCatalogId(broadcastId) && broadcaster.live == true) }
    override fun toString() = "TwitchCatalogLiveStream(redacted)"
}
internal class TwitchCatalogVideo(val id: String, val broadcasterId: String, val title: String,
    val durationSeconds: Long? = null) {
    init {
        require(validTwitchCatalogId(id) && validTwitchCatalogId(broadcasterId) && validTwitchCatalogText(title))
        require(durationSeconds == null || durationSeconds in 1..MAX_CATALOG_DURATION_SECONDS)
    }
    override fun toString() = "TwitchCatalogVideo(redacted)"
}
internal class TwitchHelixPage<T>(items: List<T>, val nextCursor: String? = null) {
    val items = items.toList()
    init { require(items.size <= 100 && (nextCursor == null || validTwitchCatalogCursor(nextCursor))) }
    override fun toString() = "TwitchHelixPage(items=${items.size}, cursor redacted)"
}

private fun validTwitchCatalogText(value: String) = value == value.trim() && value.length in 1..160 &&
    value.none { it.isISOControl() || Character.getType(it) == Character.FORMAT.toInt() }

// Helix bodies are read by the shared core (#991), as on web/desktop: only
// the needed public fields leave it, and a refusal carries nothing from the body.
// A body with an unpaired surrogate cannot reach the core; it is malformed.
private fun <T> parsed(parse: () -> T): T = try { parse() }
    catch (_: TwitchHelixResponseException) { throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE) }
    catch (_: CharacterCodingException) { throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE) }

private fun TwitchHelixBroadcaster.catalog() = TwitchCatalogBroadcaster(id, login, name, live)
private fun TwitchHelixBroadcasterPage.catalog() = TwitchHelixPage(items.map { it.catalog() }, nextCursor)

internal fun parseTwitchFollowing(response: TwitchHelixResponse) =
    parsed { twitchHelixFollowing(response.status, response.body) }.catalog()
// A Following listing's answers, for the shared core's plan (twitchFollowingStep).
internal fun twitchFollowingPage(response: TwitchHelixResponse) =
    TwitchFollowingAnswer.Followed(parsed { twitchHelixFollowing(response.status, response.body) })
internal fun twitchFollowedStreamsPage(response: TwitchHelixResponse) =
    TwitchFollowingAnswer.LiveFollowed(parsed { twitchHelixStreams(response.status, response.body) })
internal fun parseTwitchSearch(response: TwitchHelixResponse) =
    parsed { twitchHelixSearch(response.status, response.body) }.catalog()
internal fun parseTwitchUsers(response: TwitchHelixResponse) =
    parsed { twitchHelixUsers(response.status, response.body) }.catalog()
internal fun parseTwitchStreams(response: TwitchHelixResponse) =
    parsed { twitchHelixStreams(response.status, response.body) }.let { page ->
        TwitchHelixPage(page.items.map { TwitchCatalogLiveStream(it.id, it.broadcaster.catalog()) }, page.nextCursor)
    }
// A video's length is display metadata (#608), shown as on web/desktop.
internal fun parseTwitchVideos(response: TwitchHelixResponse) =
    parsed { twitchHelixVideos(response.status, response.body) }.let { page ->
        TwitchHelixPage(page.items.map { TwitchCatalogVideo(it.id, it.broadcasterId, it.title, it.durationSeconds) }, page.nextCursor)
    }

// The core's own pages again, for its checks of a page against its request.
private fun TwitchCatalogBroadcaster.core() = TwitchHelixBroadcaster(id, login, name, live)
internal fun TwitchHelixPage<TwitchCatalogBroadcaster>.broadcasterPage() =
    TwitchHelixBroadcasterPage(items.map { it.core() }, nextCursor)
internal fun TwitchHelixPage<TwitchCatalogLiveStream>.streamPage() =
    TwitchHelixStreamPage(items.map { TwitchHelixStream(it.broadcastId, it.broadcaster.core()) }, nextCursor)
internal fun TwitchHelixPage<TwitchCatalogVideo>.videoPage() =
    TwitchHelixVideoPage(items.map { TwitchHelixVideo(it.id, it.broadcasterId, it.title, it.durationSeconds) }, nextCursor)

// Context from one page only. Cancellation and vacation filtering never
// changes channel availability or turns a scheduled occurrence into a video.
internal fun parseTwitchScheduleStart(response: TwitchHelixResponse, broadcasterId: String, nowEpochMs: Long): Long? =
    parsed { twitchHelixScheduleStart(response.status, response.body, broadcasterId, nowEpochMs) }
