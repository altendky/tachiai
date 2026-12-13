package net.fstab.tachiai.provider.twitch

import java.io.IOException
import java.net.URI
import java.net.URLDecoder
import net.fstab.tachiai.core.TwitchManifestRejection
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject

// The replay CDN host the core admits for a replay (core route_hosts).

class TwitchNativePlaybackTest {
    @Test fun `live URI uses fixed v2 path and separately encoded values`() {
        val value = "{\"sample\":\"a+b /&=?\"}"
        val source = twitchPlaybackSource(TwitchAccessCase.LIVE, "bobross", answer(TwitchAccessCase.LIVE, "abcdef", value))
        assertEquals("usher.ttvnw.net", source.uri.host)
        assertEquals("/api/v2/channel/hls/bobross.m3u8", source.uri.path)
        val pairs = source.uri.rawQuery.split('&').associate { part ->
            val pair = part.split('=', limit = 2)
            pair[0] to URLDecoder.decode(pair[1], "UTF-8")
        }
        assertEquals(value, pairs["token"])
        assertEquals("abcdef", pairs["sig"])
        assertEquals(setOf("sig", "token", "platform", "allow_source", "allow_audio_only", "player_backend", "fast_bread"),
            pairs.keys)
        assertEquals("web", pairs["platform"])
        assertEquals("mediaplayer", pairs["player_backend"])
        assertEquals("true", pairs["fast_bread"])
        assertFalse(source.toString().contains("abcdef"))
        assertFalse(source.toString().contains("sample"))
    }

    @Test fun `replay uses its distinct fixed v2 path without the low-latency request`() {
        val replay = twitchPlaybackSource(TwitchAccessCase.REPLAY, "2080217716",
            answer(TwitchAccessCase.REPLAY, "abc", "{}")).uri
        assertEquals("/vod/v2/2080217716.m3u8", replay.path)
        assertTrue(replay.rawQuery.contains("player_backend=mediaplayer"))
        assertFalse(replay.rawQuery.contains("fast_bread"))
    }

    @Test fun `resources cannot change resolver path or query`() {
        for (resource in listOf("../other", "a/b", "bobross?token=x", "bobross#x", "a", "x".repeat(26))) {
            rejected { twitchPlaybackSource(TwitchAccessCase.LIVE, resource, answer(TwitchAccessCase.LIVE, "abc", "{}")) }
        }
        for (resource in listOf("abc", "1/2", "1?x", "0123", "1".repeat(33))) {
            rejected { twitchPlaybackSource(TwitchAccessCase.REPLAY, resource, answer(TwitchAccessCase.REPLAY, "abc", "{}")) }
        }
    }

    @Test fun `signed fields must be bounded and cannot contain controls`() {
        for (signature in listOf(null, 1, "", "a&token=x", "a".repeat(257))) {
            unusable { twitchPlaybackSource(TwitchAccessCase.LIVE, "bobross", answer(TwitchAccessCase.LIVE, signature, "{}")) }
        }
        for (value in listOf(null, 1, "", "value\n", "x".repeat(12_001))) {
            unusable { twitchPlaybackSource(TwitchAccessCase.LIVE, "bobross", answer(TwitchAccessCase.LIVE, "abc", value)) }
        }
        unusable { twitchPlaybackSource(TwitchAccessCase.LIVE, "bobross", "not JSON") }
    }

    @Test fun `a live answer must be explicitly permitted`() {
        for (authorization in listOf(null, mapOf("isForbidden" to true, "forbiddenReasonCode" to "GEOBLOCKED"),
            mapOf("isForbidden" to false, "forbiddenReasonCode" to "GEOBLOCKED"))) {
            assertThrows(TwitchPlaybackForbiddenException::class.java) {
                twitchPlaybackSource(TwitchAccessCase.LIVE, "bobross", answer(TwitchAccessCase.LIVE, "abc", "{}", authorization))
            }
        }
        twitchPlaybackSource(TwitchAccessCase.LIVE, "bobross",
            answer(TwitchAccessCase.LIVE, "abc", "{}", mapOf("isForbidden" to false)))
    }

    @Test fun `access requests come from the core`() {
        val live = twitchPlaybackAccess(TwitchAccessCase.LIVE, "bobross")
        assertEquals("https://gql.twitch.tv/gql", live.url)
        assertTrue(live.body.contains("playerBackend: \\\"mediaplayer\\\""))
        assertTrue(live.body.contains("authorization { isForbidden forbiddenReasonCode }"))
        val replay = twitchPlaybackAccess(TwitchAccessCase.REPLAY, "2080217716").body
        assertTrue(replay.contains("\"id\":\"2080217716\""))
        assertFalse(replay.contains("authorization"))
        rejected { twitchPlaybackAccess(TwitchAccessCase.LIVE, "bad\"channel") }
    }

