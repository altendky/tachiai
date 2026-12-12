package net.fstab.tachiai.provider.abema

import java.net.URI
import org.junit.Assert.*
import org.junit.Test

class AbemaHistoricalNativePlaybackTest {
    private val source = "https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd"
    private fun metadata(uri: String = source) =
        "{\"channels\":[{\"id\":\"abema-news\",\"playback\":{\"dash\":\"$uri\"}}]}"

    @Test fun selectsOnlyTheAdvertisedNewsDashUri() {
        assertEquals(URI(source), parseAbemaNewsNativeUri(metadata()))
        assertNull(parseAbemaNewsNativeUri("{\"channels\":[]}"))
        assertNull(parseAbemaNewsNativeUri("{}"))
        assertNull(parseAbemaNewsNativeUri(metadata().replace("abema-news\",", "other\",")))
        assertNull(parseAbemaNewsNativeUri(metadata().replace("]}", "," + metadata().substringAfter("[") )))
    }

    @Test fun refusesOtherChannelsForeignHostsCredentialsRedirectsAndEncodedPaths() {
        for (uri in listOf(source.replace("https:", "http:"), source.replace("abema-news", "other"),
            source.replace("linear-abematv.akamaized.net", "evil.invalid"), "$source?token=fixture",
            "$source#fixture", source.replace("https://", "https://user@"),
            source.replace("/manifest", "/../manifest"), source.replace("/manifest", "/%2e%2e/manifest"),
            source.replace(".mpd", ".m3u8"))) {
            assertNull(uri, parseAbemaNewsNativeUri(metadata(uri)))
        }
    }

    @Test fun permitsOnlyUnchangedSameNewsRootMediaWithoutAPort() {
        assertTrue(allowedAbemaNewsMediaUri(URI(source.replace("manifest.mpd", "video/123/init.mp4"))))
        // No explicit port, not even :443 (the shared core's media rule).
        assertFalse(allowedAbemaNewsMediaUri(URI(source.replace(".net/", ".net:443/"))))
        assertFalse(allowedAbemaNewsMediaUri(URI(source.replace(".net/", ".net:/"))))
        assertFalse(allowedAbemaNewsMediaUri(URI(source.replace(".net/", ".net:444/"))))
        assertFalse(allowedAbemaNewsMediaUri(URI(source.replace("abema-news/", "abema-news-extra/"))))
    }

    @Test fun denialDiagnosticsAreClosedCategoriesAndDoNotBroadenPolicy() {
        val cases = mapOf(
            source to AbemaNewsMediaUriPolicy.ALLOWED,
            source.replace("https:", "http:") to AbemaNewsMediaUriPolicy.AUTHORITY,
            source.replace("https://", "https://user@") to AbemaNewsMediaUriPolicy.USER_INFO,
            "$source#fixture" to AbemaNewsMediaUriPolicy.FRAGMENT,
            "$source?fixture=1" to AbemaNewsMediaUriPolicy.QUERY,
            source.replace("abema-news", "other") to AbemaNewsMediaUriPolicy.CHANNEL_ROOT,
            source.replace("/manifest", "/../manifest") to AbemaNewsMediaUriPolicy.PATH,
            "https://linear-abematv.akamaized.net" to AbemaNewsMediaUriPolicy.CHANNEL_ROOT,
        )
        for ((uri, reason) in cases) {
            assertEquals(reason, abemaNewsMediaUriPolicy(URI(uri)))
            assertEquals(reason == AbemaNewsMediaUriPolicy.ALLOWED, allowedAbemaNewsMediaUri(URI(uri)))
        }
        assertEquals(AbemaNewsMediaUriPolicy.QUERY, abemaNewsCdnUriPolicy(URI("https://linear-abematv.akamaized.net/manifest.mpd?fixture=1")))
        // The exact historical host only, not the approved CDN family.
        assertEquals(AbemaNewsMediaUriPolicy.AUTHORITY,
            abemaNewsMediaUriPolicy(URI(source.replace("linear-abematv", "other-abematv"))))
    }

    @Test fun historicalReplayStaysOnItsExactHostAndEpisode() {
        val route = "/program/$HISTORICAL_ABEMA_REPLAY_EPISODE/manifest.mpd?t=synthetic&enc=clear"
        val historical = URI("https://ds-vod-abematv.akamaized.net$route")
        val broadened = URI("https://vod-abematv.akamaized.net$route")
        assertEquals(AbemaReplayUriPolicy.ALLOWED, historicalAbemaReplaySourcePolicy(historical))
        assertEquals(AbemaReplayUriPolicy.AUTHORITY, historicalAbemaReplaySourcePolicy(broadened))
        assertEquals(AbemaReplayUriPolicy.ALLOWED, abemaReplaySelectedSourcePolicy(broadened, HISTORICAL_ABEMA_REPLAY_EPISODE))
        assertEquals(AbemaReplayUriPolicy.SOURCE_ROUTE,
            historicalAbemaReplaySourcePolicy(URI(historical.toString().replace(HISTORICAL_ABEMA_REPLAY_EPISODE, "other-program"))))
        assertEquals(AbemaReplayUriPolicy.USER_INFO,
            historicalAbemaReplaySourcePolicy(URI(historical.toString().replace("https://", "https://user@"))))
    }
}
