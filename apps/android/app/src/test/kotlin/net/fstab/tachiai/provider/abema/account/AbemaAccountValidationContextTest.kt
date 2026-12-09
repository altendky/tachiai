package net.fstab.tachiai.provider.abema.account

import org.junit.Assert.*
import org.junit.Test

class AbemaAccountValidationContextTest {
    @Test fun onlyTwoPrivateFieldsAreHeldWithTheCapturedOriginalDeadline() {
        val context = abemaAccountValidationContext("fixture-guest", "PRIVATE_BEARER", 46_000, 1_001)
        assertEquals("fixture-guest", context.guestId); assertEquals("PRIVATE_BEARER", context.guestBearer)
        assertEquals(46_000L, context.deadlineElapsedMs)
        assertFalse(context.toString().contains("fixture-guest")); assertFalse(context.toString().contains("PRIVATE"))
    }
    @Test fun expiredNegativeOrExtendedDeadlineCannotAdoptTheContext() {
        for ((deadline, now) in listOf(46_000L to 46_000L, 46_001L to 1_000L, 46_000L to -1L,
            Long.MAX_VALUE to 1_000L, -1L to 1_000L)) {
            try { abemaAccountValidationContext("guest", "PRIVATE", deadline, now); fail() } catch (error: AbemaAccountException) {
                assertEquals(AbemaAccountFailure.EXPIRED, error.category); assertNull(error.cause)
            }
        }
    }
    @Test fun privateValueBoundsRefuseClosed() {
        for ((id, bearer) in listOf("guest" to "", "guest" to "A".repeat(8193), "A".repeat(257) to "PRIVATE",
            "gu est" to "PRIVATE", "guest" to "PRIVATE\nSECRET", "guest" to "PRIVATE SECRET")) {
            try { abemaAccountValidationContext(id, bearer, 46_000, 1_001); fail() } catch (error: AbemaAccountException) {
                assertEquals(AbemaAccountFailure.REFUSED, error.category)
                assertNull(error.cause); assertFalse(error.toString().contains("PRIVATE"))
            }
        }
        val context = abemaAccountValidationContext("guest", "\\".repeat(8192), 46_000, 1_001)
        assertEquals(8192, context.guestBearer.length)
    }
}
