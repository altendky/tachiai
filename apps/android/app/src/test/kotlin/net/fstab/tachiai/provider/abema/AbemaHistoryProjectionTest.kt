package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.provider.catalog.*
import org.junit.Assert.*
import org.junit.Test

// The History rules are the shared core's (conformance/provider/abema); these
// tests cover Android's use of it.
class AbemaHistoryProjectionTest {
    private fun page(type: String = "2", id: String = "episode", title: String = "Episode",
        paging: String = "", extra: String = "") =
        """{"histories":[{"type":$type,"sourceId":"$id"}],"dataSet":{"vods":[{"id":"$id","title":"$title"}]},"ignored":null$extra$paging}"""
    private fun rejected(body: String, category: AbemaCollectionFailure = AbemaCollectionFailure.INVALID_RESPONSE) {
        val error = assertThrows(AbemaCollectionException::class.java) { parseAbemaHistoryResponse(body) }
        assertEquals(category, error.category); assertEquals(category.name, error.message)
        assertNull(error.cause); assertEquals(0, error.stackTrace.size)
    }

    @Test fun allNumericAndSymbolicKindsJoinTheirOwnDatasetAndKeepExactParentAndProviderOrder() {
        for ((slot, vod, event) in listOf(Triple("1", "2", "3"), Triple("\"TIMESHIFT\"", "\"VOD\"", "\"LIVE_EVENT\""))) {
            val result = parseAbemaHistoryResponse("""{"histories":[
                {"type":$event,"sourceId":"shared"},{"type":$slot,"sourceId":"shared"},
                {"type":$vod,"sourceId":"shared"},{"type":$event,"sourceId":"shared"}],
                "dataSet":{"timeshifts":[{"id":"shared","channelId":"sumo","title":"Broadcast"}],
                "vods":[{"id":"shared","title":"Replay"}],"liveEvents":[{"id":"shared","title":"Event"}]},
                "paging":{"next":"private-next+/=&"}}""")
            assertEquals(AbemaCollectionKind.HISTORY, result.kind)
            assertEquals(listOf("live_event", "slot", "episode"), result.entries.map { it.resource.kind })
            assertEquals(listOf("shared", "sumo/shared", "shared"), result.entries.map { it.resource.identity })
            assertEquals(listOf(CatalogIntent.BROADCAST, CatalogIntent.BROADCAST, CatalogIntent.VIDEO), result.entries.map { it.resource.intent })
            assertEquals(listOf("Event", "Broadcast", "Replay"), result.entries.map { it.title })
            assertTrue(result.entries.all { it.availability == CatalogAvailability.UNKNOWN && it.scheduledStartEpochMs == null })
            assertEquals("private-next+/=&", result.providerNext)
            assertFalse(result.toString().contains("private-next")); assertFalse(result.toString().contains("Replay"))
        }
    }

    @Test fun refusalsKeepOnlyTheirClosedCategory() {
        rejected("""{"dataSet":{}}""")
        rejected(page(type = "4"))
        rejected(page(type = "\"2\""))
        rejected("""{"histories":[${List(21) { """{"type":2,"sourceId":"ep"}""" }.joinToString(",")}],"dataSet":{"vods":[{"id":"ep","title":"Replay"}]}}""",
            AbemaCollectionFailure.RESPONSE_LIMIT)
    }
}
