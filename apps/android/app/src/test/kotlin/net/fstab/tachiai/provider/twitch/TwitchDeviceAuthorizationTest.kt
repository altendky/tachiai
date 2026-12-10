package net.fstab.tachiai.provider.twitch

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Test

class TwitchDeviceAuthorizationTest {
    private fun challenge(extra: Map<String, Any?> = emptyMap()) = DeviceAuthResponse(200, mapOf(
        "device_code" to "device-secret", "user_code" to "ABCDEFGH", "expires_in" to 60,
        "interval" to 5, "verification_uri" to "https://www.twitch.tv/activate?public=true&device-code=ABCDEFGH",
    ) + extra)

    private fun grant(extra: Map<String, Any?> = emptyMap()) = DeviceAuthResponse(200, mapOf(
        "access_token" to "test-secret", "expires_in" to 14400, "token_type" to "bearer", "scope" to emptyList<String>(),
    ) + extra)

    @Test fun `missing interval defaults to five seconds`() {
        val initial = challenge()
        assertEquals(5000L, parseDeviceChallenge(DeviceAuthResponse(200, initial.fields - "interval")).intervalMs)
    }

    @Test fun `activation URL must be exact safe first-party and bind its user code`() {
        val badUrls = listOf("http://www.twitch.tv/activate", "https://www.twitch.tv.evil.test/activate",
            "https://user@www.twitch.tv/activate", "https://www.twitch.tv:444/activate",
            "https://www.twitch.tv/login", "https://www.twitch.tv/activate#secret",
            "https://www.twitch.tv/activate?device-code=OTHER", "https://www.twitch.tv/activate?public=false",
            "https://www.twitch.tv/activate?public=true&public=true", "https://www.twitch.tv/activate?token=secret",
            "https://www.twitch.tv/activate?device-code=%", "https://www.twitch.tv/activate?")
        badUrls.forEach { uri ->
            assertThrows(InvalidDeviceResponse::class.java) {
                parseDeviceChallenge(challenge(mapOf("verification_uri" to uri)))
            }
        }
        assertEquals("/activate", parseDeviceChallenge(challenge(mapOf(
            "verification_uri" to "https://www.twitch.tv/activate"))).activation.verificationUri.path)
    }

    @Test fun `numeric and string limits reject malformed challenges`() {
        val badFields = listOf(mapOf("expires_in" to 0), mapOf("expires_in" to Long.MAX_VALUE),
            mapOf("expires_in" to 2.5), mapOf("interval" to -1), mapOf("interval" to 301),
            mapOf("device_code" to "x".repeat(2049)), mapOf("user_code" to "bad code"))
        badFields.forEach { assertThrows(InvalidDeviceResponse::class.java) { parseDeviceChallenge(challenge(it)) } }
    }

    @Test fun `sensitive wrappers do not stringify their contents`() {
        val parsed = parseDeviceChallenge(challenge())
        listOf(challenge().toString(), grant().toString(), parsed.toString(), parsed.activation.toString()).forEach {
            assertFalse(it.contains("secret"))
            assertFalse(it.contains("ABCDEFGH"))
            assertTrue(it.contains("redacted"))
        }
    }
}
