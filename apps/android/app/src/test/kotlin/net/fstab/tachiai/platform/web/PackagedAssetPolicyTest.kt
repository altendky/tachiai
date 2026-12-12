package net.fstab.tachiai.platform.web

import java.net.URI
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PackagedAssetPolicyTest {
    @Test
    fun `a packaged page reads only exact synthetic HTTPS paths`() {
        listOf("/assets/twitch/timing.html", "/assets/twitch/timing.js").forEach { path ->
            assertTrue(PackagedAssetPolicy.allows(URI("https://${PackagedAssetPolicy.HOST}$path?channel=test"), true))
        }
        listOf(
            "http://appassets.androidplatform.net/assets/twitch/timing.html",
            "https://appassets.androidplatform.net:444/assets/twitch/timing.html",
            "https://user@appassets.androidplatform.net/assets/twitch/timing.html",
            "https://appassets.androidplatform.net.evil.example/assets/twitch/timing.html",
            "https://appassets.androidplatform.net/assets/twitch/%74iming.html",
        ).forEach { url -> assertFalse(url, PackagedAssetPolicy.allows(URI(url), true)) }
    }

    @Test
    fun `ordinary remote pages cannot read packaged assets`() {
        assertFalse(PackagedAssetPolicy.allows(URI("https://${PackagedAssetPolicy.HOST}/assets/twitch/timing.js"), false))
        assertTrue(PackagedAssetPolicy.allows(URI("https://${PackagedAssetPolicy.HOST}/assets/twitch/timing.html"), true))
    }
}
