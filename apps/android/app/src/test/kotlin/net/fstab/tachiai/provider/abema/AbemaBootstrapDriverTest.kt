package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaBootstrapSlotAccount
import net.fstab.tachiai.core.AbemaBootstrapReadException
import net.fstab.tachiai.core.abemaAppVersion
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

// Kotlin drives the native bootstrap page with the shared core (#1300). The
// page here is scripted; every answer is synthetic.
class AbemaBootstrapDriverTest {
    private val now = 1_800_000_000_000L
    private val future = now / 1000 + 600
    private val token = "TEST_MEDIA+/="
    private val encoded = "TEST_MEDIA%2B%2F%3D"
    private val custom = "81376844-f976-481e-a84e-cc25d39b0b33"
    private val license = "https://license.p-c3-e.abema-tv.com/abematv-dash"
    private val mediaTokenUrl = "https://api.p-c3-e.abema-tv.com/v1/media/token?osName=pc&osVersion=1.0.0&osLang=ja-JP" +
        "&osTimezone=Asia%2FTokyo&appVersion=${abemaAppVersion()}"

    private inner class Page(val answers: MutableMap<String, String>) : AbemaBootstrapPage {
        val calls = mutableListOf<Pair<String, List<Any?>>>()
        var step: String? = "token"
        /** A replay's license configuration, as the provider builds it. */
        var replayLicense = "$license?t=$encoded&ct=program&cid=fixture-episode"
        private val held = mutableMapOf<Int, String>()
        private var handles = 0
        var results = mutableMapOf<String, String?>()
        var stopped = false

        private fun hold(text: String): String { held[++handles] = text; return handles.toString() }
        override fun call(function: String, arguments: List<Any?>, onResult: (String?) -> Unit) {
            calls += function to arguments
            if (stopped && function != "refuse") { onResult("null"); return }
            onResult(when (function) {
                "step" -> step?.let(JSONObject::quote) ?: "null"
                "reply" -> held[arguments[0] as Int]?.let {
                    JSONObject.quote(JSONObject().put("state", "DONE").put("length", it.length).toString())
                } ?: "null"
                "body" -> held[arguments[0] as Int]?.let { JSONObject.quote(it.substring(arguments[1] as Int)) } ?: "null"
                "release" -> { held.remove(arguments[0] as Int); "null" }
                "refuse" -> { stopped = true; JSONObject.quote("REFUSED") }
                "regionCheck" -> hold("")
                "locale" -> JSONObject.quote(JSONObject().put("language", "ja-JP").put("timeZone", "Asia/Tokyo").toString())
                // The page echoes a legacy license URL, or reads a replay's from the provider.
                "license" -> JSONObject.quote(JSONObject().put("uri", arguments[0] as String? ?: replayLicense).toString())
                "ready" -> JSONObject.quote("READY")
                in results -> results[function]
                else -> answers[function]?.let(::hold) ?: "null"
            })
        }
        fun names() = calls.map { it.first }.filter { it !in setOf("reply", "body", "release", "step") }
        fun refusal() = calls.lastOrNull { it.first == "refuse" }?.second
    }

    private val main = object : AbemaBootstrapMain {
        override fun post(action: () -> Unit) = action()
        override fun delay(millis: Long, action: () -> Unit) = action()
    }

    private fun driver(source: AbemaBootstrapSource, page: Page, account: AbemaBootstrapSlotAccount? = null,
        failures: MutableList<Throwable> = mutableListOf()) =
        AbemaBootstrapDriver(source, page, main, { it.run() }, { true }, { account }, { now }, { failures += it })

    private fun program(id: String, vararg extra: Pair<String, Any>) = JSONObject().put("id", id)
        .put("playback", JSONObject().put("arin", "TEST_ARIN")).put("label", JSONObject().put("free", true))
        .put("freeEndAt", future).put("terms", JSONArray().put(JSONObject().put("onDemandType", 3).put("endAt", future + 60)))
        .apply { for ((key, value) in extra) put(key, value) }.toString()

    private fun region(status: Boolean = false) = "<script>window.__CLIENT_REGION__=" + JSONObject()
        .put("isAllowed", true).put("status", status).put("isoCountryCode", "JP").put("divisionCode", 0)
        .put("cdnURL", "https://ds-glb-linear-abematv.akamaized.net/region") + ";</script>"

