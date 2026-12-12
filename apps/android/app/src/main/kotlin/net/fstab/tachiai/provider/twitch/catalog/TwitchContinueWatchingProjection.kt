package net.fstab.tachiai.provider.twitch.catalog

import java.nio.charset.CharacterCodingException
import java.util.Collections
import net.fstab.tachiai.core.TwitchContinueWatchingReplyException
import net.fstab.tachiai.core.twitchContinueWatching
import net.fstab.tachiai.core.twitchContinueWatchingLimits
import net.fstab.tachiai.core.twitchContinueWatchingPolicy
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.*
import net.fstab.tachiai.provider.twitch.TwitchAccessCase
import net.fstab.tachiai.provider.twitch.validTwitchPlaybackResource

internal val TWITCH_CONTINUE_WATCHING_ID: String = twitchContinueWatchingPolicy().collectionId
internal val TWITCH_CONTINUE_WATCHING_LIMIT: Int = twitchContinueWatchingLimits().maxVideos
internal val TWITCH_CONTINUE_WATCHING_BYTES: Int = twitchContinueWatchingLimits().responseBytes

// Deliberately no account, progress, viewed timestamp, URLs or provider cursor.
internal class TwitchContinueWatchingPage(val userId: String, entries: List<CatalogEntry>) {
    val entries: List<CatalogEntry> = Collections.unmodifiableList(ArrayList(entries))
    init {
        require(validCatalogUserId(userId))
        require(entries.size <= TWITCH_CONTINUE_WATCHING_LIMIT && entries.map { it.resource }.distinct().size == entries.size)
        require(entries.all { it.resource.providerId == ProviderId("twitch") && it.resource.kind == "video" &&
            it.resource.intent == CatalogIntent.VIDEO && validTwitchCatalogId(it.resource.identity) &&
            validTwitchPlaybackResource(TwitchAccessCase.REPLAY, it.resource.identity) &&
            it.availability == CatalogAvailability.UNKNOWN && it.scheduledStartEpochMs == null })
    }
    override fun toString() = "TwitchContinueWatchingPage(redacted)"
}

// The shared core reads the answer (#991): strict JSON within its limits,
// the intended account, and the first-party shelf's filter (seconds-ratio
// arithmetic, an inclusive fourteen-day cutoff and <=95% watched). Only each
// video's ID, title and length leave it, in the returned order. A body with
// an unpaired surrogate cannot reach the core; it is malformed.
internal fun parseTwitchContinueWatching(body: String, expectedUserId: String, nowEpochMs: Long): TwitchContinueWatchingPage {
    val videos = try { twitchContinueWatching(body, expectedUserId, nowEpochMs) }
    catch (error: TwitchContinueWatchingReplyException) {
        throw TwitchContinueWatchingException(when (error) {
            is TwitchContinueWatchingReplyException.UserMismatch -> TwitchContinueWatchingFailure.USER_MISMATCH
            is TwitchContinueWatchingReplyException.ResponseLimit -> TwitchContinueWatchingFailure.RESPONSE_LIMIT
            is TwitchContinueWatchingReplyException.InvalidResponse -> TwitchContinueWatchingFailure.INVALID_RESPONSE
        })
    } catch (_: CharacterCodingException) { throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.INVALID_RESPONSE) }
    return try {
        TwitchContinueWatchingPage(expectedUserId, videos.map {
            CatalogEntry(CatalogResource(ProviderId("twitch"), "video", it.id, CatalogIntent.VIDEO), it.title,
                durationSeconds = it.durationSeconds)
        })
    } catch (_: IllegalArgumentException) { throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.INVALID_RESPONSE) }
}