    @Test fun `media URI policy accepts only experimental provider HTTPS families`() {
        for (uri in listOf("https://usher.ttvnw.net/a", "https://video-weaver.example.hls.ttvnw.net/v.m3u8",
            "https://vod.twitchcdn.net:443/a.ts")) assertTrue(allowedTwitchMediaUri(URI(uri)))
        for (uri in listOf("http://usher.ttvnw.net/a", "https://user@usher.ttvnw.net/a",
            "https://usher.ttvnw.net/a#secret", "https://usher.ttvnw.net:8443/a",
            "https://notttvnw.net/a", "https://ttvnw.net.other.example/a", "https://example.cloudfront.net/a",
            "https://127.0.0.1/a", "https://localhost/a", "file:///a", "https://gql.twitch.tv/gql")) {
            assertFalse(uri, allowedTwitchMediaUri(URI(uri)))
        }
    }

    @Test fun `transcode missing classification is exact status and fixed code only`() {
        assertEquals(TwitchManifestRejection.TRANSCODE_MISSING_REPORTED,
            parseTwitchManifestRejection(404, "[{\"error_code\":\"transcode_does_not_exist\"}]"))
        for (code in listOf("null", "1", "\"\"", "\"not_found\"", "\"TRANSCODE_DOES_NOT_EXIST\"", "\" transcode_does_not_exist \"")) {
            assertEquals(TwitchManifestRejection.UNCLASSIFIED, parseTwitchManifestRejection(404, "{\"error_code\":$code}"))
        }
        assertEquals(TwitchManifestRejection.UNCLASSIFIED,
            parseTwitchManifestRejection(403, "{\"error_code\":\"transcode_does_not_exist\"}"))
        assertEquals(TwitchManifestRejection.UNCLASSIFIED, parseTwitchManifestRejection(404, "{\"error_code\":\"\uD800\"}"))
    }

    @Test fun `public resource inputs distinguish channel and replay syntax`() {
        assertTrue(validTwitchPlaybackResource(TwitchAccessCase.LIVE, "relaxbeats"))
        assertFalse(validTwitchPlaybackResource(TwitchAccessCase.LIVE, "https://twitch.tv/bobross"))
        assertTrue(validTwitchPlaybackResource(TwitchAccessCase.REPLAY, "2080217716"))
        assertFalse(validTwitchPlaybackResource(TwitchAccessCase.REPLAY, "bobross"))
        assertTrue(validTwitchPlaybackResource(TwitchAccessCase.REPLAY, "1".repeat(32)))
        assertFalse(validTwitchPlaybackResource(TwitchAccessCase.REPLAY, "1".repeat(33)))
        assertFalse(validTwitchPlaybackResource(TwitchAccessCase.REPLAY, "0123"))
        assertFalse(validTwitchPlaybackResource(TwitchAccessCase.LIVE, "bob\uD800"))
    }

    @Test fun `a replay's storage is admitted only where its own playlists name it`() {
        val master = "https://usher.ttvnw.net/vod/v2/1.m3u8?token=synthetic"
        val video = "https://d2vi6trrdongqn.cloudfront.net/abc/chunked/"
        val text = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${video}index-dvr.m3u8\n"
        val replay = TwitchMediaScope(replay = true)
        assertTrue(replay.admits(URI(master)))
        assertFalse(replay.admits(URI("${video}index-dvr.m3u8")))
        // Another site's playlist of the same text names nothing.
        replay.read("https://example.com/a.m3u8", text)
        assertFalse(replay.admits(URI("${video}index-dvr.m3u8")))
        replay.read(master, text)
        assertTrue(replay.admits(URI("${video}index-dvr.m3u8")))
        assertTrue(replay.admits(URI("${video}0.ts")))
        for (other in listOf("https://d2vi6trrdongqn.cloudfront.net/other/0.ts", "https://d1m7jfoe9zdc1j.cloudfront.net/abc/chunked/0.ts",
            "https://x.d2vi6trrdongqn.cloudfront.net/abc/chunked/0.ts", "http://d2vi6trrdongqn.cloudfront.net/abc/chunked/0.ts"))
            assertFalse(other, replay.admits(URI(other)))
        // Nothing carries over to another player, and a live feed learns nothing.
        assertFalse(TwitchMediaScope(replay = true).admits(URI("${video}0.ts")))
        val live = TwitchMediaScope(replay = false)
        live.read(master, text)
        assertFalse(live.admits(URI("${video}0.ts")))
        assertTrue(live.admits(URI(master)))
    }

    private fun answer(kind: TwitchAccessCase, signature: Any?, value: Any?,
        authorization: Any? = mapOf("isForbidden" to false, "forbiddenReasonCode" to "NONE")): String {
        val access = JSONObject().put("signature", signature).put("value", value)
        if (kind == TwitchAccessCase.LIVE) access.put("authorization", authorization?.let { JSONObject(it as Map<*, *>) })
        val field = if (kind == TwitchAccessCase.LIVE) "streamPlaybackAccessToken" else "videoPlaybackAccessToken"
        return JSONObject().put("data", JSONObject().put(field, access)).toString()
    }

    private fun unusable(action: () -> Unit) {
        try { action(); throw AssertionError("Expected an unusable answer") }
        catch (error: IOException) { assertFalse(error is TwitchPlaybackForbiddenException) }
    }

    private fun rejected(action: () -> Unit) {
        try { action(); throw AssertionError("Expected bounded validation rejection") }
        catch (_: IllegalArgumentException) { /* expected */ }
    }
}