    private fun channels(id: String, opened: Boolean = true) = JSONObject().put("channels", JSONArray().put(JSONObject()
        .put("id", id).put("viewingOpened", opened).put("playback", JSONObject()
            .put("dash", "https://ds-linear-abematv.akamaized.net/channel/$id/1080/playlist.mpd")))).toString()

    private fun slot(startAt: Long, endAt: Long, vararg extra: Pair<String, Any>) = JSONObject().put("slot", JSONObject()
        .put("id", "SLOT_1").put("channelId", "abema-news").put("startAt", startAt).put("endAt", endAt)
        .put("timeshiftEndAt", future + 3600).put("timeshiftFreeEndAt", future)
        .put("flags", JSONObject().put("timeshift", true).put("timeshiftFree", true))
        .put("broadcastRegionPolicies", JSONObject().put("linear", 1).put("timeshift", 1))
        .put("playback", JSONObject().put("dash", "https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd"))
        .apply { for ((key, value) in extra) put(key, value) }).toString()

    // The page's replay selection (#1373): the selected and advertised
    // manifests, the provider's manifest-query pairs and the stream's facts.
    private fun replaySource(uri: String, advertised: String, query: List<Pair<String, String>> = emptyList(),
        adMode: String = "CSAI", systemId: String = custom, rawKey: Boolean = false, technology: String = "dash") =
        JSONObject().put("uri", uri).put("advertised", advertised)
            .put("manifestQuery", JSONArray().apply { for ((name, value) in query) put(JSONObject().put("name", name).put("value", value)) })
            .put("stream", JSONObject().put("technology", technology).put("systemId", systemId).put("rawKey", rawKey)
                .put("adMode", adMode)).toString()

    @Test fun configuredReplayHandsThePageOnlyWhatEachStepNeeds() {
        val id = "fixture-episode"
        val page = Page(mutableMapOf("token" to """{"token":"$token","expiresAt":1}""", "program" to program(id,
            "timelineThumbComponent" to JSONObject().put("extension", "png")
                .put("urlPrefix", "https://image.p-c2-x.abema-tv.com/media/programs/$id/rec_1/timeline"))))
        page.answers["programSource"] = replaySource("https://ds-vod-abematv.akamaized.net/program/$id/manifest.mpd?t=$encoded&enc=clear",
            "https://ds-vod-abematv.akamaized.net/program/$id/manifest.mpd")
        page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
        val driver = driver(AbemaBootstrapSource.Replay(id, true), page)
        driver.start()
        assertEquals(listOf("locale", "token", "mediaToken", "program", "programSource", "license", "ready"), page.names())
        // Each request is the shared core's URL (#1374), with its answer limit (#1554).
        assertEquals(listOf<Any?>(mediaTokenUrl, 64 * 1024), page.calls.single { it.first == "token" }.second)
        assertEquals(listOf<Any?>(token, abemaAppVersion()), page.calls.single { it.first == "mediaToken" }.second)
        assertEquals(listOf<Any?>("https://api.p-c3-e.abema-tv.com/v1/video/programs/$id", 512 * 1024),
            page.calls.single { it.first == "program" }.second)
        // The program answer stays held for the provider's DTO; its handle comes back.
        assertEquals(listOf<Any?>(2, "TEST_ARIN", future * 1000, "https://image.p-c2-x.abema-tv.com/media/programs/$id/rec_1/timeline",
            "https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/TEST_ARIN"),
            page.calls.single { it.first == "programSource" }.second)
        assertEquals(listOf<Any?>(null), page.calls.single { it.first == "license" }.second)
        assertFalse(page.calls.any { it.first == "release" && it.second == listOf<Any?>(2) })
        assertNull(page.refusal())
        assertTrue(driver.done)
    }

