package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.CatalogAvailability
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.CatalogResource
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

// The channel list rules are the shared core's (conformance/provider/abema);
// these tests cover Android's use of it.
class AbemaChannelMetadataTest {
    private fun channel(id: Any? = "sumo", name: Any? = "相撲") = JSONObject()
        .put("id", id ?: JSONObject.NULL).put("name", name ?: JSONObject.NULL)
    private fun body(vararg channels: Any?) = JSONObject().put("channels", JSONArray(channels.toList())).toString()
    private fun failure(input: String, category: AbemaChannelFailure = AbemaChannelFailure.INVALID_RESPONSE) {
        val error = assertThrows(AbemaChannelException::class.java) { parseAbemaChannelResponse(input) }
        assertEquals(category, error.category)
        assertEquals(category.name, error.message)
        assertNull(error.cause)
        assertEquals(0, error.suppressed.size)
        assertEquals(0, error.stackTrace.size)
    }

    @Test fun identityAndNameAreTheOnlyRetainedFieldsRegardlessOfPlaybackClaims() {
        val row = channel().put("viewingOpened", true)
            .put("status", JSONObject().put("drm", true))
            .put("playback", JSONObject().put("dash", "https://private.example.test/PRIVATE_SENTINEL"))
            .put("broadcastRegionPolicy", "PRIVATE_SENTINEL")
        val entries = parseAbemaChannelResponse(body(row))
        val entry = entries.single()
        assertEquals(CatalogResource(ProviderId("abema"), "channel", "sumo", CatalogIntent.CHANNEL), entry.resource)
        assertEquals("相撲", entry.title)
        assertEquals(CatalogAvailability.UNKNOWN, entry.availability)
        assertNull(entry.scheduledStartEpochMs)
        assertFalse(entries.toString().contains("PRIVATE_SENTINEL"))
        assertFalse(AbemaChannelResponse(200, entries).toString().contains("sumo"))
        assertThrows(UnsupportedOperationException::class.java) { (entries as MutableList<*>).clear() }
    }

    @Test fun refusalsKeepOnlyTheirClosedCategory() {
        failure(body(channel(id = "sumo?token=PRIVATE_SENTINEL")))
        failure("""{"channels":[],"channels":[]}""")
        failure(body(*Array(501) { channel("channel$it") }), AbemaChannelFailure.RESPONSE_LIMIT)
        failure("""{"channels":[],"ignored":"${"a".repeat(512 * 1024)}"}""", AbemaChannelFailure.RESPONSE_LIMIT)
        // A string the core cannot receive is malformed, not a crash.
        failure("{\"channels\":[],\"extra\":\"\ud800\"}")
    }

    @Test fun responseCopiesCallerListAndRedactsEveryStatus() {
        val entries = parseAbemaChannelResponse(body(channel())).toMutableList()
        val response = AbemaChannelResponse(200, entries)
        entries.clear()
        assertEquals(1, response.entries.size)
        assertThrows(UnsupportedOperationException::class.java) { (response.entries as MutableList<*>).clear() }
        assertEquals("AbemaChannelResponse(redacted)", AbemaChannelResponse(429, retryAtEpochMs = 123).toString())
        assertThrows(IllegalArgumentException::class.java) { AbemaChannelResponse(401, response.entries) }
        assertThrows(IllegalArgumentException::class.java) { AbemaChannelResponse(200, retryAtEpochMs = 123) }
    }
}
