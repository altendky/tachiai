package net.fstab.tachiai.provider.abema.account

import java.net.URI
import net.fstab.tachiai.provider.abema.*
import org.junit.Assert.*
import org.junit.Test

class AbemaAccountBootstrapIpcTest {
    private val nonce = "1".repeat(32)
    private val instance = "12345678-1234-1234-1234-123456789abc"
    @Test fun privateStartRequiresExactOwnerNonceInstanceOperationAndBoundOriginalDeadline() {
        val fields = mapOf("nonce" to nonce, "instance" to instance, "proof" to "a".repeat(64), "deadline" to 46000L,
            "operation" to "VALIDATION")
        assertNotNull(AbemaAccountBootstrapIpc.readStart(fields, 1000))
        for (bad in listOf(fields + ("deadline" to 46001L), fields + ("deadline" to 1000L), fields + ("proof" to "private"),
            fields + ("instance" to "other"), fields + ("extra" to "private"), fields - "operation",
            fields + ("operation" to "LINK"), fields + ("operation" to "CONNECTED")))
            assertNull(AbemaAccountBootstrapIpc.readStart(bad, 1000))
        assertNull(AbemaAccountBootstrapIpc.readNonce(mapOf("nonce" to nonce, "extra" to "private")))
        val fake = object : AbemaAccountBootstrap {
            override fun cancel() = Unit
            override fun close() = Unit
        }
        assertNull(fake.prepareValidation())
    }
    @Test fun validationResultRequiresMatchingNonceAndUnextendedOriginalDeadline() {
        val request = AbemaAccountBootstrapIpc.Start(nonce, instance, "a".repeat(64), 46000)
        val fields = mapOf("nonce" to nonce, "outcome" to "VALIDATION_READY", "guestId" to "guest", "guestBearer" to "PRIVATE_BEARER", "deadline" to 46000L)
        val value = AbemaAccountBootstrapIpc.readResult(fields, 1000, request)!!
        assertEquals(46000L, value.validation?.deadlineElapsedMs)
        assertFalse(value.toString().contains("PRIVATE")); assertFalse(value.validation.toString().contains("PRIVATE"))
        for (bad in listOf(fields + ("nonce" to "2".repeat(32)), fields + ("deadline" to 45999L),
            fields + ("deadline" to 46001L), fields + ("extra" to "PRIVATE"), fields + ("clientId" to "guest"),
            fields + ("guestBearer" to "PRIVATE\nSECRET"), fields + ("guestId" to "invalid/id"), fields + ("outcome" to "READY")))
            assertNull(AbemaAccountBootstrapIpc.readResult(bad, 1000, request))
        assertNull(AbemaAccountBootstrapIpc.readResult(fields, 46000, request))
        assertNull(AbemaAccountBootstrapIpc.readResult(fields, -1, request))
        assertNull(AbemaAccountBootstrapIpc.readResult(fields, 999, request))
        val refused = AbemaAccountBootstrapIpc.readResult(mapOf("nonce" to nonce, "outcome" to "REFUSED"), 1000, request)
        assertNotNull(refused); assertNull(refused?.validation)
    }
    @Test fun validationAdmissionHasOneGuestAndBoundProfileOnlyWithNoChallengeTokenOrNavigation() {
        val op = AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION
        val admission = AbemaMetadataRequestAdmission(op)
        val guest = URI(AbemaMetadataRuntimePolicy.GUEST); val profile = URI("https://api.p-c3-e.abema-tv.com/v1/users/guest")
        val options = mapOf("Origin" to "https://abema.tv", "Access-Control-Request-Method" to "GET", "Access-Control-Request-Headers" to "authorization")
        assertFalse(admission.admit(profile, false, "GET")); assertFalse(admission.admit(profile, false, "OPTIONS", options))
        assertTrue(admission.admit(guest, false, "POST")); assertFalse(admission.admit(guest, false, "POST"))
        assertTrue(admission.admit(profile, false, "OPTIONS", options)); assertFalse(admission.admit(profile, false, "OPTIONS", options))
        assertFalse(admission.admit(URI("https://api.p-c3-e.abema-tv.com/v1/users/other"), false, "GET"))
        assertTrue(admission.admit(profile, false, "GET")); assertFalse(admission.admit(profile, false, "GET"))
        for (url in listOf(AbemaMetadataRuntimePolicy.CHALLENGE, AbemaMetadataRuntimePolicy.DEVICE_TOKEN,
            "https://abema.tv/api/auth/accessToken", AbemaMetadataRuntimePolicy.EPISODE))
            for (method in listOf("POST", "GET", "OPTIONS")) assertFalse(admission.admit(URI(url), false, method))
        assertFalse(admission.admit(URI("https://abema.tv/account/transfer"), true, "GET"))
        val csp = AbemaMetadataRuntimePolicy.contentSecurityPolicy(op)
        assertTrue(csp.contains(AbemaMetadataRuntimePolicy.GUEST)); assertTrue(csp.contains("/v1/users/"))
        assertFalse(csp.contains(AbemaMetadataRuntimePolicy.CHALLENGE)); assertFalse(csp.contains(AbemaMetadataRuntimePolicy.DEVICE_TOKEN))
    }
}