    @Test fun refusalsNameThePageSClosedPhaseAndCategory() {
        val id = "fixture-episode"
        for ((body, refusal) in listOf(
            program(id, "label" to JSONObject().put("free", false)) to listOf<Any?>("REPLAY_FREE", "UNKNOWN"),
            program(id, "rentalInfo" to JSONObject()) to listOf<Any?>("REPLAY_RENTAL", "UNKNOWN"),
            program(id, "playback" to JSONObject().put("arin", "..")) to listOf<Any?>(null, "UNKNOWN"),
            "{\"id\":" to listOf<Any?>(null, "RESPONSE_VALIDATION_REFUSED"))) {
            val page = Page(mutableMapOf("token" to """{"token":"$token"}""", "program" to body))
            page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
            driver(AbemaBootstrapSource.Replay(id, true), page).start()
            assertEquals(refusal, page.refusal())
            assertFalse("programSource" in page.names())
        }
        for (body in listOf("{}", """{"token":""}""", "[]", """{"token":"a b"}""")) {
            val page = Page(mutableMapOf("token" to body))
            driver(AbemaBootstrapSource.Replay(id, true), page).start()
            assertEquals(listOf<Any?>(null, "UNKNOWN"), page.refusal())
        }
        val malformed = Page(mutableMapOf("token" to """{"token":"a","token":"b"}"""))
        driver(AbemaBootstrapSource.Replay(id, true), malformed).start()
        assertEquals(listOf<Any?>(null, "RESPONSE_VALIDATION_REFUSED"), malformed.refusal())
    }

    @Test fun replaysPlayEveryDirectAdModeAndTheProviderSManifestQuery() {
        val id = "fixture-episode"
        val advertised = "https://ds-vod-abematv.akamaized.net/program/$id/manifest.mpd"
        for (answer in listOf(replaySource("$advertised?t=$encoded&enc=clear", advertised, adMode = "NONE"),
            replaySource("$advertised?t=$encoded&enc=clear", advertised, adMode = "ABEMA_DEFAULT"),
            replaySource("$advertised?utc_timing=true&t=$encoded&enc=clear", advertised, listOf("utc_timing" to "true")),
            replaySource("$advertised?aa=1&mh=1080&t=$encoded&enc=clear", "$advertised?aa=1", listOf("mh" to "1080")))) {
            val page = Page(mutableMapOf("token" to """{"token":"$token"}""", "program" to program(id), "programSource" to answer))
            page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
                driver(AbemaBootstrapSource.Replay(id, true), page).start()
            assertNull(page.refusal())
            assertTrue("ready" in page.names())
        }
    }

    @Test fun aReplayLicenseOutsideItsEpisodeOrTokenNeverBecomesReady() {
        val id = "fixture-episode"
        val advertised = "https://ds-vod-abematv.akamaized.net/program/$id/manifest.mpd"
        for (configuration in listOf("$license?t=$encoded&ct=program&cid=other", "$license?t=OTHER&ct=program&cid=$id",
            "$license?t=$encoded&ct=channel&cid=$id", "https://license.example/abematv-dash?t=$encoded&ct=program&cid=$id")) {
            val page = Page(mutableMapOf("token" to """{"token":"$token"}""", "program" to program(id),
                "programSource" to replaySource("$advertised?t=$encoded&enc=clear", advertised)))
            page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
            page.replayLicense = configuration
            driver(AbemaBootstrapSource.Replay(id, true), page).start()
            assertEquals(listOf<Any?>(null, "UNKNOWN"), page.refusal())
            assertFalse("ready" in page.names())
        }
    }

    @Test fun refusedSelectedSourcesNeverReachTheLicense() {
        val id = "fixture-episode"
        val advertised = "https://ds-vod-abematv.akamaized.net/program/$id/manifest.mpd"
        for (answer in listOf(replaySource("$advertised?t=OTHER&enc=clear", advertised),
            replaySource("https://ds-vod-abematv.akamaized.net/program/other/manifest.mpd?t=$encoded&enc=clear", advertised),
            // The shared core's binding (#1373): the advertised manifest, the
            // provider's manifest-query pairs, the token and ClearKey only.
            replaySource("$advertised?t=$encoded", advertised),
            replaySource("$advertised?t=$encoded&enc=clear", "https://ds-vod-abematv.akamaized.net/program/$id/other.mpd"),
            replaySource("$advertised?extra=1&t=$encoded&enc=clear", advertised),
            replaySource("$advertised?utc_timing=false&t=$encoded&enc=clear", advertised, listOf("utc_timing" to "true")),
            replaySource("$advertised?t=$encoded&enc=clear", advertised, listOf("utc_timing" to "true")),
            // And its stream rule: custom Clear Key DASH, not raw-key, a direct ad mode.
            replaySource("$advertised?t=$encoded&enc=clear", advertised, adMode = "MEDIATAILOR"),
            replaySource("$advertised?t=$encoded&enc=clear", advertised, systemId = "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"),
            replaySource("$advertised?t=$encoded&enc=clear", advertised, rawKey = true),
            replaySource("$advertised?t=$encoded&enc=clear", advertised, technology = "hls"),
            JSONObject().put("uri", "$advertised?t=$encoded&enc=clear").toString())) {
            val page = Page(mutableMapOf("token" to """{"token":"$token"}""", "program" to program(id),
                "programSource" to answer))
            page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
            driver(AbemaBootstrapSource.Replay(id, true), page).start()
            assertEquals(listOf<Any?>(null, "UNKNOWN"), page.refusal())
            assertFalse("license" in page.names())
        }
    }

