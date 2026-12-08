package net.fstab.tachiai.provider.abema

import org.junit.Assert.*
import org.junit.Test

class AbemaDeviceTokenObservationTest {
    // The page's HTTP category with the shared core's reading of the body (#1300).
    private fun category(http: String = "HTTP_400", schema: String = "FLAT_CODE_MESSAGE_REASON",
        code: String = "AUTHORIZATION_PENDING", reason: String = "ERROR_REASON_UNSPECIFIED") =
        AbemaDeviceTokenObservation.category(http, schema, code, reason)

    @Test fun reviewedVocabularyIsAnObservationIndependentOfHTTPAndExportsOnlyClosedComponents() {
        for (http in listOf("HTTP_400", "HTTP_401", "HTTP_403", "HTTP_404", "HTTP_410", "HTTP_429", "HTTP_4XX", "HTTP_5XX")) {
            assertEquals("TOKEN_OBSERVATION_${http}_FLAT_CODE_MESSAGE_REASON_CODE_AUTHORIZATION_PENDING_REASON_ERROR_REASON_UNSPECIFIED",
                category(http))
        }
        assertNotNull(category(code = "DEVICE_AUTHORIZATION_EXPIRED", reason = "ERROR_REASON_ACCOUNT_DELETED"))
        assertNotNull(category(code = "TOKEN_REVOKED", reason = "ERROR_REASON_LOGGED_OUT"))
        assertNotNull(category(code = "UNRECOGNIZED", reason = "UNRECOGNIZED"))
    }

    @Test fun everyComponentRejectsPrivateTextAndUnknownValues() {
        for (wrong in listOf("PRIVATE_PROVIDER_TEXT", "16", "", "HTTP_418", "authorization_pending")) {
            assertNull(category(http = wrong)); assertNull(category(schema = wrong))
            assertNull(category(code = wrong)); assertNull(category(reason = wrong))
        }
    }

    @Test fun unexpectedSuccessAndUnreadStatusesCannotPretendToHaveReadCodeOrBody() {
        for (http in listOf("HTTP_2XX_UNEXPECTED", "HTTP_3XX", "HTTP_OTHER")) {
            assertNotNull(category(http, "NOT_READ", "NOT_OBSERVED", "NOT_OBSERVED"))
            assertNull(category(http))
            assertNull(category(http, "NOT_READ", "AUTHORIZATION_PENDING", "NOT_OBSERVED"))
            assertNull(category(http, "NOT_READ", "NOT_OBSERVED", "ERROR_REASON_UNSPECIFIED"))
        }
        assertNull(category("HTTP_400", "NOT_READ", "NOT_OBSERVED", "NOT_OBSERVED"))
    }

    @Test fun malformedUnknownAndBoundedRefusalsCannotExportEvenARecognizedCode() {
        for (schema in listOf("UNVERIFIED", "MALFORMED", "INVALID_UTF8", "OVERSIZED")) {
            assertNotNull(category(schema = schema, code = "UNVERIFIED", reason = "UNVERIFIED"))
            assertNull(category(schema = schema, code = "AUTHORIZATION_PENDING", reason = "UNVERIFIED"))
            assertNull(category(schema = schema, code = "UNVERIFIED", reason = "ERROR_REASON_UNSPECIFIED"))
        }
    }

    @Test fun flatFieldPresenceMustAgreeWithAbsentCodeAndReason() {
        for ((schema, code, reason) in listOf(Triple("EMPTY", "ABSENT", "ABSENT"), Triple("FLAT_MESSAGE", "ABSENT", "ABSENT"),
            Triple("FLAT_CODE", "AUTHORIZATION_PENDING", "ABSENT"), Triple("FLAT_REASON", "ABSENT", "ERROR_REASON_LOGGED_OUT"),
            Triple("FLAT_CODE_MESSAGE", "UNRECOGNIZED", "ABSENT"), Triple("FLAT_MESSAGE_REASON", "ABSENT", "UNRECOGNIZED"),
            Triple("FLAT_CODE_REASON", "TOKEN_REVOKED", "ERROR_REASON_UNSPECIFIED"))) {
            assertNotNull(category(schema = schema, code = code, reason = reason))
            assertNull(category(schema = schema, code = if (code == "ABSENT") "AUTHORIZATION_PENDING" else "ABSENT", reason = reason))
            assertNull(category(schema = schema, code = code, reason = if (reason == "ABSENT") "ERROR_REASON_LOGGED_OUT" else "ABSENT"))
        }
    }

    // The core's reading of each body the page returns, and the page's own
    // reasons for one it did not read.
    @Test fun pageRepliesAndRefusalBodiesBecomeOnlyClosedCategories() {
        assertEquals("TOKEN_OBSERVATION_HTTP_400_FLAT_CODE_MESSAGE_REASON_CODE_AUTHORIZATION_PENDING_REASON_ERROR_REASON_UNSPECIFIED",
            abemaDeviceTokenRead("HTTP_400", null, "{\"code\":16,\"message\":\"PRIVATE\",\"reason\":0}"))
        assertEquals("TOKEN_OBSERVATION_HTTP_400_OVERSIZED_CODE_UNVERIFIED_REASON_UNVERIFIED",
            abemaDeviceTokenRead("HTTP_400", null, "{\"message\":\"${"a".repeat(65536)}\"}"))
        assertEquals("TOKEN_OBSERVATION_HTTP_2XX_UNEXPECTED_NOT_READ_CODE_NOT_OBSERVED_REASON_NOT_OBSERVED",
            abemaDeviceTokenRead("HTTP_2XX_UNEXPECTED", "NOT_READ", ""))
        assertNull(abemaDeviceTokenRead("HTTP_2XX_UNEXPECTED", "NOT_READ", "{}"))
        assertNull(abemaDeviceTokenRead("HTTP_2XX_UNEXPECTED", null, "{}"))
        assertNull(abemaDeviceTokenRead("HTTP_400", "PRIVATE", ""))
        assertNull(abemaDeviceTokenRead("HTTP_400", "INVALID_UTF8", "{}"))
        assertEquals("TOKEN_OBSERVATION_HTTP_401_MALFORMED_CODE_UNVERIFIED_REASON_UNVERIFIED",
            abemaDeviceTokenRead("HTTP_401", null, "{\"code\":16}{}"))
    }
}
