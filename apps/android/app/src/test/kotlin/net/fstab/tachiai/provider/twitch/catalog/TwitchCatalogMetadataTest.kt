package net.fstab.tachiai.provider.twitch.catalog

import java.time.Instant
import net.fstab.tachiai.core.TwitchFollowingAnswer
import org.junit.Assert.*
import org.junit.Test

// The Helix rules are the shared core's (conformance/provider/twitch); these
// tests cover Android's use of them.
class TwitchCatalogMetadataTest {
    private fun response(vararg rows: Map<String, Any?>, pagination: Map<String, Any?> = emptyMap()) =
        helixResponse(200, mapOf("data" to rows.toList(), "pagination" to pagination))
    private fun user(id: String = "123", login: String = "sumo") = mapOf("id" to id, "login" to login, "display_name" to "Sumo")
    private fun video(id: String = "456") = mapOf("id" to id, "user_id" to "123", "title" to "Day one", "type" to "archive")

    @Test fun CorePagesBecomeCatalogModels() {
        val following = (twitchFollowingPage(response(mapOf("broadcaster_id" to "123", "broadcaster_login" to "sumo",
            "broadcaster_name" to "Sumo"), pagination = mapOf("cursor" to "fixture-cursor/&+=?"))) as TwitchFollowingAnswer.Followed).page
        val broadcaster = following.items.single()
        assertEquals("123", broadcaster.id); assertEquals("sumo", broadcaster.login); assertEquals("Sumo", broadcaster.name)
        assertNull(broadcaster.live); assertEquals("fixture-cursor/&+=?", following.nextCursor)
        assertEquals(false, parseTwitchSearch(response(mapOf("id" to "123", "broadcaster_login" to "sumo",
            "display_name" to "Sumo", "is_live" to false))).items.single().live)
        assertEquals(listOf("123", "123"), parseTwitchUsers(response(user(), user())).items.map { it.id })
        val stream = parseTwitchStreams(response(mapOf("id" to "789", "user_id" to "123", "user_login" to "sumo",
            "user_name" to "Sumo", "type" to "live"))).items.single()
        assertEquals("789", stream.broadcastId); assertEquals("123", stream.broadcaster.id); assertEquals(true, stream.broadcaster.live)
        val videos = parseTwitchVideos(response(video(), video("457"))).items
        assertEquals(listOf("456", "457"), videos.map { it.id }); assertEquals(listOf("123", "123"), videos.map { it.broadcasterId })
        assertEquals("Day one", videos.first().title)
    }

    @Test fun HelixVideoLengthIsKeptAsDisplayMetadata() {
        assertEquals(3723L, parseTwitchVideos(response(video() + ("duration" to "1h2m3s"))).items.single().durationSeconds)
        assertNull(parseTwitchVideos(response(video())).items.single().durationSeconds)
        assertNull(parseTwitchVideos(response(video() + ("duration" to "nonsense"))).items.single().durationSeconds)
    }

    @Test fun RefusalsAreInvalidResponsesWithoutRawDetails() {
        listOf(helixResponse(200, mapOf("data" to "private")), TwitchHelixResponse(401), TwitchHelixResponse(200, "private"),
            response(user() + ("display_name" to "private\n"))).forEach { refused ->
            assertInvalid { parseTwitchUsers(refused) }
        }
        assertInvalid { parseTwitchScheduleStart(TwitchHelixResponse(503), "123", 0) }
        // A body the core cannot receive (an unpaired surrogate) is refused, not thrown through.
        val unpaired = TwitchHelixResponse(200, "{\"data\":[],\"x\":\"\ud800\"}")
        assertInvalid { parseTwitchUsers(unpaired) }
        assertInvalid { parseTwitchScheduleStart(unpaired, "123", 0) }
    }

    @Test fun ScheduleStartComesFromTheCore() {
        val now = Instant.parse("2026-10-10T00:00:00Z").toEpochMilli()
        fun at(deltaMs: Long) = Instant.ofEpochMilli(now + deltaMs).toString()
        val schedule = helixResponse(200, mapOf("data" to mapOf("broadcaster_id" to "123", "vacation" to null,
            "segments" to listOf(mapOf("start_time" to at(5_000), "end_time" to at(6_000), "canceled_until" to null)))))
        assertEquals(now + 5_000, parseTwitchScheduleStart(schedule, "123", now))
        assertNull(parseTwitchScheduleStart(TwitchHelixResponse(404, "private"), "123", now))
    }

    @Test fun AllWorkerModelsAndResponsesHaveRedactedDescriptions() {
        val broadcaster = TwitchCatalogBroadcaster("987654321", "fixturealias", "Fixture title", true)
        listOf(broadcaster, TwitchCatalogLiveStream("876543210", broadcaster), TwitchCatalogVideo("765432109", "987654321", "Fixture title"),
            TwitchHelixPage(listOf(broadcaster), "fixture-private"), TwitchHelixResponse(200, "fixture-private")).forEach { value ->
            listOf("987654321", "fixturealias", "Fixture title", "fixture-private").forEach { assertFalse(value.toString().contains(it)) }
        }
    }

    private fun assertInvalid(action: () -> Unit) {
        val error = assertThrows(TwitchHelixException::class.java) { action() }
        assertEquals(TwitchHelixFailure.INVALID_RESPONSE, error.failure)
        assertNull(error.cause); assertFalse(error.toString().contains("private"))
    }
}