    @Test fun channelRefusalsNameDiagnosticPhasesOnlyInDiagnosticMode() {
        for (diagnostic in listOf(false, true)) {
            val page = Page(mutableMapOf("token" to """{"token":"$token"}""", "channels" to channels("other")))
            page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
            driver(AbemaBootstrapSource.Channel("abema-news", true, diagnostic, false), page).start()
            assertEquals(listOf<Any?>(if (diagnostic) "CHANNEL_SELECTION_REFUSED" else null, "UNKNOWN"), page.refusal())
            val closed = Page(mutableMapOf("token" to """{"token":"$token"}""", "channels" to channels("abema-news", false)))
            closed.results["mediaToken"] = JSONObject.quote("ACCEPTED")
            driver(AbemaBootstrapSource.Channel("abema-news", true, diagnostic, false), closed).start()
            assertEquals(listOf<Any?>("CHANNEL_UNAVAILABLE", "UNKNOWN"), closed.refusal())
        }
    }

    @Test fun theSampleChannelListIsReadToTheCoreSampleLimit() {
        val page = Page(mutableMapOf("token" to """{"token":"$token"}""", "channels" to channels("other")))
        page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
        driver(AbemaBootstrapSource.Channel("abema-news", false, false, false), page).start()
        // The historical sample's list may be longer than a configured channel's (#1554).
        assertEquals(listOf<Any?>("https://api.abema.io/v1/channels", 1024 * 1024),
            page.calls.single { it.first == "channels" }.second)
    }

    @Test fun modernChannelHandsTheRegionObjectAndChecksTheReturnedDeviceId() {
        val playlist = "https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd"
        for ((query, dtid, refused) in listOf(Triple("&dtid=SYNTHETIC", "SYNTHETIC", false),
            Triple("&dtid=OTHER", "SYNTHETIC", true), Triple("", null, false))) {
            val page = Page(mutableMapOf("token" to """{"token":"$token"}""", "region" to region(true),
                "context" to JSONObject().put("division", JSONObject.NULL).put("dtid", dtid ?: JSONObject.NULL).toString(),
                "modernChannels" to channels("abema-news", false)))
            page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
            page.results["channelSource"] = JSONObject.quote(JSONObject().put("uri",
                "$playlist?t=$encoded&enc=clear&dt=pc_chrome&ut=1$query").put("dtid", dtid ?: JSONObject.NULL).toString())
            driver(AbemaBootstrapSource.Channel("abema-news", true, true, true), page).start()
            assertEquals(listOf("locale", "token", "mediaToken", "region", "regionCheck", "context", "modernChannels",
                "channelSource") + if (refused) listOf("refuse") else listOf("license", "ready"), page.names())
            // The modern channel list is the core's URL for the provider's division and device type ID.
            assertEquals(listOf<Any?>("https://api.p-c3-e.abema-tv.com/v1/channels" + if (dtid == null) "" else "?dtid=$dtid",
                512 * 1024), page.calls.single { it.first == "modernChannels" }.second)
            assertEquals(listOf<Any?>("https://ds-glb-linear-abematv.akamaized.net/region", 4096),
                page.calls.single { it.first == "regionCheck" }.second)
            assertEquals(listOf<Any?>("https://abema.tv/now-on-air/abema-news", 512 * 1024),
                page.calls.single { it.first == "region" }.second)
            val handed = JSONObject(page.calls.single { it.first == "context" }.second.single() as String)
            assertEquals("JP", handed.getString("isoCountryCode"))
        }
    }

