package net.fstab.tachiai.provider.abema

import java.util.concurrent.Executor
import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.abemaRequestUrl
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AbemaMetadataRuntimeCoordinatorTest {
    private val id = "12345678-1234-1234-1234-123456789abc"
    private val proof = "a".repeat(64)
    private val nonce = "1".repeat(32)
    private class Work : Executor {
        val pending = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) { pending.addLast(command) }
        fun one(): Boolean = pending.removeFirstOrNull()?.let { it.run(); true } ?: false
    }
    private class Main : AbemaMetadataRuntimeMain {
        var now = 1_000L
        private class Task(val token: Any, val at: Long, val action: () -> Unit)
        private val pending = mutableListOf<Task>()
        override fun checkThread() = Unit
        override fun post(token: Any, action: () -> Unit) { pending += Task(token, now, action) }
        override fun delay(token: Any, millis: Long, action: () -> Unit) { pending += Task(token, now + millis, action) }
        override fun remove(token: Any) { pending.removeAll { it.token === token } }
        fun one(): Boolean {
            val task = pending.firstOrNull { it.at <= now } ?: return false
            pending.remove(task); task.action(); return true
        }
    }
    private inner class Fixture(private val operation: AbemaMetadataRuntimeOperation = AbemaMetadataRuntimeOperation.FETCH_EPISODE) {
        val main = Main(); val worker = Work(); val cleanup = Work()
        val events = mutableListOf<String>()
        val results = mutableListOf<AbemaMetadataRuntimeResult>()
        var foreground = true
        var matching = true
        var ownerProof = proof
        var requestedOwnerProof: String? = proof
        var readExpectedProof: String? = null
        var destroy: () -> Boolean = { true }
        var holdStatus = false
        var holdClear = false
        var onClear: () -> Unit = {}
        var onClose: () -> Unit = {}
        var accessCurrent = true
        var onProjection: () -> Unit = {}
        var clearCallback: (() -> Unit)? = null
        var reads = 0
        var metadataTitle = "Exact episode"
        var seriesParent = "series-A"
        // Provider answers the page fetches for Kotlin (#1300), by request.
        var seriesBody: String? = null
        var slotRequest = AbemaSlotRequest("channel-A", "slot-A")
        var scheduleRequest = AbemaScheduleRequest()
        var slotBody: String? = null
        var scheduleBody: String? = null
        var searchRequest = AbemaSearchRequest("Public query")
        var searchBody: String? = null
        var replayRequest = AbemaReplayLengthRequest(listOf(AbemaSlotRequest("sumo", "slot-A"), AbemaSlotRequest("sumo", "slot-B")))
        var replayAnswers = mutableMapOf<String, String?>()
        var chunk = 64
        var onFetch: (String) -> Unit = {}
        var completion = "true"
        val fetched = mutableListOf<String>()
        var statusState: String? = null
        var statusFailure = "NONE"
        var statusOverride: JSONObject? = null
        // The guest chain's answers and the request bodies the page builds (#1300).
        var guestBody = "{\"user_id\":\"guest\",\"access_token\":\"PRIVATE_BEARER\"}"
        var profileBody = "{\"profile\":{\"userId\":\"guest\"}}"
        var binding = "true"
        var challengeRequest: String? = null
        var challengeBody = "{\"device_code\":\"PRIVATE_CODE\",\"user_code\":\"PRIVATE_USER\"," +
            "\"verification_uri\":\"https://abema.tv/account/transfer\"," +
            "\"verification_uri_complete\":\"https://abema.tv/account/transfer?code=PRIVATE_USER\",\"expires_in\":300}"
        var tokenRequest: String? = null
        var tokenReply = JSONObject().put("http", "HTTP_400")
        var tokenBody = "{\"code\":16,\"message\":\"PRIVATE_MESSAGE\",\"reason\":0}"
        var holdComplete = false
        val views = mutableListOf<View>()
        inner class View(val request: AbemaMetadataRuntimeRequest,
            val currentView: (AbemaMetadataRuntimeView) -> Boolean,
            val failed: (AbemaMetadataRuntimeView, String) -> Unit) : AbemaMetadataRuntimeView {
            var statusCallback: ((String?) -> Unit)? = null
            var completeCallback: ((String?) -> Unit)? = null
            override fun open() { events += "open" }
            override fun status(callback: (String?) -> Unit) {
                if (holdStatus) statusCallback = callback
                else callback(statusValue())
            }
            // Kotlin drives every operation's requests (#1300).
            fun statusValue(): String = JSONObject.quote((statusOverride ?: JSONObject().put("state", statusState ?: "READY")
                .put("failure", statusFailure)).toString())
            private val bodies = mutableMapOf<Int, String?>()
            private val replies = mutableMapOf<Int, JSONObject>()
            private fun hold(event: String, text: String?, reply: JSONObject = JSONObject(), callback: (String?) -> Unit) {
                events += event
                val handle = bodies.size + 1
                bodies[handle] = text; replies[handle] = reply
                callback(handle.toString())
            }
            override fun guest(callback: (String?) -> Unit) = hold("guest", guestBody, callback = callback)
            override fun bind(userId: String, bearer: String, callback: (String?) -> Unit) {
                events += "bind"; assertEquals("guest", userId); assertEquals("PRIVATE_BEARER", bearer); callback(binding)
            }
            override fun challengeBody(clientId: String, callback: (String?) -> Unit) {
                events += "challenge-body"
                callback(JSONObject.quote(challengeRequest ?: JSONObject().put("client_id", clientId).toString()))
            }
            override fun challenge(callback: (String?) -> Unit) = hold("challenge", challengeBody, callback = callback)
            override fun tokenBody(deviceCode: String, expiresIn: Long, callback: (String?) -> Unit) {
                events += "token-body"; assertEquals(300L, expiresIn)
                callback(JSONObject.quote(tokenRequest ?: JSONObject().put("client_id", "guest").put("device_code", deviceCode)
                    .put("grant_type", "urn:ietf:params:oauth:grant-type:device_code").put("device_type", 3).toString()))
            }
            override fun deviceToken(callback: (String?) -> Unit) = hold("token", tokenBody, tokenReply, callback)
            // A replay answer given as null is a refused request.
            private fun replayed(key: String, default: () -> String) = if (key in replayAnswers) replayAnswers[key] else default()
            private fun answer(url: String): String? = when {
                url.contains("/v1/users/") -> profileBody
                url.contains("/v1/video/programs/") ->JSONObject().put("id", request.episodeId ?: AbemaMetadataRuntimePolicy.EPISODE_ID)
                    .put("episode", JSONObject().put("title", metadataTitle)).toString()
                url.contains("/v1/media/token") -> replayed("token") { "{\"token\":\"PRIVATE_MEDIA_TOKEN\"}" }
                operation == AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS && url.contains("/v1/media/slots/") -> {
                    val slot = url.substringAfter("/v1/media/slots/").substringBefore('?')
                    replayed(slot) { "{\"slot\":{\"id\":\"$slot\",\"channelId\":\"sumo\",\"startAt\":1000,\"endAt\":2000," +
                        "\"flags\":{\"timeshift\":true},\"playback\":{\"dash\":\"private\"}}}" }
                }
                url.contains("akamaized.net") -> replayed("manifest:" + url.split('/')[4]) {
                    "<MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\" type=\"static\" mediaPresentationDuration=\"PT1H58M3S\"/>" }
                url.contains("/v1/media/slots/") -> slotBody ?: JSONObject().put("slot", JSONObject().put("id", slotRequest.slotId)
                    .put("channelId", slotRequest.channelId).put("title", "Future slot")).toString()
                url.contains("/v1/timetable/") -> scheduleBody ?: "{\"slots\":[{\"id\":\"slot-A\",\"channelId\":\"channel-A\"," +
                    "\"title\":\"Future slot\"}],\"channels\":[],\"availableDates\":[]}"
                url.contains("/v1/search/") -> searchBody ?: "{\"modules\":[{\"id\":\"episode\",\"moduleType\":1,\"displayName\":\"Episodes\"," +
                    "\"totalItemCount\":1,\"items\":{\"content\":{\"results\":[{\"contentId\":\"episode-A\",\"contentType\":1," +
                    "\"contentData\":{\"videoEpisode\":{\"title\":\"Future episode\"}}}]}}}]}"
                url.contains("/contentlist/series/") -> seriesBody ?: "{\"id\":\"$seriesParent\",\"seasons\":[{\"id\":\"${seriesParent}_s1\"," +
                    "\"episodeGroups\":[{\"id\":\"${seriesParent}_eg1\",\"name\":\"Live\"}]}]}"
                url.contains("/sections") -> "{\"sections\":[{\"viewingTypes\":[1]}]}"
                url.contains("/contents") -> "{\"episodeGroupContents\":[{\"type\":3,\"id\":\"slot-A\",\"episode\":{\"title\":" +
                    "\"Future broadcast\"},\"slot\":{\"channelId\":\"sumo\"}},{\"type\":1,\"id\":\"episode-A\",\"episode\":" +
                    "{\"title\":\"Future episode\"}}]}"
                else -> error("Unexpected fixture request")
            }
            private fun start(url: String, callback: (String?) -> Unit) {
                fetched += url; onFetch(url)
                hold("fetch", answer(url), callback = callback)
            }
            override fun fetch(url: String, maximum: Int, timeoutMs: Int, item: Boolean, bearer: Boolean, callback: (String?) -> Unit) =
                start(url, callback)
            override fun client(callback: (String?) -> Unit) =
                callback(JSONObject.quote(JSONObject().put("language", "ja-JP").put("timeZone", "Asia/Tokyo").toString()))
            override fun reply(handle: Int, callback: (String?) -> Unit) {
                val body = bodies.getValue(handle)
                callback(JSONObject.quote((if (body == null) JSONObject().put("state", "FAILED")
                    else JSONObject(replies.getValue(handle).toString()).put("state", "DONE").put("length", body.length)).toString()))
            }
            override fun body(handle: Int, offset: Int, callback: (String?) -> Unit) {
                val body = checkNotNull(bodies.getValue(handle))
                callback(JSONObject.quote(body.substring(offset, minOf(body.length, offset + chunk))))
            }
            override fun select(playback: String, drm: Boolean, slotId: String, mediaToken: String, callback: (String?) -> Unit) {
                events += "select"
                callback(JSONObject.quote(JSONObject().put("uri", "https://vod-abematv.akamaized.net/slot/$slotId/playlist.mpd?t=$mediaToken" +
                    "&enc=clear&dt=pc_chrome&ut=1&ccf=0").toString()))
            }
            override fun complete(callback: (String?) -> Unit) {
                events += "complete"
                onProjection()
                if (holdComplete) completeCallback = callback else callback(completion)
            }
            override fun destroy(): Boolean { events += "destroy"; return this@Fixture.destroy.invoke() }
        }
        val environment = object : AbemaMetadataRuntimeEnvironment {
            override fun readOwner(instanceId: String, expectedProof: String?): AbemaMetadataRuntimeOwner {
                readExpectedProof = expectedProof
                return readOwner(instanceId)
            }
            override fun readOwner(instanceId: String): AbemaMetadataRuntimeOwner {
                assertEquals(id, instanceId); reads++; events += "read-owner"
                return object : AbemaMetadataRuntimeOwner { override val proof = ownerProof }
            }
            override fun sameOwner(owner: AbemaMetadataRuntimeOwner): Boolean {
                reads++; events += "check-owner"; return matching && owner.proof == ownerProof
            }
            override fun newPreparation() = object : AbemaMetadataRuntimePreparation {
                override fun cancel() { events += "cancel" }
                override fun cancelTransport() { events += "cancel-download" }
                override val cleanupConfirmed = true
                override fun checkAccess(): Boolean { events += "check-access"; return accessCurrent }
                override fun close() { events += "close-backend"; onClose() }
            }
            override fun prepare(owner: AbemaMetadataRuntimeOwner, request: AbemaMetadataRuntimeRequest,
                preparation: AbemaMetadataRuntimePreparation, canRequest: () -> Boolean): Map<String, ByteArray> {
                assertTrue(canRequest()); events += "prepare"; return emptyMap()
            }
            override fun install(preparation: AbemaMetadataRuntimePreparation, callback: (Boolean) -> Unit) {
                events += "install"; callback(true)
            }
            override fun newView(request: AbemaMetadataRuntimeRequest, preparation: AbemaMetadataRuntimePreparation,
                files: Map<String, ByteArray>, canRequest: () -> Boolean,
                currentView: (AbemaMetadataRuntimeView) -> Boolean,
                failed: (AbemaMetadataRuntimeView, String) -> Unit): AbemaMetadataRuntimeView {
                return View(request, currentView, failed).also { views += it }
            }
            override fun clear(callback: () -> Unit) {
                events += "clear-dispatched"; onClear()
                if (holdClear) clearCallback = callback else { events += "clear-confirmed"; callback() }
            }
            override fun report(error: Throwable) { events += "safe-failure" }
        }
        var wallNow = 1_800_000_000_000L
        val runtime = AbemaMetadataRuntimeCoordinator(environment, main, worker, cleanup, { main.now }, { wallNow })
        fun request(selectedNonce: String = nonce) = AbemaMetadataRuntimeRequest(id, operation,
            if (operation == AbemaMetadataRuntimeOperation.FETCH_EPISODE) "fixture-episode" else null,
            selectedNonce, requestedOwnerProof, main.now + 45_000,
            seriesRequest = if (operation == AbemaMetadataRuntimeOperation.FETCH_SERIES) AbemaSeriesPageRequest(seriesParent) else null,
            slotRequest = if (operation == AbemaMetadataRuntimeOperation.FETCH_SLOT) slotRequest else null,
            searchRequest = if (operation == AbemaMetadataRuntimeOperation.FETCH_SEARCH) searchRequest else null,
            scheduleRequest = scheduleRequest,
            replayRequest = if (operation == AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS) replayRequest else null) { foreground }
        fun start(selectedNonce: String = nonce) = runtime.start(request(selectedNonce), completed = results::add)
        fun pump() {
            repeat(100) {
                val didWork = worker.one()
                val didCleanup = cleanup.one()
                val didMain = main.one()
                if (!didWork && !didCleanup && !didMain) return
            }
            error("Fixture did not settle")
        }
    }

    @Test fun runtimeOwnerCaptureReceivesExactRequestedCandidateProofBeforePreparation() {
        val candidateProof = "c".repeat(64)
        val selected = Fixture().apply { requestedOwnerProof = candidateProof; ownerProof = candidateProof }
        assertTrue(selected.start()); selected.pump()
        assertEquals(candidateProof, selected.readExpectedProof)
        assertEquals("EXACT_EPISODE_METADATA", selected.results.single().category)
        val wrong = Fixture().apply { requestedOwnerProof = candidateProof }
        assertTrue(wrong.start()); wrong.pump()
        assertEquals(candidateProof, wrong.readExpectedProof)
        assertFalse(wrong.events.contains("prepare")); assertNull(wrong.results.single().entry)
        val initial = Fixture(AbemaMetadataRuntimeOperation.GUEST_ONLY).apply { requestedOwnerProof = null }
        assertTrue(initial.start()); initial.pump(); assertNull(initial.readExpectedProof)
    }
    @Test fun authoritativeAccountLossBeforeProjectionPublicationSuppressesRowsAndStillCleansUp() {
        val f = Fixture().apply { onProjection = { accessCurrent = false } }
        assertTrue(f.start()); f.pump()
        val result = f.results.single()
        assertEquals("OWNER_CHANGED", result.category); assertNull(result.entry)
        assertNull(result.seriesPage); assertNull(result.scheduleSnapshot); assertNull(result.searchReply)
        assertTrue(f.events.indexOf("check-access") < f.events.indexOf("cancel"))
        assertTrue(f.events.containsAll(listOf("destroy", "clear-confirmed", "close-backend")))
    }

    @Test fun searchPublishesOnlyAfterConfirmedCleanupAndFinalCapturedOwnerCheck() {
        val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SEARCH).apply { holdClear = true }
        assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
        f.clearCallback!!.invoke(); f.pump()
        val result = f.results.single(); assertEquals("SEARCH_PAGE", result.category)
        assertEquals("episode-A", result.searchReply!!.modules.single().entries.single().resource.identity)
        assertNull(result.entry); assertNull(result.seriesPage); assertNull(result.scheduleSnapshot)
        assertNull(result.accountChallenge); assertNull(result.accountValidation)
        assertTrue(f.events.lastIndexOf("check-owner") > f.events.indexOf("close-backend"))
    }
    @Test fun searchMalformedCrossModeOwnerDeadlineAndCleanupFailuresCannotExportRows() {
        val malformed = Fixture(AbemaMetadataRuntimeOperation.FETCH_SEARCH).apply { searchBody = "{\"modules\":[{\"id\":\"episode\"}],\"account\":\"private\"}" }
        assertTrue(malformed.start()); malformed.pump(); assertEquals("GUEST_SEARCH_RESPONSE", malformed.results.single().category)
        assertNull(malformed.results.single().searchReply)
        for (mode in 0..3) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SEARCH).apply { holdClear = true }
            assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
            when (mode) { 0 -> f.foreground = false; 1 -> f.matching = false; 2 -> f.main.now += 45000
                else -> { f.foreground = false; f.runtime.cancel(nonce) } }
            f.clearCallback!!.invoke(); f.pump(); assertNull(f.results.single().searchReply)
        }
        val failed = Fixture(AbemaMetadataRuntimeOperation.FETCH_SEARCH).apply { destroy = { false } }
        assertTrue(failed.start()); failed.pump(); assertEquals("CLEANUP_FAILED", failed.results.single().category)
        assertNull(failed.results.single().searchReply); assertTrue(failed.runtime.unavailable)
        for (operation in listOf(AbemaMetadataRuntimeOperation.FETCH_SEARCH, AbemaMetadataRuntimeOperation.FETCH_SERIES)) {
            val f = Fixture(operation).apply { statusState = "REFUSED"; statusFailure = "SEARCH_HTTP_403" }
            assertTrue(f.start()); f.pump()
            assertEquals(if (operation == AbemaMetadataRuntimeOperation.FETCH_SEARCH) "GUEST_SEARCH_HTTP_403" else "STATUS_REFUSED", f.results.single().category)
            assertNull(f.results.single().searchReply)
        }
        val cross = Fixture(AbemaMetadataRuntimeOperation.FETCH_SEARCH).apply { statusState = "REFUSED"; statusFailure = "SERIES_HTTP_404" }
        assertTrue(cross.start()); cross.pump(); assertEquals("STATUS_REFUSED", cross.results.single().category)
        val cancelled = Fixture(AbemaMetadataRuntimeOperation.FETCH_SEARCH).apply { holdStatus = true }
        assertTrue(cancelled.start()); cancelled.pump(); val view = cancelled.views.single()
        cancelled.runtime.cancel(nonce); cancelled.pump()
        view.statusCallback!!.invoke(view.statusValue()); cancelled.pump()
        assertEquals("CANCELLED", cancelled.results.single().category); assertNull(cancelled.results.single().searchReply)
        assertFalse(cancelled.events.contains("complete"))
    }
    @Test fun schedulePublishesOnlyAfterConfirmedCleanupAndFinalCapturedOwnerCheck() {
        val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SCHEDULE).apply { holdClear = true }
        assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
        assertTrue(f.events.indexOf("destroy") < f.events.indexOf("clear-dispatched"))
        f.clearCallback!!.invoke(); f.pump()
        val result = f.results.single(); assertEquals("SCHEDULE_SNAPSHOT", result.category)
        assertEquals("channel-A/slot-A", result.scheduleSnapshot!!.entries.single().resource.identity)
        assertNull(result.entry); assertNull(result.seriesPage); assertNull(result.accountChallenge); assertNull(result.accountValidation)
        assertTrue(f.events.lastIndexOf("check-owner") > f.events.indexOf("close-backend"))
    }
    @Test fun channelSnapshotKeepsOnlyTheRequestedChannelAndSurvivesCleanup() {
        val timetable = """{"slots":[{"id":"slot-A","channelId":"channel-A","title":"A","startAt":1000,"endAt":2000},""" +
            """{"id":"slot-B","channelId":"channel-B","title":"B"}],"channels":[],"availableDates":[]}"""
        for (channel in listOf("channel-A", "channel-C")) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SCHEDULE).apply {
                scheduleRequest = AbemaScheduleRequest(channel); scheduleBody = timetable; holdClear = true
            }
            assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
            f.clearCallback!!.invoke(); f.pump()
            val result = f.results.single(); val snapshot = checkNotNull(result.scheduleSnapshot)
            assertEquals("SCHEDULE_SNAPSHOT", result.category); assertEquals(f.scheduleRequest, snapshot.request)
            if (channel == "channel-A") {
                assertEquals(listOf("channel-A/slot-A"), snapshot.entries.map { it.resource.identity })
                assertEquals(listOf(AbemaSlotTimes(1000, 2000)), snapshot.times)
            } else assertTrue(snapshot.entries.isEmpty())
        }
        for (mode in 0..2) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SCHEDULE).apply {
                scheduleRequest = AbemaScheduleRequest("channel-A"); scheduleBody = timetable; holdClear = true
            }
            assertTrue(f.start()); f.pump()
            when (mode) { 0 -> f.foreground = false; 1 -> f.matching = false; else -> f.main.now += 45000 }
            f.clearCallback!!.invoke(); f.pump(); assertNull(f.results.single().scheduleSnapshot)
        }
    }
    @Test fun scheduleMalformedCrossModeOwnerForegroundExpiryAndCleanupFailuresNeverExportSnapshot() {
        val malformed = Fixture(AbemaMetadataRuntimeOperation.FETCH_SCHEDULE).apply { scheduleBody = "{\"slots\":[],\"truncated\":true}" }
        assertTrue(malformed.start()); malformed.pump(); assertEquals("GUEST_SCHEDULE_RESPONSE", malformed.results.single().category)
        assertNull(malformed.results.single().scheduleSnapshot)
        for (mode in 0..2) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SCHEDULE).apply { holdClear = true }
            assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
            when (mode) { 0 -> f.foreground = false; 1 -> f.matching = false; else -> f.main.now += 45000 }
            f.clearCallback!!.invoke(); f.pump(); assertNull(f.results.single().scheduleSnapshot)
        }
        val failed = Fixture(AbemaMetadataRuntimeOperation.FETCH_SCHEDULE).apply { destroy = { false } }
        assertTrue(failed.start()); failed.pump(); assertEquals("CLEANUP_FAILED", failed.results.single().category)
        assertNull(failed.results.single().scheduleSnapshot); assertTrue(failed.runtime.unavailable)
        for (operation in listOf(AbemaMetadataRuntimeOperation.FETCH_SCHEDULE, AbemaMetadataRuntimeOperation.FETCH_SERIES)) {
            val f = Fixture(operation).apply { statusState = "REFUSED"; statusFailure = "SCHEDULE_HTTP_429" }
            assertTrue(f.start()); f.pump()
            assertEquals(if (operation == AbemaMetadataRuntimeOperation.FETCH_SCHEDULE) "GUEST_SCHEDULE_HTTP_429" else "STATUS_REFUSED", f.results.single().category)
            assertNull(f.results.single().scheduleSnapshot)
        }
        val cross = Fixture(AbemaMetadataRuntimeOperation.FETCH_SCHEDULE).apply { statusState = "REFUSED"; statusFailure = "SERIES_HTTP_404" }
        assertTrue(cross.start()); cross.pump(); assertEquals("STATUS_REFUSED", cross.results.single().category)
    }

    @Test fun slotProjectionBindsTwoExactParentsAndPublishesOnlyAfterConfirmedCleanup() {
        for (slot in listOf(AbemaSlotRequest("channel-A", "slot-A"), AbemaSlotRequest("channel-B", "slot-B"))) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SLOT).apply { slotRequest = slot; holdClear = true }
            assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
            assertTrue(f.events.indexOf("destroy") < f.events.indexOf("clear-dispatched"))
            f.clearCallback!!.invoke(); f.pump()
            assertEquals("EXACT_SLOT_METADATA", f.results.single().category)
            assertEquals(slot.resource, f.results.single().entry!!.resource)
            assertNull(f.results.single().seriesPage); assertNull(f.results.single().accountChallenge); assertNull(f.results.single().accountValidation)
            assertTrue(f.events.contains("close-backend"))
        }
    }
    @Test fun slotWrongParentLateOwnerDeadlineAndCleanupFailuresNeverExportMetadata() {
        for (slot in listOf("{\"id\":\"slot-A\",\"channelId\":\"other\",\"title\":\"Title\"}",
            "{\"id\":\"slot-A\",\"title\":\"Title\"}", "{\"id\":\"slot-A\",\"channelId\":\"channel-A\",\"title\":\" Title\"}")) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SLOT).apply { slotBody = "{\"slot\":$slot}" }
            assertTrue(f.start()); f.pump(); assertEquals("GUEST_SLOT_RESPONSE", f.results.single().category); assertNull(f.results.single().entry)
        }
        for (mode in 0..2) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SLOT).apply { holdClear = true }
            assertTrue(f.start()); f.pump()
            when (mode) { 0 -> f.foreground = false; 1 -> f.matching = false; else -> f.main.now += 45_000 }
            f.clearCallback!!.invoke(); f.pump(); assertNull(f.results.single().entry)
        }
        val failed = Fixture(AbemaMetadataRuntimeOperation.FETCH_SLOT).apply { destroy = { false } }
        assertTrue(failed.start()); failed.pump(); assertEquals("CLEANUP_FAILED", failed.results.single().category)
        assertNull(failed.results.single().entry); assertTrue(failed.runtime.unavailable)
        assertFalse(failed.events.contains("clear-dispatched")); assertFalse(failed.events.contains("close-backend"))
        for (operation in listOf(AbemaMetadataRuntimeOperation.FETCH_SLOT, AbemaMetadataRuntimeOperation.FETCH_EPISODE)) {
            val f = Fixture(operation).apply { statusState = "REFUSED"; statusFailure = "SLOT_HTTP_404" }
            assertTrue(f.start()); f.pump()
            assertEquals(if (operation == AbemaMetadataRuntimeOperation.FETCH_SLOT) "GUEST_SLOT_HTTP_404" else "STATUS_REFUSED", f.results.single().category)
            assertNull(f.results.single().entry)
        }
        val crossMode = Fixture(AbemaMetadataRuntimeOperation.FETCH_SLOT).apply { statusState = "REFUSED"; statusFailure = "EPISODE_HTTP_404" }
        assertTrue(crossMode.start()); crossMode.pump(); assertEquals("STATUS_REFUSED", crossMode.results.single().category)
    }
    @Test fun seriesProjectionPublishesOnlyExactParentAfterDestroyClearBackendAndOwnerChecks() {
        for (parent in listOf("series-A", "series-B")) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SERIES).apply { seriesParent = parent }
            assertTrue(f.start()); f.pump()
            val result = f.results.single(); assertEquals("EXACT_SERIES_PAGE", result.category)
            assertEquals(parent, result.seriesPage!!.seriesId); assertEquals(listOf("sumo/slot-A", "episode-A"), result.seriesPage!!.entries.map { it.resource.identity })
            assertEquals(listOf("${parent}_eg1"), result.seriesPage!!.groups!!.map { it.id })
            assertNull(result.entry); assertNull(result.accountChallenge); assertNull(result.accountValidation)
            assertTrue(f.events.indexOf("destroy") < f.events.indexOf("clear-dispatched"))
            assertTrue(f.events.indexOf("clear-confirmed") < f.events.indexOf("close-backend"))
        }
    }
    @Test fun seriesWrongParentAndCleanupOwnerDeadlineLossNeverExportRows() {
        val malformed = Fixture(AbemaMetadataRuntimeOperation.FETCH_SERIES).apply {
            seriesBody = "{\"id\":\"other\",\"seasons\":[]}"
        }
        assertTrue(malformed.start()); malformed.pump(); assertEquals("GUEST_SERIES_RESPONSE", malformed.results.single().category)
        assertNull(malformed.results.single().seriesPage)
        for (mode in 0..2) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SERIES).apply { holdClear = true }
            assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
            when (mode) { 0 -> f.foreground = false; 1 -> f.matching = false; else -> f.main.now += 45_000 }
            f.clearCallback!!.invoke(); f.pump()
            assertNull(f.results.single().seriesPage); assertNotEquals("EXACT_SERIES_PAGE", f.results.single().category)
        }
        val failed = Fixture(AbemaMetadataRuntimeOperation.FETCH_SERIES).apply { destroy = { false } }
        assertTrue(failed.start()); failed.pump(); assertEquals("CLEANUP_FAILED", failed.results.single().category)
        assertNull(failed.results.single().seriesPage); assertTrue(failed.runtime.unavailable)
        assertFalse("clear-dispatched" in failed.events); assertFalse("close-backend" in failed.events)
    }

    // Kotlin drives the page's requests with core-built URLs and the core
    // reads each answer (#1300): the series chain in order, chunk by chunk.
    @Test fun seriesChainRequestsCoreBuiltUrlsInOrderAndReadsChunkedAnswers() {
        val request = AbemaSeriesPageRequest("series-A")
        for (chunk in listOf(1, 7, 4096)) {
            val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_SERIES).apply { this.chunk = chunk }
            assertTrue(f.start()); f.pump()
            assertEquals("EXACT_SERIES_PAGE", f.results.single().category)
            assertEquals(listOf(request.seriesUrl(), request.sectionsUrl("series-A_eg1", "series-A_s1"),
                request.contentsUrl("series-A_eg1", "series-A_s1", listOf(1))), f.fetched)
            assertEquals(listOf("Future broadcast", "Future episode"), f.results.single().seriesPage!!.entries.map { it.title })
        }
        val empty = Fixture(AbemaMetadataRuntimeOperation.FETCH_SERIES).apply { seriesBody = "{\"id\":\"series-A\"}" }
        assertTrue(empty.start()); empty.pump()
        assertEquals("EXACT_SERIES_PAGE", empty.results.single().category); assertEquals(listOf(request.seriesUrl()), empty.fetched)
        assertTrue(empty.results.single().seriesPage!!.entries.isEmpty())
    }
    @Test fun refusedAnswersAndCompletionEndTheOperationWithItsResponseCategory() {
        for ((operation, category) in listOf(AbemaMetadataRuntimeOperation.FETCH_SLOT to "GUEST_SLOT_RESPONSE",
            AbemaMetadataRuntimeOperation.FETCH_SCHEDULE to "GUEST_SCHEDULE_RESPONSE",
            AbemaMetadataRuntimeOperation.FETCH_SEARCH to "GUEST_SEARCH_RESPONSE")) {
            val f = Fixture(operation).apply { slotBody = "{}"; scheduleBody = "{}"; searchBody = "[]" }
            assertTrue(f.start()); f.pump(); assertEquals(category, f.results.single().category)
            assertFalse(f.events.contains("complete"))
        }
        val incomplete = Fixture().apply { completion = "null" }
        assertTrue(incomplete.start()); incomplete.pump()
        assertEquals("GUEST_EPISODE_RESPONSE", incomplete.results.single().category); assertNull(incomplete.results.single().entry)
        // A page that refuses completion keeps its own category.
        val refused = Fixture().apply { completion = "false"; onProjection = { statusState = "REFUSED"; statusFailure = "EPISODE_TIMEOUT" } }
        assertTrue(refused.start()); refused.pump()
        assertEquals("GUEST_EPISODE_TIMEOUT", refused.results.single().category); assertNull(refused.results.single().entry)
    }
    // Replay lengths (#672, #1340): one media token, then each slot's answer,
    // the page's selector and the manifest it chose, read by the core.
    @Test fun replayLengthsReadSlotsAndSelectedManifestsThroughTheCore() {
        val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS)
        assertTrue(f.start()); f.pump()
        val result = f.results.single(); assertEquals("REPLAY_LENGTHS", result.category)
        assertEquals(listOf(7083L, 7083L), f.replayRequest.slots.map { result.replayLengths!!.seconds.getValue(it.resource) })
        assertTrue(result.replayLengths!!.unread.isEmpty())
        // The media token's URL is the shared core's, naming the page's language and time zone (#1374).
        assertEquals(abemaRequestUrl(AbemaRequest.MediaToken("ja-JP", "Asia/Tokyo")), f.fetched.first())
        assertTrue(f.fetched.first().startsWith("https://api.p-c3-e.abema-tv.com/v1/media/token?osName=pc&osVersion=1.0.0&osLang=ja-JP&osTimezone=Asia%2FTokyo&appVersion="))
        assertEquals(f.replayRequest.slots.map { it.url() }.toSet(), f.fetched.filter { it.contains("/v1/media/slots/") }.toSet())
        assertEquals(2, f.fetched.count { it.contains("akamaized.net") })
        // A refused, live or unreadable slot keeps its listed span.
        val partial = Fixture(AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS).apply {
            replayAnswers["manifest:slot-A"] = null
            replayAnswers["slot-B"] = "{\"slot\":{\"id\":\"slot-B\",\"channelId\":\"sumo\",\"startAt\":1000,\"endAt\":1900000000," +
                "\"flags\":{\"timeshift\":true},\"playback\":{}}}"
        }
        assertTrue(partial.start()); partial.pump()
        assertEquals("REPLAY_LENGTHS", partial.results.single().category)
        assertTrue(partial.results.single().replayLengths!!.seconds.isEmpty())
        assertEquals(1, partial.events.count { it == "select" })
        val token = Fixture(AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS).apply { replayAnswers["token"] = "{\"token\":\"\"}" }
        assertTrue(token.start()); token.pump()
        assertEquals("GUEST_REPLAY_RESPONSE", token.results.single().category); assertEquals(1, token.fetched.size)
    }
    @Test fun replayLengthsStartNothingAfterTheirTimeLimitAndReportTheRestUnread() {
        val f = Fixture(AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS).apply {
            replayRequest = AbemaReplayLengthRequest((1..8).map { AbemaSlotRequest("sumo", "slot-$it") })
            onFetch = { url -> if (url.contains("/v1/media/slots/slot-5")) main.now += 16_000 }
        }
        assertTrue(f.start()); f.pump()
        val lengths = f.results.single().replayLengths!!
        assertEquals(f.replayRequest.slots.drop(5), lengths.unread)
        assertEquals(f.replayRequest.slots.take(5).map { it.resource }.toSet(), lengths.seconds.keys)
    }

    @Test fun exactProjectionPublishesOnlyAfterDestroyClearBackendCloseAndFinalOwnerRead() {
        val f = Fixture(); assertTrue(f.start()); f.pump()
        assertEquals("EXACT_EPISODE_METADATA", f.results.single().category)
        assertEquals("fixture-episode", f.results.single().entry?.resource?.identity)
        assertEquals("Exact episode", f.results.single().entry?.title)
        assertTrue(f.events.indexOf("destroy") < f.events.indexOf("clear-dispatched"))
        assertTrue(f.events.indexOf("clear-confirmed") < f.events.indexOf("close-backend"))
        assertTrue(f.events.lastIndexOf("check-owner") > f.events.indexOf("close-backend"))
        assertFalse(f.runtime.unavailable)
    }

    @Test fun privateAccountChallengePublishesOnlyAfterConfirmedCleanupAndFinalOwnerCheck() {
        val f = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK); f.holdClear = true
        assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty()); assertTrue(f.events.contains("destroy"))
        f.clearCallback?.invoke(); f.pump()
        assertEquals("ACCOUNT_LINK_READY", f.results.single().category); assertNotNull(f.results.single().accountChallenge)
        assertTrue(f.events.lastIndexOf("check-owner") > f.events.indexOf("close-backend")); assertNull(f.results.single().entry)
        assertFalse(f.results.single().toString().contains("PRIVATE"))
        // The guest chain in order (#1300): the token request is built but never sent.
        assertEquals(listOf("guest", "bind", "fetch", "challenge-body", "challenge", "token-body", "complete"),
            f.events.filter { it in setOf("guest", "bind", "fetch", "challenge-body", "challenge", "token-body", "token", "complete") })
        assertEquals(listOf(AbemaMetadataRuntimePolicy.profileUrl("guest")), f.fetched)
        val challenge = f.results.single().accountChallenge!!
        assertEquals("guest", challenge.guestId); assertEquals("guest", challenge.clientId); assertEquals("PRIVATE_BEARER", challenge.guestBearer)
        assertEquals("PRIVATE_CODE", challenge.deviceCode); assertEquals(301_000L, challenge.deadlineElapsedMs)
        assertEquals("https://abema.tv/account/transfer?code=PRIVATE_USER", challenge.verificationUri)
    }
    // Each guest-chain answer the core refuses ends with the step's own category (#1300).
    @Test fun guestChainRefusedAnswersKeepTheirCategories() {
        for (operation in AbemaMetadataRuntimeOperation.entries.filter { it != AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS }) {
            for (body in listOf("{\"user_id\":\"guest\",\"user_id\":\"guest\",\"access_token\":\"T\"}",
                "{\"user_id\":\"guest\",\"access_token\":\"T\",\"extra\":\"\"}", "{\"user_id\":\"guest\"}", "[]")) {
                val f = Fixture(operation); f.guestBody = body
                assertTrue(f.start()); f.pump(); assertEquals("GUEST_RESPONSE", f.results.single().category)
                assertFalse(f.events.contains("bind")); assertTrue(f.fetched.isEmpty())
            }
            // The page's own refusal to bind keeps its category.
            val bind = Fixture(operation); bind.binding = "false"; bind.statusState = "REFUSED"; bind.statusFailure = "RESPONSE"
            assertTrue(bind.start()); bind.pump(); assertEquals("GUEST_RESPONSE", bind.results.single().category)
            assertTrue(bind.fetched.isEmpty())
        }
        for (operation in listOf(AbemaMetadataRuntimeOperation.VERIFY_PROFILE, AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION,
            AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION, AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK,
            AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN)) {
            for (body in listOf("{\"profile\":{\"userId\":\"other\"}}", "{\"profile\":{\"userId\":\"guest\",\"userId\":\"guest\"}}",
                "{\"profile\":{}}", "{\"profile\":{\"userId\":\"guest\"}}x")) {
                val f = Fixture(operation); f.profileBody = body
                assertTrue(f.start()); f.pump(); assertEquals("GUEST_PROFILE_RESPONSE", f.results.single().category)
                assertFalse(f.events.contains("challenge-body")); assertFalse(f.events.contains("complete"))
            }
        }
        for (operation in listOf(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION, AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN)) {
            val f = Fixture(operation); f.challengeBody = "{\"device_code\":\"PRIVATE_CODE\"}"
            assertTrue(f.start()); f.pump(); assertEquals("GUEST_CHALLENGE_RESPONSE", f.results.single().category)
            assertFalse(f.events.contains("token-body"))
        }
        // A completion the page cannot give ends with the operation's response category.
        for ((operation, category) in listOf(AbemaMetadataRuntimeOperation.GUEST_ONLY to "GUEST_RESPONSE",
            AbemaMetadataRuntimeOperation.VERIFY_PROFILE to "GUEST_PROFILE_RESPONSE",
            AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION to "GUEST_PROFILE_RESPONSE",
            AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION to "GUEST_CHALLENGE_RESPONSE",
            AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK to "GUEST_CHALLENGE_RESPONSE",
            AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN to "GUEST_TOKEN_RESPONSE")) {
            val f = Fixture(operation); f.completion = "null"
            assertTrue(f.start()); f.pump(); assertEquals(category, f.results.single().category)
            assertNull(f.results.single().accountChallenge); assertNull(f.results.single().accountValidation)
        }
    }
    @Test fun privateChallengeNeverPublishesAfterOwnerLossCleanupFailureOrExpiry() {
        for (loss in 0..2) {
            val f = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK); f.holdClear = true
            assertTrue(f.start()); f.pump()
            when (loss) { 0 -> f.matching = false; 1 -> f.onClose = { error("PRIVATE CLOSE") }; 2 -> f.main.now += 300001 }
            f.clearCallback?.invoke(); f.pump(); assertNull(f.results.single().accountChallenge)
            if (loss == 1) assertTrue(f.runtime.unavailable)
        }
    }
    @Test fun privateChallengeRejectsDuplicateBindingOrWrongStatusOperation() {
        // The core reads the challenge (#1300): a duplicate key, a page the
        // Android rule refuses, or too long a lifetime is a refused answer.
        for (answer in listOf("{\"device_code\":\"PRIVATE_CODE\",\"device_code\":\"OTHER\",\"user_code\":\"U\"," +
                "\"verification_uri\":\"https://abema.tv/a\",\"verification_uri_complete\":\"https://abema.tv/a\",\"expires_in\":300}",
            "{\"device_code\":\"PRIVATE_CODE\",\"user_code\":\"U\",\"verification_uri\":\"https://abema.tv/a\"," +
                "\"verification_uri_complete\":\"https://abema.tv/a/../b\",\"expires_in\":300}",
            "{\"device_code\":\"PRIVATE_CODE\",\"user_code\":\"U\",\"verification_uri\":\"https://abema.tv/a\"," +
                "\"verification_uri_complete\":\"https://abema.tv/a\",\"expires_in\":3601}")) {
            val malformed = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK); malformed.challengeBody = answer
            assertTrue(malformed.start()); malformed.pump(); assertNull(malformed.results.single().accountChallenge)
            assertEquals("GUEST_CHALLENGE_RESPONSE", malformed.results.single().category)
            assertFalse(malformed.events.contains("token-body"))
        }
        // Request bodies the core refuses are the page's policy refusals.
        for (operation in listOf(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK, AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN)) {
            val body = Fixture(operation); body.challengeRequest = "{\"client_id\":\"other\"}"
            assertTrue(body.start()); body.pump(); assertEquals("GUEST_CHALLENGE_POLICY", body.results.single().category)
            assertFalse(body.events.contains("challenge"))
            val token = Fixture(operation); token.tokenRequest = "{\"client_id\":\"guest\",\"device_code\":\"PRIVATE_CODE\"}"
            assertTrue(token.start()); token.pump()
            assertEquals(if (operation == AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN) "GUEST_TOKEN_POLICY" else "GUEST_CHALLENGE_POLICY",
                token.results.single().category)
            assertFalse(token.events.contains("token")); assertNull(token.results.single().accountChallenge)
        }
        val wrong = Fixture(); wrong.statusState = "ACCOUNT_LINK_READY"
        assertTrue(wrong.start()); wrong.pump(); assertEquals("STATUS_REFUSED", wrong.results.single().category); assertNull(wrong.results.single().accountChallenge)
    }
    @Test fun privateValidationContextPublishesOnlyAfterConfirmedCleanupAndFinalWorkerOwnerRead() {
        val f = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION); f.holdClear = true
        assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
        assertTrue(f.events.contains("complete")); assertTrue(f.events.contains("destroy"))
        assertFalse(f.events.contains("challenge-body"))
        assertEquals(listOf(AbemaMetadataRuntimePolicy.profileUrl("guest")), f.fetched)
        f.clearCallback?.invoke(); f.pump()
        val result = f.results.single(); assertEquals("ACCOUNT_VALIDATION_READY", result.category)
        assertEquals("guest", result.accountValidation?.guestId); assertEquals("PRIVATE_BEARER", result.accountValidation?.guestBearer)
        assertEquals(46000L, result.accountValidation?.deadlineElapsedMs)
        assertNull(result.accountChallenge); assertNull(result.entry)
        assertTrue(f.events.indexOf("destroy") < f.events.indexOf("clear-dispatched"))
        assertTrue(f.events.indexOf("clear-dispatched") < f.events.indexOf("close-backend"))
        assertTrue(f.events.lastIndexOf("check-owner") > f.events.indexOf("close-backend"))
        assertFalse(result.toString().contains("PRIVATE")); assertFalse(result.accountValidation.toString().contains("PRIVATE"))
    }
    @Test fun validationContextNeverPublishesAfterOwnerForegroundDeadlineOrCleanupLoss() {
        for (loss in 0..5) {
            val f = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION); f.holdClear = true
            assertTrue(f.start()); f.pump(); assertTrue(f.results.isEmpty())
            when (loss) {
                0 -> f.matching = false
                1 -> f.foreground = false
                2 -> f.main.now = 46000
                3 -> f.onClose = { throw AssertionError("PRIVATE CLOSE") }
                4 -> f.onClose = { f.matching = false }
                5 -> f.main.now = 999
            }
            f.clearCallback?.invoke(); f.pump()
            assertNull(f.results.single().accountValidation); assertNull(f.results.single().accountChallenge)
            assertNull(f.results.single().entry)
            if (loss == 3) assertTrue(f.runtime.unavailable)
        }
        val failedDestroy = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION); failedDestroy.destroy = { false }
        assertTrue(failedDestroy.start()); failedDestroy.pump()
        assertEquals("CLEANUP_FAILED", failedDestroy.results.single().category); assertNull(failedDestroy.results.single().accountValidation)
        assertTrue(failedDestroy.runtime.unavailable); assertFalse(failedDestroy.events.contains("clear-dispatched"))
    }
    @Test fun validationRejectsMalformedGuestAndStatusFromAnotherOperation() {
        // A bearer the validation context cannot hold is a refused guest.
        for (body in listOf("{\"user_id\":\"guest\",\"access_token\":\"PRIVATE BEARER\"}", "{\"user_id\":\"gu est\",\"access_token\":\"T\"}")) {
            val f = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION); f.guestBody = body
            assertTrue(f.start()); f.pump()
            assertEquals("GUEST_RESPONSE", f.results.single().category); assertNull(f.results.single().accountValidation)
        }
        for (operation in listOf(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK, AbemaMetadataRuntimeOperation.VERIFY_PROFILE,
            AbemaMetadataRuntimeOperation.FETCH_EPISODE, AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION)) {
            for (state in listOf("ACCOUNT_VALIDATION_READY", "ACCOUNT_LINK_READY", "GUEST", "PROFILE", "CHALLENGE", "TOKEN")) {
                val f = Fixture(operation); f.statusState = state
                assertTrue(f.start()); f.pump(); assertEquals("STATUS_REFUSED", f.results.single().category)
                assertNull(f.results.single().accountValidation); assertFalse(f.events.contains("guest"))
            }
        }
    }
    @Test fun latePrivateValidationCallbackCannotPublishOrReachAReplacementAttempt() {
        val f = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION); f.holdComplete = true
        assertTrue(f.start()); f.pump(); val old = f.views.single(); val oldCallback = old.completeCallback!!
        f.runtime.cancel(nonce); f.pump(); assertNull(f.results.single().accountValidation)
        f.holdComplete = false; assertTrue(f.start("2".repeat(32))); f.pump()
        assertEquals("ACCOUNT_VALIDATION_READY", f.results.last().category)
        val reads = f.reads; oldCallback("true"); f.pump()
        assertEquals(2, f.results.size); assertEquals(reads, f.reads)
    }
    @Test fun validationMainCallbacksNeverReadProtectedOwnership() {
        val f = Fixture(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION)
        assertTrue(f.start()); assertEquals(0, f.reads)
        repeat(100) {
            val didWorker = f.worker.one(); val didCleanup = f.cleanup.one()
            val reads = f.reads; val didMain = f.main.one(); assertEquals(reads, f.reads)
            if (!didWorker && !didCleanup && !didMain) return@repeat
        }
        assertEquals("ACCOUNT_VALIDATION_READY", f.results.single().category)
        assertNotNull(f.results.single().accountValidation)
    }

    @Test fun capturedOwnerProofMismatchRefusesBeforeAnyPreparationOrProviderDispatch() {
        val f = Fixture(); f.ownerProof = "b".repeat(64)
        assertTrue(f.start()); f.pump()
        assertFalse(f.events.contains("prepare")); assertFalse(f.events.contains("install")); assertTrue(f.views.isEmpty())
        assertNull(f.results.single().entry); assertFalse(f.runtime.unavailable)
    }

    @Test fun nativeProjectionRejectsSupplementaryFormatCharactersButAcceptsVisibleSupplementaryText() {
        for (title in listOf("Hidden \uDB40\uDC01", "Hidden \uDB40\uDC20")) {
            val f = Fixture(); f.metadataTitle = title
            assertTrue(f.start()); f.pump()
            assertEquals("GUEST_EPISODE_RESPONSE", f.results.single().category)
            assertNull(f.results.single().entry); assertFalse(f.runtime.unavailable)
        }
        val f = Fixture(); f.metadataTitle = "Visible \uD83D\uDE00"
        assertTrue(f.start()); f.pump()
        assertEquals("EXACT_EPISODE_METADATA", f.results.single().category)
        assertEquals(f.metadataTitle, f.results.single().entry?.title)
    }

    @Test fun metadataCandidateExpiringDuringConfirmedCleanupCannotPublish() {
        val f = Fixture(); f.holdStatus = true; f.holdClear = true
        assertTrue(f.start()); f.pump()
        f.main.now += 44_500
        f.views.single().let { it.statusCallback?.invoke(it.statusValue()) }; f.pump()
        assertTrue(f.events.contains("destroy")); assertTrue(f.events.contains("clear-dispatched"))
        assertTrue(f.results.isEmpty())
        f.main.now += 501
        f.clearCallback?.invoke(); f.pump()
        assertEquals("CANCELLED", f.results.single().category)
        assertNull(f.results.single().entry); assertFalse(f.runtime.unavailable)
    }

    @Test fun finalOwnerChangeSuppressesPreviouslyValidMetadata() {
        val f = Fixture(); f.onClear = { f.matching = false }
        assertTrue(f.start()); f.pump()
        assertEquals("OWNER_CHANGED", f.results.single().category); assertNull(f.results.single().entry)
        assertTrue(f.events.contains("close-backend"))
    }

    @Test fun destructionRefusalExceptionAndErrorNeverClearOrCloseAndPoisonSharedAdmission() {
        for (failure in listOf<() -> Boolean>({ false }, { throw IllegalStateException("fixture") }, { throw AssertionError("fixture") })) {
            val f = Fixture(); f.destroy = failure
            assertTrue(f.start()); f.pump()
            assertEquals("CLEANUP_FAILED", f.results.single().category)
            assertFalse(f.events.contains("clear-dispatched")); assertFalse(f.events.contains("close-backend"))
            assertTrue(f.runtime.unavailable); assertFalse(f.start("2".repeat(32)))
        }
    }

    @Test fun uncertainClearRetainsBackendAndBlocksActivityOrServiceReplacement() {
        val f = Fixture(); f.holdClear = true
        assertTrue(f.start()); f.pump()
        assertTrue(f.runtime.unavailable); assertFalse(f.events.contains("close-backend"))
        assertFalse(f.start("2".repeat(32)))
        f.main.now += 20_001; f.pump()
        assertEquals("CLEANUP_FAILED", f.results.single().category)
        assertFalse(f.events.contains("close-backend")); assertFalse(f.start("2".repeat(32)))
        f.clearCallback?.invoke(); f.pump()
        assertEquals(1, f.results.size); assertTrue(f.runtime.unavailable)
    }

    @Test fun cancelDuringPreparationCannotCloseBackendBeforeConfirmedClear() {
        val f = Fixture(); assertTrue(f.start()); assertTrue(f.worker.one())
        f.runtime.cancel(nonce); f.pump()
        assertFalse(f.events.contains("open")); assertFalse(f.events.contains("install"))
        assertTrue(f.events.indexOf("clear-confirmed") < f.events.indexOf("close-backend"))
        assertEquals("CANCELLED", f.results.single().category)
    }

    @Test fun oldViewCallbackAndCompletionCannotCancelLaterAttempt() {
        val f = Fixture(); f.holdStatus = true; assertTrue(f.start()); f.pump()
        val old = f.views.single(); f.runtime.cancel(nonce); f.pump()
        assertTrue(f.start("2".repeat(32))); f.pump()
        val reads = f.reads
        old.failed(old, "NAVIGATION_REFUSED"); old.statusCallback?.invoke(old.statusValue()); f.pump()
        assertEquals(reads, f.reads); assertEquals(1, f.results.size)
        assertTrue(f.runtime.unavailable); assertFalse(old.currentView(old))
        f.runtime.cancel("2".repeat(32)); f.pump(); assertEquals(2, f.results.size)
    }

    @Test fun lostForegroundPulseRejectsLateProjectionWithoutMainOwnerReads() {
        val f = Fixture(); f.holdStatus = true; assertTrue(f.start()); f.pump()
        val view = f.views.single(); val before = f.reads
        f.foreground = false; f.main.now += 101
        assertTrue(f.main.one()); assertEquals(before, f.reads)
        view.statusCallback?.invoke(view.statusValue()); f.pump()
        assertEquals("CANCELLED", f.results.single().category); assertNull(f.results.single().entry)
    }

    @Test fun challengeFixedOutcomePublishesOnlyAfterFinalOwnerCheckAndConfirmedCleanupWithoutAnyNativeProjection() {
        val f = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
        assertTrue(f.start()); f.pump()
        assertEquals("CHALLENGE_VALIDATED_AND_DISCARDED", f.results.single().category)
        assertNull(f.results.single().entry); assertFalse(f.events.contains("token-body"))
        assertTrue(f.events.indexOf("destroy") < f.events.indexOf("clear-dispatched"))
        assertTrue(f.events.indexOf("clear-confirmed") < f.events.indexOf("close-backend"))
        assertTrue(f.events.lastIndexOf("check-owner") > f.events.indexOf("close-backend"))
        assertFalse(f.runtime.unavailable)
        assertEquals("AbemaMetadataRuntimeResult(status only)", f.results.single().toString())
    }

    @Test fun challengeOwnerOrForegroundLossSuppressesCandidateAndLateCallbacks() {
        val owner = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
        owner.onClear = { owner.matching = false }
        assertTrue(owner.start()); owner.pump()
        assertEquals("OWNER_CHANGED", owner.results.single().category); assertNull(owner.results.single().entry)

        val f = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
        f.holdStatus = true; assertTrue(f.start()); f.pump()
        val old = f.views.single(); val reads = f.reads
        f.foreground = false; f.main.now += 101; assertTrue(f.main.one()); assertEquals(reads, f.reads)
        old.statusCallback?.invoke(old.statusValue()); f.pump()
        assertEquals("CANCELLED", f.results.single().category); assertNull(f.results.single().entry)
        f.foreground = true; assertTrue(f.start("2".repeat(32))); f.pump()
        val after = f.reads
        old.statusCallback?.invoke(old.statusValue()); old.failed(old, "NAVIGATION_REFUSED"); f.pump()
        assertEquals(after, f.reads); assertEquals(1, f.results.size); assertTrue(f.runtime.unavailable)
        f.runtime.cancel("2".repeat(32)); f.pump(); assertEquals(2, f.results.size)
        assertTrue(f.results.all { it.category == "CANCELLED" && it.entry == null })
    }

    @Test fun challengeOriginalDeadlineAndClosedFailureCategoriesNeverPublishAConnectionOrPrivateResult() {
        val f = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
        f.holdStatus = true; f.holdClear = true; assertTrue(f.start()); f.pump()
        f.main.now += 44_500; f.views.single().let { it.statusCallback?.invoke(it.statusValue()) }; f.pump()
        assertTrue(f.results.isEmpty()); assertTrue(f.events.contains("destroy"))
        f.main.now += 501; f.clearCallback?.invoke(); f.pump()
        assertEquals("CANCELLED", f.results.single().category); assertNull(f.results.single().entry)

        for (failure in listOf("CHALLENGE_POLICY", "CHALLENGE_RESPONSE", "CHALLENGE_TIMEOUT", "CHALLENGE_TRANSPORT", "CHALLENGE_REDIRECT",
            "CHALLENGE_HTTP_401", "CHALLENGE_HTTP_403", "CHALLENGE_HTTP_404", "CHALLENGE_HTTP_410", "CHALLENGE_HTTP_429",
            "CHALLENGE_HTTP_3XX", "CHALLENGE_HTTP_4XX", "CHALLENGE_HTTP_5XX", "CHALLENGE_HTTP_OTHER")) {
            val refused = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
            refused.statusState = "REFUSED"; refused.statusFailure = failure
            assertTrue(refused.start()); refused.pump()
            assertEquals("GUEST_$failure", refused.results.single().category); assertNull(refused.results.single().entry)
            assertFalse(refused.events.contains("complete")); assertFalse(refused.runtime.unavailable)
        }
        val unexpected = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
        unexpected.statusState = "REFUSED"; unexpected.statusFailure = "CHALLENGE_PRIVATE_418"
        assertTrue(unexpected.start()); unexpected.pump(); assertEquals("STATUS_REFUSED", unexpected.results.single().category)
        for ((state, failure) in listOf("CHALLENGE" to "NONE", "CHALLENGE_VALIDATED_AND_DISCARDED" to "NONE",
            "REFUSED" to "CHALLENGE_HTTP_401")) {
            val old = Fixture(); old.statusState = state; old.statusFailure = failure
            assertTrue(old.start()); old.pump(); assertEquals("STATUS_REFUSED", old.results.single().category)
        }
    }

    @Test fun challengeDestructionAndCleanupFailurePoisonSharedAdmissionAcrossDiagnosticAndEpisodeRequests() {
        val cases = listOf<() -> Boolean>({ false }, { throw IllegalStateException("fixture") }, { throw AssertionError("fixture") })
        for (destroy in cases) {
            val f = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION); f.destroy = destroy
            assertTrue(f.start()); f.pump()
            assertEquals("CLEANUP_FAILED", f.results.single().category); assertNull(f.results.single().entry)
            assertFalse(f.events.contains("clear-dispatched")); assertFalse(f.events.contains("close-backend"))
            assertTrue(f.runtime.unavailable); assertFalse(f.start("2".repeat(32)))
            val episode = AbemaMetadataRuntimeRequest(id, AbemaMetadataRuntimeOperation.FETCH_EPISODE, "fixture-episode",
                "3".repeat(32), proof, f.main.now + 45_000) { true }
            assertFalse(f.runtime.start(episode, completed = f.results::add))
        }
        val failed = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
        failed.onClose = { throw IllegalStateException("fixture") }
        assertTrue(failed.start()); failed.pump()
        assertEquals("CLEANUP_FAILED", failed.results.single().category); assertNull(failed.results.single().entry)
        assertTrue(failed.runtime.unavailable); assertFalse(failed.start("2".repeat(32)))

        val uncertain = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION); uncertain.holdClear = true
        assertTrue(uncertain.start()); uncertain.pump(); uncertain.main.now += 20_001; uncertain.pump()
        assertEquals("CLEANUP_FAILED", uncertain.results.single().category); assertTrue(uncertain.runtime.unavailable)
        assertFalse(uncertain.events.contains("close-backend")); assertFalse(uncertain.start("2".repeat(32)))
        uncertain.clearCallback?.invoke(); uncertain.pump(); assertEquals(1, uncertain.results.size)
    }

    @Test fun tokenObservationIsOperationSpecificStatusOnlyAndPublishedAfterOwnerAndCompleteCleanup() {
        val f = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN); f.holdClear = true
        assertTrue(f.start()); f.pump()
        assertTrue(f.results.isEmpty()); assertTrue(f.runtime.unavailable)
        assertTrue(f.events.indexOf("destroy") < f.events.indexOf("clear-dispatched"))
        assertFalse(f.events.contains("close-backend"))
        f.clearCallback?.invoke(); f.pump()
        assertEquals("TOKEN_OBSERVATION_HTTP_400_FLAT_CODE_MESSAGE_REASON_CODE_AUTHORIZATION_PENDING_REASON_ERROR_REASON_UNSPECIFIED",
            f.results.single().category)
        assertNull(f.results.single().entry); assertNull(f.results.single().accountChallenge)
        assertEquals(listOf("guest", "bind", "fetch", "challenge-body", "challenge", "token-body", "token", "complete"),
            f.events.filter { it in setOf("guest", "bind", "fetch", "challenge-body", "challenge", "token-body", "token", "complete") })
        assertTrue(f.events.lastIndexOf("check-owner") > f.events.indexOf("close-backend"))
        assertFalse(f.runtime.unavailable)
    }

    @Test fun tokenOwnerForegroundAndOriginalDeadlineLossSuppressSafeCandidateAndEveryLateCallback() {
        val owner = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN)
        owner.onClear = { owner.matching = false }; assertTrue(owner.start()); owner.pump()
        assertEquals("OWNER_CHANGED", owner.results.single().category); assertNull(owner.results.single().entry)
        val f = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN); f.holdStatus = true
        assertTrue(f.start()); f.pump(); val view = f.views.single()
        f.foreground = false; f.main.now += 101; assertTrue(f.main.one())
        view.statusCallback?.invoke(view.statusValue()); f.pump()
        assertEquals("CANCELLED", f.results.single().category); assertNull(f.results.single().entry)
        f.foreground = true; assertTrue(f.start("2".repeat(32))); f.pump()
        val reads = f.reads
        view.statusCallback?.invoke(view.statusValue()); view.failed(view, "RESOURCE_REFUSED"); f.pump()
        assertEquals(reads, f.reads); assertEquals(1, f.results.size)
        f.runtime.cancel("2".repeat(32)); f.pump(); assertEquals("CANCELLED", f.results.last().category)

        val deadline = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN)
        deadline.holdStatus = true; deadline.holdClear = true; assertTrue(deadline.start()); deadline.pump()
        deadline.main.now += 44_500; deadline.views.single().let { it.statusCallback?.invoke(it.statusValue()) }; deadline.pump()
        assertTrue(deadline.results.isEmpty()); deadline.main.now += 501; deadline.clearCallback?.invoke(); deadline.pump()
        assertEquals("CANCELLED", deadline.results.single().category)
    }

    @Test fun nativeTokenBoundaryRejectsExtraPrivateFieldsUnknownValuesAndImpossibleSuccessSchemaAcrossOperations() {
        // The page's token reply names only its closed HTTP category and why
        // it did not read a body; the core reads a refusal body (#1300).
        fun reply(http: String, schema: String? = null) = JSONObject().put("http", http).apply { if (schema != null) put("schema", schema) }
        for ((reply, body) in listOf(reply("HTTP_400").put("message", "PRIVATE_MESSAGE") to "{}",
            reply("HTTP_418_PRIVATE") to "{}", reply("HTTP_2XX_UNEXPECTED") to "{}",
            reply("HTTP_400", "PRIVATE_SCHEMA") to "", reply("HTTP_400", "NOT_READ") to "{\"code\":16}",
            reply("HTTP_400", "OVERSIZED") to "{}", reply("HTTP_400").put("schema", 0) to "",
            reply("HTTP_2XX_UNEXPECTED", "OVERSIZED") to "", JSONObject() to "{}")) {
            val f = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN); f.tokenReply = reply; f.tokenBody = body
            assertTrue(f.start()); f.pump(); assertEquals("STATUS_REFUSED", f.results.single().category)
            assertNull(f.results.single().entry); assertFalse(f.results.single().category.contains("PRIVATE"))
            assertFalse(f.events.contains("complete"))
        }
        val observation = JSONObject().put("state", AbemaDeviceTokenObservation.STATE).put("failure", "NONE")
            .put("http", "HTTP_400").put("schema", "FLAT_CODE_MESSAGE_REASON").put("code", "AUTHORIZATION_PENDING")
            .put("reason", "ERROR_REASON_UNSPECIFIED")
        for (operation in AbemaMetadataRuntimeOperation.entries) {
            val f = Fixture(operation); f.statusOverride = observation
            assertTrue(f.start()); f.pump(); assertEquals("STATUS_REFUSED", f.results.single().category)
        }
        for ((reply, body, category) in listOf(
            Triple(reply("HTTP_2XX_UNEXPECTED", "NOT_READ"), "", "HTTP_2XX_UNEXPECTED_NOT_READ_CODE_NOT_OBSERVED_REASON_NOT_OBSERVED"),
            Triple(reply("HTTP_3XX", "NOT_READ"), "", "HTTP_3XX_NOT_READ_CODE_NOT_OBSERVED_REASON_NOT_OBSERVED"),
            Triple(reply("HTTP_429", "OVERSIZED"), "", "HTTP_429_OVERSIZED_CODE_UNVERIFIED_REASON_UNVERIFIED"),
            Triple(reply("HTTP_5XX", "INVALID_UTF8"), "", "HTTP_5XX_INVALID_UTF8_CODE_UNVERIFIED_REASON_UNVERIFIED"),
            Triple(reply("HTTP_401"), "{\"code\":16,\"code\":16}", "HTTP_401_MALFORMED_CODE_UNVERIFIED_REASON_UNVERIFIED"),
            Triple(reply("HTTP_403"), "{\"code\":true}", "HTTP_403_UNVERIFIED_CODE_UNVERIFIED_REASON_UNVERIFIED"),
            Triple(reply("HTTP_404"), "{\"code\":999,\"message\":\"PRIVATE\"}", "HTTP_404_FLAT_CODE_MESSAGE_CODE_UNRECOGNIZED_REASON_ABSENT"),
            Triple(reply("HTTP_410"), "{}", "HTTP_410_EMPTY_CODE_ABSENT_REASON_ABSENT"))) {
            val f = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN); f.tokenReply = reply; f.tokenBody = body
            assertTrue(f.start()); f.pump(); assertEquals("TOKEN_OBSERVATION_$category", f.results.single().category)
            assertNull(f.results.single().entry); assertTrue(f.events.contains("complete"))
        }
    }

    @Test fun tokenClosedFailuresNeverBecomeAChallengeOrAccountResultAndOtherOperationsRefuseThem() {
        for (failure in listOf("TOKEN_POLICY", "TOKEN_RESPONSE", "TOKEN_TIMEOUT", "TOKEN_TRANSPORT", "TOKEN_REDIRECT", "TOKEN_CHALLENGE_EXPIRED")) {
            val f = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN)
            f.statusState = "REFUSED"; f.statusFailure = failure
            assertTrue(f.start()); f.pump(); assertEquals("GUEST_$failure", f.results.single().category)
            assertNull(f.results.single().entry); assertFalse(f.events.contains("complete"))
            val old = Fixture(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
            old.statusState = "REFUSED"; old.statusFailure = failure
            assertTrue(old.start()); old.pump(); assertEquals("STATUS_REFUSED", old.results.single().category)
        }
        val unknown = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN)
        unknown.statusState = "REFUSED"; unknown.statusFailure = "TOKEN_PRIVATE_ERROR"
        assertTrue(unknown.start()); unknown.pump(); assertEquals("STATUS_REFUSED", unknown.results.single().category)
    }

    @Test fun tokenCleanupFailureRetainsAndPoisonsAdmissionIncludingEpisodeAndChallengeRequests() {
        for (destroy in listOf<() -> Boolean>({ false }, { throw IllegalStateException("fixture") }, { throw AssertionError("fixture") })) {
            val f = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN); f.destroy = destroy
            assertTrue(f.start()); f.pump(); assertEquals("CLEANUP_FAILED", f.results.single().category)
            assertNull(f.results.single().entry); assertFalse(f.events.contains("clear-dispatched")); assertFalse(f.events.contains("close-backend"))
            assertTrue(f.runtime.unavailable); assertFalse(f.start("2".repeat(32)))
            val episode = AbemaMetadataRuntimeRequest(id, AbemaMetadataRuntimeOperation.FETCH_EPISODE, "fixture-episode",
                "3".repeat(32), proof, f.main.now + 45_000) { true }
            assertFalse(f.runtime.start(episode, completed = f.results::add))
            val challenge = AbemaMetadataRuntimeRequest(id, AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION,
                nonce = "4".repeat(32), deadlineElapsedMs = f.main.now + 45_000, canRemainActive = { true })
            assertFalse(f.runtime.start(challenge, completed = f.results::add))
        }
        val failed = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN)
        failed.onClose = { throw IllegalStateException("fixture") }; assertTrue(failed.start()); failed.pump()
        assertEquals("CLEANUP_FAILED", failed.results.single().category); assertTrue(failed.runtime.unavailable)
        val uncertain = Fixture(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN); uncertain.holdClear = true
        assertTrue(uncertain.start()); uncertain.pump(); uncertain.main.now += 20_001; uncertain.pump()
        assertEquals("CLEANUP_FAILED", uncertain.results.single().category); assertFalse(uncertain.events.contains("close-backend"))
        uncertain.clearCallback?.invoke(); uncertain.pump(); assertEquals(1, uncertain.results.size)
    }
}
