package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.provider.catalog.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

// The My List rules are the shared core's (conformance/provider/abema); these
// tests cover Android's use of it.
class AbemaMyListProjectionTest {
    @Test fun typedJoinsPreserveReferenceOrderExactIdentityAndNoPlaybackClaims() {
        val page = parseAbemaMyListResponse("""{
            "mylist":[
                {"contentId":"same","contentType":"CONTENT_TYPE_SERIES"},
                {"contentId":"same","contentType":"CONTENT_TYPE_PROGRAM"},
                {"contentId":"slot-1","contentType":"CONTENT_TYPE_SLOT","slotGroupId":"group-1","slotIds":["slot-1"]},
                {"contentId":"group-1","contentType":"CONTENT_TYPE_SLOT_GROUP"},
                {"contentId":"event-1","contentType":"CONTENT_TYPE_LIVE_EVENT"}
            ],"dataSet":{
                "programs":[{"id":"same","title":"Episode","terms":[],"mediaStatus":{"unknown":true}}],
                "series":[{"id":"same","title":"Series"}],
                "slots":[{"id":"slot-1","title":"Future slot","channelId":"sumo","startAt":9999999999}],
                "slotGroups":[{"id":"group-1","title":"Group"}],
                "liveEvents":[{"id":"event-1","title":"Event","alias":"different-alias","realTime":{"startAt":9999999999}}]
            },"paging":{"next":"opaque+/=continuation"},"position":12345
        }""")
        assertEquals(listOf("series", "episode", "slot", "slot_group", "live_event"), page.entries.map { it.resource.kind })
        assertEquals(listOf("same", "same", "sumo/slot-1", "group-1", "event-1"), page.entries.map { it.resource.identity })
        assertEquals(listOf(CatalogIntent.COLLECTION, CatalogIntent.VIDEO, CatalogIntent.BROADCAST,
            CatalogIntent.COLLECTION, CatalogIntent.BROADCAST), page.entries.map { it.resource.intent })
        assertTrue(page.entries.all { it.availability == CatalogAvailability.UNKNOWN && it.scheduledStartEpochMs == null })
        assertEquals("opaque+/=continuation", page.providerNext)
        assertFalse(page.toString().contains("continuation"))
    }

    @Test fun refusalsKeepOnlyTheirClosedCategory() {
        assertEquals(AbemaCollectionFailure.INVALID_RESPONSE, rejected("""{"dataSet":{}}"""))
        assertEquals(AbemaCollectionFailure.INVALID_RESPONSE,
            rejected(fixture().put("dataSet", JSONObject().put("series", JSONArray())).toString()))
        assertEquals(AbemaCollectionFailure.RESPONSE_LIMIT, rejected(fixture().put("mylist", JSONArray(List(21) {
            JSONObject().put("contentId", "one").put("contentType", "CONTENT_TYPE_PROGRAM") })).toString()))
        assertEquals(AbemaCollectionFailure.RESPONSE_LIMIT,
            rejected("""{"mylist":[],"ignored":${"[".repeat(33)}${"]".repeat(33)}}"""))
        // A string the core cannot receive is malformed, not a crash.
        assertEquals(AbemaCollectionFailure.INVALID_RESPONSE, rejected("{\"mylist\":[],\"x\":\"\ud800\"}"))
    }

    @Test fun sharedChecksRefuseStringsTheCoreCannotReceive() {
        assertTrue(safeMyListTitle("Episode")); assertFalse(safeMyListTitle("bad\ud800"))
        assertTrue(validAbemaCollectionContinuation("next")); assertFalse(validAbemaCollectionContinuation("next\udc00"))
        checkAbemaCollectionJson("""{"modules":[]}""")
        assertEquals(AbemaCollectionFailure.INVALID_RESPONSE, assertThrows(AbemaCollectionException::class.java) {
            checkAbemaCollectionJson("""{"a":1,"a":2}""") }.category)
        assertEquals(AbemaCollectionFailure.RESPONSE_LIMIT, assertThrows(AbemaCollectionException::class.java) {
            checkAbemaCollectionJson("[".repeat(34) + "]".repeat(34)) }.category)
        assertEquals(AbemaCollectionFailure.INVALID_RESPONSE, assertThrows(AbemaCollectionException::class.java) {
            checkAbemaCollectionJson("\"\ud800\"") }.category)
    }

    @Test fun continuationAndTransportRequestAreBoundedFixedReadOnlyAndRedacted() {
        val root = fixture().put("paging", JSONObject().put("next", "next+/=&limit=100"))
        val page = parseAbemaMyListResponse(root.toString())
        val uri = abemaMyListRequestUri(page.providerNext)
        assertEquals("https", uri.scheme); assertEquals("api.p-c3-e.abema-tv.com", uri.host)
        assertEquals("/v1/mylist", uri.path)
        assertEquals("limit=20&order=updated_at_desc&withDataSet=true&include=liveEvent&next=next%2B%2F%3D%26limit%3D100", uri.rawQuery)
        listOf("\n", "x".repeat(2049), "next\u200b").forEach {
            rejected(fixture().put("paging", JSONObject().put("next", it)).toString())
        }
        assertEquals("AbemaMyListResponse(redacted)", AbemaMyListResponse(200, page).toString())
        try { AbemaMyListResponse(401, page); fail("Non-200 metadata must be rejected") } catch (_: IllegalArgumentException) { }
    }

    private fun fixture() = JSONObject().put("mylist", JSONArray().put(JSONObject()
        .put("contentId", "one").put("contentType", "CONTENT_TYPE_PROGRAM")))
        .put("dataSet", JSONObject().put("programs", JSONArray().put(JSONObject().put("id", "one").put("title", "Episode"))))
    private fun rejected(body: String): AbemaCollectionFailure {
        try { parseAbemaMyListResponse(body); fail("Malformed projection must fail closed") }
        catch (error: AbemaCollectionException) {
            assertNull(error.cause)
            assertEquals(error.category.name, error.message)
            return error.category
        }
        error("Unreachable")
    }
}