    @Test fun slotsWaitPlayLiveOrHandTheirAdvertisedPlaylists() {
        fun run(body: String, account: AbemaBootstrapSlotAccount? = null, continuous: Boolean = false): Page {
            val page = Page(mutableMapOf("token" to """{"token":"$token"}""", "region" to region(), "slot" to body,
                "channels" to channels("abema-news")))
            page.results["mediaToken"] = JSONObject.quote("ACCEPTED")
            page.results["linear"] = JSONObject.quote("LEGACY")
            page.results["slotSource"] = JSONObject.quote(JSONObject().put("uri",
                "https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd?t=$encoded&enc=clear&dt=pc_chrome&ut=1&ccf=0").toString())
            page.results["channelSource"] = JSONObject.quote(JSONObject().put("uri",
                "https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd?t=$encoded&enc=clear&dt=pc_chrome&ut=1")
                .put("dtid", JSONObject.NULL).toString())
            driver(AbemaBootstrapSource.Slot("abema-news", "SLOT_1", continuous), page, account).start()
            return page
        }
        val waiting = run(slot(now / 1000 + 60, now / 1000 + 3600))
        assertEquals(listOf<Any?>("SLOT_NOT_STARTED", "UNKNOWN", now / 1000 + 60), waiting.refusal())
        val ended = run(slot(now / 1000 - 7200, now / 1000 - 3600))
        assertEquals(listOf<Any?>("""{"dash":"https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd"}""", false,
            future * 1000, null), ended.calls.single { it.first == "slotSource" }.second)
        assertEquals("ready", ended.names().last())
        // An ended slot's license names the slot; a live one's its channel.
        assertEquals(listOf<Any?>("$license?t=$encoded&cid=SLOT_1&ct=slot"), ended.calls.single { it.first == "license" }.second)
        assertEquals(listOf<Any?>("https://api.p-c3-e.abema-tv.com/v1/media/slots/SLOT_1?include=payperview", 512 * 1024),
            ended.calls.single { it.first == "slot" }.second)
        val linear = run(slot(now / 1000 - 60, now / 1000 + 3600), continuous = true)
        assertEquals(listOf("locale", "token", "mediaToken", "region", "slot", "linear", "channels", "channelSource", "license",
            "ready"), linear.names())
        assertEquals(listOf<Any?>("$license?t=$encoded&cid=abema-news&ct=channel"), linear.calls.single { it.first == "license" }.second)
        assertEquals(listOf<Any?>("https://api.abema.io/v1/channels", 512 * 1024), linear.calls.single { it.first == "channels" }.second)
        // A continuous run's lapsed Premium still plays live but refuses a slot past it.
        val lapsed = AbemaBootstrapSlotAccount(now, null, emptyList())
        assertEquals("ready", run(slot(now / 1000 - 60, now / 1000 + 3600), lapsed, true).names().last())
        assertEquals(listOf<Any?>(null, "TIMER_EXPIRED"), run(slot(now / 1000 - 7200, now / 1000 - 3600), lapsed, true).refusal())
        // Chase authorities count only while their candidate is current.
        val chase = slot(now / 1000 - 60, now / 1000 + 3600, "flags" to JSONObject().put("chasePlay", true),
            "chasePlayFeatureAuthorityIds" to JSONArray().put("A"),
            "chasePlayback" to JSONObject().put("dash", "https://vod-abematv.akamaized.net/chase/SLOT_1/playlist.mpd"))
        assertEquals(true, run(chase, AbemaBootstrapSlotAccount(null, now + 1, listOf("A")))
            .calls.single { it.first == "slotSource" }.second[1])
        assertEquals(listOf<Any?>("SLOT_WINDOW", "UNKNOWN"), run(chase, AbemaBootstrapSlotAccount(null, now, listOf("A"))).refusal())
    }

    @Test fun aStoppedPageOrUnreadableResultEndsDrivingWithoutAnotherRequest() {
        val stopped = Page(mutableMapOf("token" to """{"token":"$token"}"""))
        stopped.results["mediaToken"] = "null"
        val driver = driver(AbemaBootstrapSource.Replay("fixture-episode", true), stopped)
        driver.start()
        assertTrue(driver.done); assertNull(stopped.refusal()); assertFalse("program" in stopped.names())
        val garbled = Page(mutableMapOf("token" to """{"token":"$token"}""", "program" to program("fixture-episode")))
        garbled.results["mediaToken"] = JSONObject.quote("ACCEPTED")
        garbled.results["programSource"] = JSONObject.quote("not a handle")
        val failures = mutableListOf<Throwable>()
        driver(AbemaBootstrapSource.Replay("fixture-episode", true), garbled, failures = failures).start()
        assertEquals(listOf<Any?>(null, "UNKNOWN"), garbled.refusal())
        assertFalse("license" in garbled.names())
    }

