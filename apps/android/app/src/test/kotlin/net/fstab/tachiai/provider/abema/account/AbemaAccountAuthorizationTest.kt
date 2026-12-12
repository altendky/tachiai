package net.fstab.tachiai.provider.abema.account

import java.util.Base64
import org.junit.Assert.*
import org.junit.Test

internal fun fixtureAccountToken(id: String = "intended-account", expiry: String = "2000") = "e30." +
    Base64.getUrlEncoder().withoutPadding().encodeToString("{\"sub\":\"$id\",\"exp\":$expiry}".toByteArray()) + ".c2ln"

class AbemaAccountAuthorizationTest {
    @Test fun playbackDeviceComesFromSameAcceptedBearerWithoutChangingCatalogAcceptance() {
        fun token(dev: String) = "e30." + Base64.getUrlEncoder().withoutPadding().encodeToString(
            "{\"sub\":\"intended-account\",\"exp\":2000,\"dev\":$dev}".toByteArray()) + ".c2ln"
        val grant = decodedAbemaGrant(token("\"fixture-device\""), "intended-account", 1000000)
        assertEquals("fixture-device", abemaPlaybackDeviceId(grant, 1000000))
        assertFalse(grant.toString().contains("fixture"))
        val withoutDevice = decodedAbemaGrant(fixtureAccountToken(), "intended-account", 1000000)
        assertThrows(AbemaAccountException::class.java) { abemaPlaybackDeviceId(withoutDevice, 1000000) }
        for (device in listOf("null", "1", "true", "{}", "[]", "\"\"", "\" fixture\"", "\"fixture\\n\"",
            "\"fixture\\u200e\"", "\"${"a".repeat(257)}\"")) {
            val value = decodedAbemaGrant(token(device), "intended-account", 1000000)
            assertThrows(AbemaAccountException::class.java) { abemaPlaybackDeviceId(value, 1000000) }
        }
        assertThrows(AbemaAccountException::class.java) { abemaPlaybackDeviceId(grant, 2000000) }
        assertThrows(AbemaAccountException::class.java) { abemaPlaybackDeviceId(
            AbemaAccountGrant(grant.userId, grant.bearer, grant.expiresAtMs + 1), 1000000) }
    }
    @Test fun emailCandidateRequiresExactTrustedGetAndOneMatchingBearerWithFutureExpiry() {
        val url = "https://api.p-c3-e.abema-tv.com/v1/users/intended-account/email"
        val token = fixtureAccountToken()
        for (name in listOf("Authorization", "authorization", "AUTHORIZATION")) {
            val grant = parseAbemaEmailCandidate(url, "GET", mapOf(name to "bEaReR $token"), 1000000)!!
            assertEquals("intended-account", grant.userId); assertEquals(token, grant.bearer)
            assertEquals(2000000, grant.expiresAtMs)
        }
        for (invalid in listOf(url.replace("https:", "http:"), url.replace("api.p-c3-e.abema-tv.com", "abema.tv"),
            url.replace(".com/", ".com:443/"), url.replace("https://", "https://user@"),
            url.replace("intended-account", "%69ntended-account"), url.replace("/email", "/email/"),
            url + "?query", url + "#fragment", url.replace(".com", ".com.evil.invalid"), url.replace("api.", "API.")))
            assertNull(parseAbemaEmailCandidate(invalid, "GET", mapOf("Authorization" to "Bearer $token"), 1000000))
        for (method in listOf("POST", "get", "HEAD"))
            assertNull(parseAbemaEmailCandidate(url, method, mapOf("Authorization" to "Bearer $token"), 1000000))
        for (headers in listOf(emptyMap(), mapOf("Authorization" to "Basic $token"),
            mapOf("Authorization" to "Bearer $token", "authorization" to "Bearer $token"),
            mapOf("Authorization" to "Bearer  $token"), mapOf("Authorization" to "Bearer $token\r\n"),
            mapOf("Authorization" to "Bearer ${fixtureAccountToken("other")}"),
            mapOf("Authorization" to "Bearer ${fixtureAccountToken(expiry = "1000")}"),
            mapOf("Authorization" to "Bearer ${fixtureAccountToken(expiry = "9223372036854775807")}")))
            assertNull(parseAbemaEmailCandidate(url, "GET", headers, 1000000))
        assertNull(parseAbemaEmailCandidate(url, "GET", mapOf("Authorization" to "Bearer $token"), -1))
    }
    @Test fun emailRegistrationProjectsOnlyBoundedStatusWithoutRequiringALegacyPassword() {
        for (body in listOf("""{"email":"fixture@example.test","hasPassword":false}""",
            """{"email":"fixture@example.test","hasPassword":true}""", """{"email":"fixture@example.test"}"""))
            assertEquals(AbemaAccountEmailResult.REGISTERED, abemaAccountEmailResult(200, body))
        for (body in listOf("""{"email":null,"hasPassword":false}""", """{"email":""}"""))
            assertEquals(AbemaAccountEmailResult.UNREGISTERED, abemaAccountEmailResult(200, body))
        for (body in listOf("{}", """{"email":1}""", """{"email":"fixture@example.test","hasPassword":null}""",
            """{"email":"fixture@example.test","hasPassword":"false"}""", """{"email":" fixture@example.test"}""",
            """{"email":"fixture\u200e@example.test"}""", """{"email":"fixture@example.test","other":1}""",
            """{"email":"fixture@example.test","email":"other@example.test"}""",
            """{"email":"fixture\ud800@example.test"}""", """{"email":"fixture@example.test"}{}""",
            "{\"email\":\"${"x".repeat(321)}\"}", " ".repeat(65537)))
            assertEquals(AbemaAccountEmailResult.INCONCLUSIVE, abemaAccountEmailResult(200, body))
    }
    @Test fun internalProviderIdentitiesRemainExactAndSeparateFromEmailSignIn() {
        for (id in listOf("A", "fixture-account_123", "a".repeat(256))) {
            assertTrue(accountId(id)); assertFalse(accountId(" $id "))
        }
        for (invalid in listOf("", " \t\r\n", "invalid account", "fixture/account", "fixture@example.test",
            "fixture.account", "fixture\u200e", "ｆｉｘｔｕｒｅ", "a".repeat(257)))
            assertFalse(accountId(invalid))
        assertThrows(AbemaAccountException::class.java) { parseAbemaAccountProfile("""{"profile":{"userId":" fixture-account "}}""") }
    }
    @Test fun fullJsonValidationRejectsIgnoredDuplicatesBadUnicodeAndNesting() {
        for (body in listOf("{\"profile\":{\"userId\":\"good\"},\"ignored\":{\"x\":1,\"x\":2}}",
            "{\"profile\":{\"userId\":\"good\"},\"ignored\":\"\\ud800\"}",
            "{\"profile\":{\"userId\":\"good\"}} trailing", "{profile:{userId:'good'}}",
            "{\"profile\":{\"userId\":\"good\"},\"ignored\":" + "[".repeat(18) + "0" + "]".repeat(18) + "}")) {
            try { parseAbemaAccountProfile(body); fail() } catch (_: AbemaAccountException) { }
        }
        assertEquals("good", parseAbemaAccountProfile("{\"profile\":{\"userId\":\"good\",\"name\":\"discard\"},\"other\":[]}"))
    }
    @Test fun challengeBodyHasExactTypedWireBindingAndDestinationIsCanonical() {
        val tokenBody = "{\"client_id\":\"guest\",\"device_code\":\"private-code\",\"grant_type\":\"urn:ietf:params:oauth:grant-type:device_code\",\"device_type\":3}"
        assertTrue(validAbemaTokenBody(tokenBody, "guest", "private-code"))
        for (body in listOf(tokenBody.replace("\"device_type\":3", "\"device_type\":\"3\""),
            tokenBody.replace("\"client_id\":\"guest\"", "\"client_id\":\"other\""), tokenBody + "{}"))
            assertFalse(validAbemaTokenBody(body, "guest", "private-code"))
        for (uri in listOf("http://abema.tv/a", "https://abema.tv:443/a", "https://ABEMA.tv/a", "https://abema.tv/a#x",
            "https://abema.tv/%2e%2e/a", "https://abema.tv/a?x=%ff", "https://abema.tv/a?x=%F3%A0%80%81", "https://u@abema.tv/a"))
            assertFalse(uri, validAbemaVerificationUri(uri))
        assertTrue(validAbemaVerificationUri("https://abema.tv/account/transfer?code=private-code"))
    }
}
