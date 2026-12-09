package net.fstab.tachiai.presentation

import net.fstab.tachiai.platform.diagnostics.FailureCategory
import net.fstab.tachiai.platform.diagnostics.FailureJournalCodec
import net.fstab.tachiai.platform.diagnostics.FailureRecord
import net.fstab.tachiai.platform.diagnostics.FailureRelation
import net.fstab.tachiai.platform.diagnostics.FailureSlot
import net.fstab.tachiai.platform.diagnostics.FailureStage
import net.fstab.tachiai.platform.diagnostics.FailureThread
import net.fstab.tachiai.platform.diagnostics.SafeFailure
import net.fstab.tachiai.platform.diagnostics.safeFailure
import net.fstab.tachiai.platform.diagnostics.startup
import net.fstab.tachiai.platform.network.ProviderStartupFailure
import net.fstab.tachiai.platform.network.ProviderStartupFailure.*
import net.fstab.tachiai.platform.network.ProviderStartupRejection
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportFailure
import org.junit.Assert.*
import org.junit.Test

// A provider startup refusal keeps its own existing message; only a route
// that failed names the route (user decision 2026-12-02).
class ProviderStartupFeedFailureTest {
    private val tokyo = SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, "00000000-0000-0000-0000-000000000001", "Tokyo 1")
    private fun rejection(reason: ProviderStartupFailure) = ProviderStartupRejection(reason)

    @Test fun `every startup reason maps to an existing feed reason or the route failure`() {
        val twitch = mapOf(
            TRANSPORT to null, CONFIGURATION_UNAVAILABLE to null, CHOICE_REQUIRED to null,
            AUTHENTICATION to PrototypeFailureReason.CATALOG_CONNECTION_REQUIRED,
            ENTITLEMENT to null, DRM to PrototypeFailureReason.LICENSE_FAILED,
            TLS to PrototypeFailureReason.NETWORK_SECURITY_FAILED, REGION to null,
            HTTP to PrototypeFailureReason.CATALOG_UNAVAILABLE, RATE_LIMITED to PrototypeFailureReason.CATALOG_RATE_LIMITED,
            MALFORMED to PrototypeFailureReason.CATALOG_UNAVAILABLE, UNKNOWN to PrototypeFailureReason.CATALOG_UNAVAILABLE,
            CANCELLED to null, DEADLINE to PrototypeFailureReason.PREPARATION_TIMEOUT, REVOKED to null,
            CLEANUP_UNCONFIRMED to PrototypeFailureReason.CLEANUP_FAILED)
        val abema = twitch + mapOf(
            AUTHENTICATION to PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE,
            HTTP to PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE, UNKNOWN to PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE,
            MALFORMED to PrototypeFailureReason.PREPARATION_FAILED, RATE_LIMITED to null)
        assertEquals(ProviderStartupFailure.entries.toSet(), twitch.keys)
        for ((service, expected) in listOf(PrototypeService.TWITCH to twitch, PrototypeService.ABEMA to abema))
            for (reason in ProviderStartupFailure.entries)
                assertEquals("$service $reason", expected[reason], providerStartupFailureReason(service, rejection(reason)))
    }

    @Test fun `a refused System-network Twitch startup does not blame the network`() {
        val refused = providerStartupFeedFailure(PrototypeService.TWITCH, rejection(AUTHENTICATION), SourceRouteChoice.system)
        assertEquals(PrototypeFailureReason.CATALOG_CONNECTION_REQUIRED, refused.reason)
        assertEquals("Connect or reconnect the Twitch account in Providers.", refused.viewerMessage)
        assertTrue(refused.routes.isEmpty())
        assertEquals(rejection(AUTHENTICATION), refused.startup)
        val account = providerStartupFeedFailure(PrototypeService.ABEMA, rejection(AUTHENTICATION), tokyo)
        assertEquals(PrototypeFeedFailure(PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE).message, account.viewerMessage)
        // No route session remains to retry on, as for the route failure before.
        for (failure in listOf(refused, account)) assertNull(failure.recoveryAction())
    }

    @Test fun `a route that could not reach the provider is still named`() {
        val transport = ProviderStartupRejection(TRANSPORT, ProviderTransportEvidence(ProviderTransportFailure.CONNECT))
        assertEquals("The System network connection could not be prepared.",
            providerStartupFeedFailure(PrototypeService.TWITCH, transport, SourceRouteChoice.system).viewerMessage)
        assertEquals("The route Tokyo 1 could not be prepared. Tachiai doesn't fall back to the System network.",
            providerStartupFeedFailure(PrototypeService.ABEMA, rejection(CONFIGURATION_UNAVAILABLE), tokyo).viewerMessage)
        assertEquals(transport, providerStartupFeedFailure(PrototypeService.TWITCH, transport, tokyo).startup)
        // A failure outside the provider startup, such as creating the route session.
        val unknown = providerStartupFeedFailure(PrototypeService.TWITCH, null, tokyo)
        assertEquals(routeFailedFeed(tokyo), unknown)
        assertNull(unknown.startup)
    }

    @Test fun `the journal records the startup reason and its transport category without names`() {
        val transport = ProviderStartupRejection(TRANSPORT, ProviderTransportEvidence(ProviderTransportFailure.DNS))
        assertEquals(safeFailure(FailureCategory.STARTUP_TRANSPORT, listOf(FailureCategory.TRANSPORT_DNS)),
            SafeFailure.startup(transport))
        assertEquals(safeFailure(FailureCategory.STARTUP_AUTHENTICATION), SafeFailure.startup(rejection(AUTHENTICATION)))
        for (reason in ProviderStartupFailure.entries)
            assertEquals("STARTUP_${reason.name}", SafeFailure.startup(rejection(reason)).category.name)
        val failure = providerStartupFeedFailure(PrototypeService.TWITCH, transport, tokyo)
        val record = FailureRecord(100_000, "1".repeat(32), "1".repeat(32), "2".repeat(32),
            FailureStage.FEED_FAILURE, FailureSlot.B, FailureRelation.FIRST, 1, FailureThread.MAIN,
            SafeFailure.startup(checkNotNull(failure.startup)), failure.reason)
        val bytes = FailureJournalCodec.encode(listOf(record))
        assertEquals(listOf(record), FailureJournalCodec.decode(bytes))
        val line = bytes.toString(Charsets.US_ASCII)
        assertTrue(line.contains("FEED_FAILURE\tB\t") && line.contains("STARTUP_TRANSPORT\tTRANSPORT_DNS\t\tROUTE_FAILED"))
        assertFalse(line.contains("Tokyo"))
    }
}