    @Test fun startWaitsForTheTokenStepAndRunsOnce() {
        val page = Page(mutableMapOf("token" to """{"token":"$token"}"""))
        page.step = null
        val driver = driver(AbemaBootstrapSource.Replay("fixture-episode", true), page)
        driver.start(); driver.start()
        assertEquals(listOf("step", "step"), page.calls.map { it.first })
        page.step = "token"; page.results["mediaToken"] = "null"
        driver.start(); driver.start()
        assertEquals(1, page.calls.count { it.first == "token" })
    }

    @Test fun everyReadRefusalHasOneClosedPageRefusal() {
        val diagnostic = mapOf(
            AbemaBootstrapReadException.ChannelEnvelope() to "CHANNEL_ENVELOPE_REFUSED",
            AbemaBootstrapReadException.ChannelSelection() to "CHANNEL_SELECTION_REFUSED",
            AbemaBootstrapReadException.ChannelPlaylist() to "CHANNEL_PLAYLIST_REFUSED",
            AbemaBootstrapReadException.ChannelDrm() to "CHANNEL_DRM_REFUSED",
            AbemaBootstrapReadException.ChannelAlternate() to "CHANNEL_ALTERNATE_REFUSED")
        for ((error, phase) in diagnostic) {
            assertEquals(AbemaBootstrapPageRefusal(phase, "UNKNOWN"), abemaBootstrapReadRefusal(error, true))
            assertEquals(AbemaBootstrapPageRefusal(null, "UNKNOWN"), abemaBootstrapReadRefusal(error, false))
        }
        val phases = mapOf(
            AbemaBootstrapReadException.ReplayFree() to "REPLAY_FREE", AbemaBootstrapReadException.ReplayWindow() to "REPLAY_WINDOW",
            AbemaBootstrapReadException.ReplayRental() to "REPLAY_RENTAL", AbemaBootstrapReadException.ReplayPrecedence() to "REPLAY_PRECEDENCE",
            AbemaBootstrapReadException.ReplayDevice() to "REPLAY_DEVICE", AbemaBootstrapReadException.ReplayTrial() to "REPLAY_TRIAL",
            AbemaBootstrapReadException.ReplayPartner() to "REPLAY_PARTNER",
            AbemaBootstrapReadException.ReplayExternalContent() to "REPLAY_EXTERNAL_CONTENT",
            AbemaBootstrapReadException.ReplayExternalProvider() to "REPLAY_EXTERNAL_PROVIDER",
            AbemaBootstrapReadException.ReplayAuthorities() to "REPLAY_AUTHORITIES", AbemaBootstrapReadException.ReplayTerms() to "REPLAY_TERMS",
            AbemaBootstrapReadException.SlotFree() to "SLOT_FREE", AbemaBootstrapReadException.SlotRestrictions() to "SLOT_RESTRICTIONS",
            AbemaBootstrapReadException.SlotWindow() to "SLOT_WINDOW", AbemaBootstrapReadException.SlotSource() to "SOURCE",
            AbemaBootstrapReadException.ChannelUnavailable() to "CHANNEL_UNAVAILABLE")
        for ((error, phase) in phases) for (mode in listOf(false, true))
            assertEquals(AbemaBootstrapPageRefusal(phase, "UNKNOWN"), abemaBootstrapReadRefusal(error, mode))
        assertEquals(AbemaBootstrapPageRefusal(null, "RESPONSE_VALIDATION_REFUSED"),
            abemaBootstrapReadRefusal(AbemaBootstrapReadException.Validation(), true))
        assertEquals(AbemaBootstrapPageRefusal(null, "UNKNOWN"), abemaBootstrapReadRefusal(AbemaBootstrapReadException.Refused(), true))
        assertEquals(AbemaBootstrapPageRefusal(null, "TIMER_EXPIRED"),
            abemaBootstrapReadRefusal(AbemaBootstrapReadException.PremiumLapsed(), false))
    }

    @Test fun argumentsAreJsonLiterals() {
        assertEquals("\"a\\\"b\",null,true,5,-7", abemaBootstrapArguments(listOf("a\"b", null, true, 5, -7L)))
        assertThrows(IllegalArgumentException::class.java) { abemaBootstrapArguments(listOf(1.5)) }
    }
}
