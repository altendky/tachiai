package net.fstab.tachiai.provider.abema

import android.content.ComponentName
import android.app.Application
import android.os.Build
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.feature.diagnostic.AbemaGuestBootstrapActivity
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assert.*
import org.junit.Test
import org.junit.Assume.assumeTrue

// Synthetic owned runtime only; no provider module, network, saved-store
// mutation, cookie inspection/deletion or actual provider challenge.
class AbemaMetadataRuntimeDeviceTest {
    private fun guestInstrumentation() = InstrumentationRegistry.getInstrumentation().also { instrumentation ->
        // Default instrumentation must skip before any WebView/CookieManager
        // API. A test-only target-process override is required for these cases.
        assumeTrue(Build.VERSION.SDK_INT >= 28)
        assumeTrue(Application.getProcessName() == "${instrumentation.targetContext.packageName}:abema_guest_bootstrap")
        instrumentation.runOnMainSync { configureAbemaMetadataRuntimeProfile(instrumentation.targetContext) }
    }

    @Test fun diagnosticEntryHasSeparateProcessAndRuntimeDisablesStorageCookiesAndPermissions() {
        val instrumentation = guestInstrumentation()
        val context = instrumentation.targetContext
        val info = context.packageManager.getActivityInfo(ComponentName(context, AbemaGuestBootstrapActivity::class.java), 0)
        assertEquals("${context.packageName}:abema_guest_bootstrap", info.processName)
        assertTrue(info.exported) // Explicit debug adb entry, no intent-filter/autostart.
        assertEquals("abema-guest-bootstrap", AbemaMetadataRuntimePolicy.PROFILE_SUFFIX)
        instrumentation.runOnMainSync {
            val cookies = CookieManager.getInstance()
            val view = WebView(context)
            try {
                configureAbemaMetadataWebView(view)
                assertFalse(cookies.acceptCookie()); assertFalse(cookies.acceptThirdPartyCookies(view))
                assertFalse(view.settings.domStorageEnabled)
                assertFalse(view.settings.allowFileAccess); assertFalse(view.settings.allowContentAccess)
                assertFalse(view.settings.javaScriptCanOpenWindowsAutomatically)
                assertFalse(view.settings.supportMultipleWindows())
                assertEquals(WebSettings.MIXED_CONTENT_NEVER_ALLOW, view.settings.mixedContentMode)
                assertEquals(WebSettings.LOAD_NO_CACHE, view.settings.cacheMode)
                assertTrue(view.settings.mediaPlaybackRequiresUserGesture)
            } finally { view.destroy() }
        }
    }

    @Test fun actualOwnedJavaScriptPreparesAndDiscardsOnlySyntheticGuestWithoutAnyNetwork() {
        ownedRuntime("GUEST_ONLY", "PREPARED", 1)
    }

    @Test fun actualOwnedJavaScriptBindsOnlyMatchingSyntheticServerProfileWithNetworkingBlocked() {
        ownedRuntime("VERIFY_PROFILE", "GUEST_PROFILE_BOUND", 2)
    }

    @Test fun actualOwnedJavaScriptVerifiesOnlyExactSyntheticEpisodeWithNetworkingBlocked() {
        ownedRuntime("VERIFY_EPISODE", "EXACT_EPISODE_METADATA", 2)
    }

    @Test fun actualOwnedJavaScriptProjectsOnlyTwoRequestedSyntheticEpisodesWithNetworkingBlocked() {
        for (id in listOf("fixture-A_123", "fixture-B_456"))
            ownedRuntime("FETCH_EPISODE", "EXACT_EPISODE_METADATA", 2, id)
    }

    @Test fun actualOwnedJavaScriptProjectsOnlyTwoRequestedSeriesPagesWithNetworkingBlocked() {
        for (id in listOf("fixture-series-A", "fixture-series-B"))
            ownedRuntime("FETCH_SERIES", "EXACT_SERIES_PAGE", 4,
                seriesRequest = AbemaSeriesPageRequest(id))
        ownedRuntime("FETCH_SERIES", "EXACT_SERIES_PAGE", 2,
            seriesRequest = AbemaSeriesPageRequest("fixture-series-A", 20, "fixture-series-A_s1", "fixture-series-A_eg1", listOf(1)))
    }
    @Test fun actualOwnedJavaScriptProjectsOnlyTwoExactSlotParentsWithNetworkingBlocked() {
        for (slot in listOf(AbemaSlotRequest("channel-A", "slot-A"), AbemaSlotRequest("channel-B", "slot-B")))
            ownedRuntime("FETCH_SLOT", "EXACT_SLOT_METADATA", 2, slotRequest = slot)
    }
    @Test fun actualOwnedJavaScriptProjectsOnlyPublicScheduleIdentitiesWithNetworkingBlocked() {
        ownedRuntime("FETCH_SCHEDULE", "SCHEDULE_SNAPSHOT", 2)
    }
    @Test fun actualOwnedJavaScriptProjectsSummaryAndDetailAndExactSeasonWithNetworkingBlocked() {
        ownedRuntime("FETCH_SEARCH", "SEARCH_PAGE", 2, searchRequest = AbemaSearchRequest("Public 雪 + /"))
        ownedRuntime("FETCH_SEARCH", "SEARCH_PAGE", 2, searchRequest = AbemaSearchRequest("Public 雪 + /", "episode", 20))
        ownedRuntime("FETCH_SERIES", "EXACT_SERIES_PAGE", 4,
            seriesRequest = AbemaSeriesPageRequest("fixture-series-A", seasonId = "fixture-series-A_s1"))
    }
    @Test fun actualOwnedJavaScriptProjectsASelectedSeriesGroupWithNetworkingBlocked() {
        ownedRuntime("FETCH_SERIES", "EXACT_SERIES_PAGE", 4,
            seriesRequest = AbemaSeriesPageRequest("fixture-series-A", groupId = "fixture-series-A_eg2", newest = true))
    }

    @Test fun actualOwnedJavaScriptValidatesAndDiscardsOnlySyntheticDeviceChallengeWithNetworkingBlocked() {
        ownedRuntime("VERIFY_DEVICE_AUTHORIZATION", "CHALLENGE_VALIDATED_AND_DISCARDED", 3)
    }
    @Test fun actualOwnedJavaScriptPreparesOnlyPrivateBoundAccountChallengeWithNetworkingBlocked() {
        ownedRuntime("PREPARE_ACCOUNT_LINK", "ACCOUNT_LINK_READY", 3)
    }
    @Test fun actualOwnedJavaScriptPreparesOnlyPrivateGuestProfileValidationContextWithNetworkingBlocked() {
        ownedRuntime("PREPARE_ACCOUNT_VALIDATION", "ACCOUNT_VALIDATION_READY", 2)
    }

    @Test fun actualOwnedJavaScriptObservesOneSyntheticRefusalWithoutPrivateProjectionWithNetworkingBlocked() {
        ownedRuntime("OBSERVE_DEVICE_TOKEN", AbemaDeviceTokenObservation.STATE, 4)
    }

    @Test fun actualOwnedJavaScriptSkipsUnexpectedSyntheticTokenSuccessBodyWithNetworkingBlocked() {
        ownedRuntime("OBSERVE_DEVICE_TOKEN", AbemaDeviceTokenObservation.STATE, 4, tokenStatus = 200)
    }

    private fun ownedRuntime(operation: String, expected: String, count: Int, resourceId: String? = null, tokenStatus: Int = 400,
        seriesRequest: AbemaSeriesPageRequest? = null, slotRequest: AbemaSlotRequest? = null,
        searchRequest: AbemaSearchRequest? = null) {
        val instrumentation = guestInstrumentation()
        val context = instrumentation.targetContext
        val script = abemaHelperScript(context.assets.open("abema/metadata-runtime.js").bufferedReader().use { it.readText() })
        val nonce = "1234567890abcdef1234567890abcdef"
        val requested = resourceId ?: AbemaMetadataRuntimePolicy.EPISODE_ID
        check(AbemaMetadataRuntimePolicy.validEpisodeId(requested))
        // The contentlist chain this request makes: series, sections and contents, or contents alone.
        val seriesId = seriesRequest?.seriesId ?: "fixture-series"
        val seriesSeason = seriesRequest?.seasonId ?: "${seriesId}_s1"; val seriesGroup = seriesRequest?.groupId ?: "${seriesId}_eg1"
        val seriesChain = seriesRequest?.let { request -> if (request.viewingTypes != null)
            listOf(request.contentsUrl(seriesGroup, seriesSeason, request.viewingTypes!!))
            else listOf(request.seriesUrl(), request.sectionsUrl(seriesGroup, seriesSeason), request.contentsUrl(seriesGroup, seriesSeason, listOf(1))) }
            .orEmpty()
        val seriesUrls = org.json.JSONArray(seriesChain).toString()
        val slotUrl = JSONObject.quote(slotRequest?.url() ?: "https://fixture.invalid/not-slot")
        val searchUrl = JSONObject.quote(searchRequest?.url() ?: "https://fixture.invalid/not-search")
        val searchModule = JSONObject().put("id", "episode").put("displayName", "Episodes").put("moduleType", 1).put("totalItemCount", 1)
            .put("items", JSONObject().put("content", JSONObject().put("results", org.json.JSONArray().put(
                JSONObject().put("contentId", "fixture-episode-1").put("contentType", 1)
                    .put("contentData", JSONObject().put("videoEpisode", JSONObject().put("title", "Future episode")))))))
        val searchReply = JSONObject.quote((if (searchRequest?.moduleId == null) JSONObject().put("modules", org.json.JSONArray().put(searchModule))
            else JSONObject().put("module", searchModule)).toString())
        val slotReply = JSONObject.quote(JSONObject().put("slot", JSONObject().put("id", slotRequest?.slotId ?: "fixture-slot")
            .put("channelId", slotRequest?.channelId ?: "fixture-channel").put("title", "Future slot")
            .put("startAt", 9999999999L).put("source", "https://private.invalid/MUST_NOT_FETCH")).toString())
        val seriesStructure = JSONObject().put("id", seriesId).put("version", "PRIVATE_VERSION").put("seasons", org.json.JSONArray()
            .put(JSONObject().put("id", seriesSeason).put("name", "Fixture season").put("episodeGroups", org.json.JSONArray()
                .put(JSONObject().put("id", "${seriesId}_eg1").put("name", "Live"))
                .put(JSONObject().put("id", "${seriesId}_eg2").put("name", "Highlights"))))).toString()
        val seriesContents = JSONObject().put("episodeGroupContents", org.json.JSONArray()
            .put(JSONObject().put("id", "fixture-slot-1").put("type", 3).put("episode", JSONObject().put("title", "Fixture broadcast"))
                .put("info", JSONObject().put("duration", 17100)).put("slot", JSONObject().put("channelId", "sumo").put("startAt", 1000)))
            .put(JSONObject().put("id", "fixture-event-1").put("type", 2).put("episode", JSONObject().put("title", "Fixture event")))
            .put(JSONObject().put("id", "fixture-episode-1").put("type", 1).put("episode", JSONObject().put("title", "Fixture episode"))
                .put("source", JSONObject().put("url", "https://private.invalid/MUST_NOT_FETCH")))).toString()
        val seriesReplies = org.json.JSONArray((if (seriesChain.size == 1) emptyList() else
            listOf(seriesStructure, "{\"sections\":[{\"viewingTypes\":[1]}]}")) + seriesContents).toString()
        val scheduleReply = JSONObject.quote(JSONObject().put("channels", org.json.JSONArray().put(JSONObject().put("id", "sumo").put("name", "Sumo")))
            .put("availableDates", org.json.JSONArray().put("20261011"))
            .put("slots", org.json.JSONArray().put(JSONObject().put("id", "slot-A").put("channelId", "sumo")
                .put("title", "Future slot").put("startAt", 9999999999L)
                .put("source", "https://private.invalid/MUST_NOT_FETCH"))).toString())
        val before = """
            window.requests = [];
            window.fetch = async (url, options) => {
              window.requests.push({url, options});
              if (url === $searchUrl) return new Response($searchReply, {status:200});
              if (url === '${AbemaMetadataRuntimePolicy.SCHEDULE}') return new Response($scheduleReply, {status:200});
              if (url === $slotUrl) return new Response($slotReply, {status:200});
              if ($seriesUrls.includes(url)) return new Response($seriesReplies[$seriesUrls.indexOf(url)], {status:200});
              if (url === 'https://abema.tv/api/auth/oauth/device/token') {
                if ($tokenStatus === 200) return {status:200, get body() {
                  window.tokenBodyOpened = true; throw new Error('PRIVATE_SUCCESS_MUST_NOT_OPEN');
                }};
                return new Response('{"code":16,"message":"PRIVATE_PROVIDER_MESSAGE","reason":0}', {status:400});
              }
              if (url === 'https://abema.tv/api/auth/oauth/device/authorization')
                return new Response('{"device_code":"PRIVATE_DEVICE_CODE","user_code":"PRIVATE_USER_CODE","verification_uri":"https://abema.tv/account/transfer","verification_uri_complete":"https://abema.tv/account/transfer?code=PRIVATE_USER_CODE","expires_in":300}', {status:200});
              if (url === 'https://api.p-c3-e.abema-tv.com/v1/video/programs/$requested')
                return new Response('{"id":"$requested","episode":{"title":"PRIVATE_EPISODE_TITLE"},"source":{"url":"https://private.invalid/MUST_NOT_FETCH"}}', {status:200});
              if (url.startsWith('https://api.p-c3-e.abema-tv.com/'))
                return new Response('{"profile":{"userId":"FIXTURE_USER","name":"PRIVATE_NAME"},"subscriptions":[]}', {status:200});
              return new Response('{"user_id":"FIXTURE_USER","access_token":"FIXTURE_ACCESS"}', {status:200});
            };
        """.trimIndent()
        val after = """
            window.__LOADABLE_LOADED_CHUNKS__.push([[1], {
              2833(module, exports, require) { require(32746); module.exports = { B9: () => 42, b2: async () => 'FIXTURE_APPLICATION' }; },
              5304(module) { module.exports = { rM: { toJSON: value => value }, V8: { fromJSON: value => ({userId:value.user_id, accessToken:value.access_token}) } }; },
              50052(module) { module.exports = { bq: { DEVICE_TYPE_WEB: 'WEB' } }; },
              24968(module) { module.exports = { T: { LOGIN_GUEST: '/api/auth/login/guest', OAUTH_DEVICE_AUTHORIZATION: '/api/auth/oauth/device/authorization',
                OAUTH_DEVICE_TOKEN: '/api/auth/oauth/device/token' } }; },
              2953(module) { module.exports = { pG: { toJSON: value => ({client_id:value.clientId}) },
                dK: { toJSON: value => ({client_id:value.clientId, device_code:value.deviceCode, grant_type:value.grantType, device_type:3}) } }; },
              74284(module) { module.exports = { FH: { apiOrigin: 'https://api.p-c3-e.abema-tv.com' } }; },
              14405() { throw new Error('LICENSE_HELPER_MUST_NOT_RUN'); },
              92546() { throw new Error('REQUEST_DRIVER_MUST_NOT_RUN'); },
              9355() { throw new Error('RECOVERY_DRIVER_MUST_NOT_RUN'); }
            }, () => { throw new Error('ENTRY_MUST_NOT_RUN'); }]);
            window.__LOADABLE_LOADED_CHUNKS__.push([[2], {32746(module) { module.exports = {}; }}]);
            window.__LOADABLE_LOADED_CHUNKS__.push([[3], {21470() { throw new Error('SOURCE_MUST_NOT_RUN'); }}]);
            window.__LOADABLE_LOADED_CHUNKS__.push([[4], {75284() { throw new Error('DRM_MUST_NOT_RUN'); }}]);
            window.__tachiaiStartGuestBootstrap('$nonce', '$operation');
        """.trimIndent()
        val browser = AtomicReference<WebView>()
        instrumentation.runOnMainSync {
            browser.set(WebView(context).apply {
                configureAbemaMetadataWebView(this)
                settings.blockNetworkLoads = true // Even a fixture mistake cannot contact the provider.
                loadDataWithBaseURL(AbemaMetadataRuntimePolicy.PAGE,
                    "<html><script>$before</script><script>$script</script><script>$after</script></html>",
                    "text/html", "UTF-8", null)
            })
        }
        fun evaluate(expression: String): String? {
            assertNotEquals(Looper.getMainLooper(), Looper.myLooper())
            val done = CountDownLatch(1); val raw = AtomicReference<String?>()
            instrumentation.runOnMainSync { browser.get().evaluateJavascript(expression) { raw.set(it); done.countDown() } }
            assertTrue(done.await(5, TimeUnit.SECONDS))
            return raw.get()?.let { JSONTokener(it).nextValue() as? String }
        }
        fun evaluateRaw(expression: String): String? {
            val done = CountDownLatch(1); val raw = AtomicReference<String?>()
            instrumentation.runOnMainSync { browser.get().evaluateJavascript(expression) { raw.set(it); done.countDown() } }
            assertTrue(done.await(5, TimeUnit.SECONDS))
            return raw.get()
        }
        // What Kotlin does (#1300): start each request through the page and
        // read its answer back in chunks, with the page's reply object.
        fun answer(start: String): Pair<JSONObject, String> {
            val handle = checkNotNull(evaluateRaw("window.__tachiaiGuest_$nonce.$start")).toInt()
            var reply = JSONObject(checkNotNull(evaluate("window.__tachiaiGuest_$nonce.reply($handle)")))
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            while (reply.getString("state") == "PENDING" && System.nanoTime() < deadline) {
                Thread.sleep(20); reply = JSONObject(checkNotNull(evaluate("window.__tachiaiGuest_$nonce.reply($handle)")))
            }
            assertEquals("DONE", reply.getString("state"))
            val text = StringBuilder()
            while (text.length < reply.getInt("length")) text.append(checkNotNull(evaluate("window.__tachiaiGuest_$nonce.body($handle, ${text.length})")))
            assertEquals(reply.getInt("length"), text.length)
            evaluateRaw("window.__tachiaiGuest_$nonce.release($handle)")
            return reply to text.toString()
        }
        fun read(url: String) = answer("fetch(${JSONObject.quote(url)}, ${512 * 1024}, $ABEMA_REQUEST_MS, false, true)").second
        try {
            var status: JSONObject? = null
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (System.nanoTime() < deadline) {
                status = evaluate("window.__tachiaiGuest_$nonce?.status() || null")?.let(::JSONObject)
                if (status?.optString("state") in setOf("READY", "REFUSED")) break
                Thread.sleep(50)
            }
            assertEquals("READY", status?.optString("state")); assertEquals("NONE", status?.optString("failure"))
            // Every operation signs a guest in first; the core reads its answer.
            val guest = checkNotNull(abemaGuestRead(answer("guest()").second))
            assertEquals("FIXTURE_USER", guest.userId); assertFalse(guest.toString().contains("FIXTURE"))
            assertEquals("true", evaluateRaw("window.__tachiaiGuest_$nonce.bind(${JSONObject.quote(guest.userId)}, " +
                "${JSONObject.quote(guest.bearer)})"))
            val fetching = AbemaMetadataRuntimePolicy.FETCHING.keys.any { it.name == operation }
            val bodies = if (!fetching) emptyList() else {
                val urls = when (operation) {
                    "VERIFY_EPISODE", "FETCH_EPISODE" -> listOf(AbemaMetadataRuntimePolicy.episodeUrl(requested))
                    "FETCH_SERIES" -> seriesChain
                    "FETCH_SLOT" -> listOf(checkNotNull(slotRequest).url())
                    "FETCH_SCHEDULE" -> listOf(AbemaMetadataRuntimePolicy.SCHEDULE)
                    "FETCH_SEARCH" -> listOf(checkNotNull(searchRequest).url())
                    else -> error("Unexpected fixture operation")
                }
                urls.map(::read)
            }
            var challenge: net.fstab.tachiai.provider.abema.account.AbemaAccountChallenge? = null
            var tokenCategory: String? = null
            if (operation in setOf("VERIFY_PROFILE", "VERIFY_DEVICE_AUTHORIZATION", "OBSERVE_DEVICE_TOKEN", "PREPARE_ACCOUNT_LINK",
                    "PREPARE_ACCOUNT_VALIDATION")) {
                val profile = abemaGuestProfileRead(read(AbemaMetadataRuntimePolicy.profileUrl(guest.userId)))
                assertEquals(guest.userId, profile)
                if (operation in setOf("VERIFY_DEVICE_AUTHORIZATION", "OBSERVE_DEVICE_TOKEN", "PREPARE_ACCOUNT_LINK")) {
                    val body = checkNotNull(evaluate("window.__tachiaiGuest_$nonce.challengeBody(${JSONObject.quote(guest.userId)})"))
                    assertTrue(abemaChallengeBodyRead(body, guest.userId))
                    val device = checkNotNull(abemaDeviceChallengeRead(answer("challenge()").second))
                    assertEquals("PRIVATE_DEVICE_CODE", device.deviceCode); assertEquals(300L, device.expiresIn)
                    assertFalse(device.toString().contains("PRIVATE"))
                    if (operation != "VERIFY_DEVICE_AUTHORIZATION") {
                        val tokenBody = checkNotNull(evaluate("window.__tachiaiGuest_$nonce.tokenBody(" +
                            "${JSONObject.quote(device.deviceCode)}, ${device.expiresIn})"))
                        assertTrue(net.fstab.tachiai.provider.abema.account.validAbemaTokenBody(tokenBody, guest.userId, device.deviceCode))
                        if (operation == "PREPARE_ACCOUNT_LINK") challenge = net.fstab.tachiai.provider.abema.account.abemaAccountChallenge(
                            guest.userId, guest.bearer, guest.userId, device.deviceCode, tokenBody, device.verificationUri,
                            device.expiresIn, 1000, 1001)
                        else {
                            val (reply, text) = answer("deviceToken()")
                            tokenCategory = abemaDeviceTokenRead(reply.getString("http"), reply.optString("schema").ifEmpty { null }, text)
                            assertFalse(reply.toString().contains("PRIVATE"))
                        }
                    }
                }
            }
            assertEquals("true", evaluateRaw("window.__tachiaiGuest_$nonce.complete()"))
            status = evaluate("window.__tachiaiGuest_$nonce.status()")?.let(::JSONObject)
            assertEquals(expected, status?.optString("state")); assertEquals("NONE", status?.optString("failure"))
            assertEquals(2, status?.length())
            assertFalse(status.toString().contains("PRIVATE")); assertFalse(status.toString().contains("FIXTURE"))
            if (operation == "PREPARE_ACCOUNT_LINK") {
                val link = checkNotNull(challenge)
                assertEquals("FIXTURE_USER", link.guestId); assertEquals(link.guestId, link.clientId)
                assertEquals("PRIVATE_DEVICE_CODE", link.deviceCode); assertEquals(301_000L, link.deadlineElapsedMs)
                assertFalse(link.toString().contains("PRIVATE"))
            }
            if (operation == "PREPARE_ACCOUNT_VALIDATION") {
                val context = net.fstab.tachiai.provider.abema.account.abemaAccountValidationContext(guest.userId, guest.bearer, 46000, 1001)
                assertEquals("FIXTURE_USER", context.guestId); assertEquals("FIXTURE_ACCESS", context.guestBearer)
                assertEquals(46000L, context.deadlineElapsedMs)
                assertFalse(context.toString().contains("FIXTURE"))
            }
            if (operation == "OBSERVE_DEVICE_TOKEN") assertEquals(if (tokenStatus == 200)
                "TOKEN_OBSERVATION_HTTP_2XX_UNEXPECTED_NOT_READ_CODE_NOT_OBSERVED_REASON_NOT_OBSERVED"
                else "TOKEN_OBSERVATION_HTTP_400_FLAT_CODE_MESSAGE_REASON_CODE_AUTHORIZATION_PENDING_REASON_ERROR_REASON_UNSPECIFIED",
                tokenCategory)
            val publicShape = evaluate("""JSON.stringify({count:requests.length, names:Object.keys(window.__tachiaiGuest_$nonce),
                omit:requests.every(request=>request.options.credentials==='omit'),
                profile:(requests.length===2 || requests.length===3 || requests.length===4) && requests[1].url==='https://api.p-c3-e.abema-tv.com/v1/users/FIXTURE_USER' &&
                  requests[1].options.method==='GET' &&
                  requests[1].options.headers.authorization==='Bearer FIXTURE_ACCESS' &&
                  requests[1].options.mode==='cors' && requests[1].options.cache==='no-store' &&
                  requests[1].options.redirect==='error',
                episode:requests.length===2 && requests[1].url==='https://api.p-c3-e.abema-tv.com/v1/video/programs/$requested' &&
                  requests[1].options.method==='GET' && requests[1].options.headers.authorization==='Bearer FIXTURE_ACCESS' &&
                  requests[1].options.mode==='cors' && requests[1].options.cache==='no-store' &&
                  requests[1].options.redirect==='error',
                series:$seriesUrls.length>0 && requests.length===1+$seriesUrls.length && $seriesUrls.every((url, index) =>
                  requests[index+1].url===url && requests[index+1].options.method==='GET' &&
                  requests[index+1].options.headers.authorization==='Bearer FIXTURE_ACCESS' && requests[index+1].options.mode==='cors' &&
                  requests[index+1].options.cache==='no-store' && requests[index+1].options.redirect==='error'),
                slot:requests.length===2 && requests[1].url===$slotUrl && requests[1].options.method==='GET' &&
                  requests[1].options.headers.authorization==='Bearer FIXTURE_ACCESS' && requests[1].options.mode==='cors' &&
                  requests[1].options.cache==='no-store' && requests[1].options.redirect==='error',
                schedule:requests.length===2 && requests[1].url==='${AbemaMetadataRuntimePolicy.SCHEDULE}' &&
                  requests[1].options.method==='GET' && requests[1].options.headers.authorization==='Bearer FIXTURE_ACCESS' &&
                  requests[1].options.mode==='cors' && requests[1].options.cache==='no-store' && requests[1].options.redirect==='error',
                search:requests.length===2 && requests[1].url===$searchUrl && requests[1].options.method==='GET' &&
                  requests[1].options.headers.authorization==='Bearer FIXTURE_ACCESS' && requests[1].options.mode==='cors' &&
                  requests[1].options.cache==='no-store' && requests[1].options.redirect==='error',
                challenge:(requests.length===3 || requests.length===4) && requests[0].url==='https://abema.tv/api/auth/login/guest' &&
                  requests[1].url==='https://api.p-c3-e.abema-tv.com/v1/users/FIXTURE_USER' &&
                  requests[2].url==='https://abema.tv/api/auth/oauth/device/authorization' &&
                  requests[2].options.method==='POST' && requests[2].options.headers.accept==='application/json' &&
                  requests[2].options.headers['content-type']==='application/json' &&
                  requests[2].options.headers.authorization==='Bearer FIXTURE_ACCESS' &&
                  requests[2].options.cache==='no-store' && requests[2].options.redirect==='error' &&
                  Object.keys(JSON.parse(requests[2].options.body)).length===1 &&
                  JSON.parse(requests[2].options.body).client_id==='FIXTURE_USER',
                token:requests.length===4 && requests[3].url==='https://abema.tv/api/auth/oauth/device/token' &&
                  requests[3].options.method==='POST' && requests[3].options.headers.accept==='application/json' &&
                  requests[3].options.headers['content-type']==='application/json' &&
                  requests[3].options.headers.authorization==='Bearer FIXTURE_ACCESS' &&
                  requests[3].options.cache==='no-store' && requests[3].options.redirect==='error' &&
                  requests[3].options.signal.aborted && window.tokenBodyOpened !== true &&
                  Object.keys(JSON.parse(requests[3].options.body)).length===4 &&
                  JSON.parse(requests[3].options.body).client_id==='FIXTURE_USER' &&
                  JSON.parse(requests[3].options.body).device_code==='PRIVATE_DEVICE_CODE' &&
                  JSON.parse(requests[3].options.body).grant_type==='urn:ietf:params:oauth:grant-type:device_code' &&
                  JSON.parse(requests[3].options.body).device_type===3})""")!!
            val observed = JSONObject(publicShape)
            assertEquals(count, observed.getInt("count")); assertTrue(observed.getBoolean("omit"))
            assertEquals(operation in setOf("VERIFY_PROFILE", "VERIFY_DEVICE_AUTHORIZATION", "OBSERVE_DEVICE_TOKEN", "PREPARE_ACCOUNT_LINK", "PREPARE_ACCOUNT_VALIDATION"), observed.getBoolean("profile"))
            assertEquals(operation in setOf("VERIFY_EPISODE", "FETCH_EPISODE"), observed.getBoolean("episode"))
            assertEquals(operation == "FETCH_SERIES", observed.getBoolean("series"))
            assertEquals(operation == "FETCH_SLOT", observed.getBoolean("slot"))
            assertEquals(operation == "FETCH_SCHEDULE", observed.getBoolean("schedule"))
            assertEquals(operation == "FETCH_SEARCH", observed.getBoolean("search"))
            assertEquals(operation in setOf("VERIFY_DEVICE_AUTHORIZATION", "OBSERVE_DEVICE_TOKEN", "PREPARE_ACCOUNT_LINK"), observed.getBoolean("challenge"))
            assertEquals(operation == "OBSERVE_DEVICE_TOKEN", observed.getBoolean("token"))
            assertEquals("[\"status\",\"stop\",\"guest\",\"bind\"" + when (operation) {
                "GUEST_ONLY" -> ""
                "VERIFY_DEVICE_AUTHORIZATION" -> ",\"fetch\",\"challengeBody\",\"challenge\""
                "PREPARE_ACCOUNT_LINK" -> ",\"fetch\",\"challengeBody\",\"challenge\",\"tokenBody\""
                "OBSERVE_DEVICE_TOKEN" -> ",\"fetch\",\"challengeBody\",\"challenge\",\"tokenBody\",\"deviceToken\""
                else -> ",\"fetch\""
            } + ",\"reply\",\"body\",\"release\",\"complete\"]", observed.getJSONArray("names").toString())
            assertFalse(publicShape.contains("FIXTURE_ACCESS")); assertFalse(publicShape.contains("FIXTURE_USER"))
            assertFalse(publicShape.contains("PRIVATE_NAME"))
            assertFalse(publicShape.contains("PRIVATE_DEVICE_CODE")); assertFalse(publicShape.contains("PRIVATE_USER_CODE"))
            assertFalse(publicShape.contains("PRIVATE_PROVIDER_MESSAGE"))
            assertFalse(publicShape.contains("PRIVATE_EPISODE_TITLE")); assertFalse(publicShape.contains("394-72"))
            // The core reads the bodies (#1300); only these results reach the catalog.
            if (operation == "FETCH_EPISODE") {
                val entry = checkNotNull(abemaEpisodeRead(bodies.single(), requested))
                assertEquals(requested, entry.resource.identity); assertEquals("PRIVATE_EPISODE_TITLE", entry.title)
            } else if (operation == "FETCH_SLOT") {
                val entry = checkNotNull(abemaSlotRead(bodies.single(), checkNotNull(slotRequest)))
                assertEquals(slotRequest.resource, entry.resource); assertEquals("Future slot", entry.title)
            } else if (operation == "FETCH_SCHEDULE") {
                val snapshot = checkNotNull(abemaScheduleRead(bodies.single(), AbemaScheduleRequest()))
                assertEquals(1, snapshot.entries.size); assertFalse(snapshot.truncated)
                assertEquals(AbemaSlotRequest("sumo", "slot-A").resource, snapshot.entries.single().resource)
                assertEquals(net.fstab.tachiai.provider.catalog.CatalogAvailability.UNKNOWN, snapshot.entries.single().availability)
                assertNull(snapshot.entries.single().scheduledStartEpochMs)
            } else if (operation == "FETCH_SEARCH") {
                val reply = checkNotNull(abemaSearchRead(bodies.single(), checkNotNull(searchRequest)))
                assertEquals("fixture-episode-1", reply.modules.single().entries.single().resource.identity)
                assertEquals(net.fstab.tachiai.provider.catalog.CatalogAvailability.UNKNOWN, reply.modules.single().entries.single().availability)
            } else if (operation == "FETCH_SERIES") {
                val request = checkNotNull(seriesRequest)
                val structure = if (request.viewingTypes != null) null
                    else net.fstab.tachiai.core.abemaSeriesStructure(bodies[0], request.seriesId, request.seasonId, request.groupId)
                val types = request.viewingTypes ?: net.fstab.tachiai.core.abemaSeriesSections(bodies[1])
                val page = abemaSeriesPage(request, structure, types, net.fstab.tachiai.core.abemaSeriesContents(bodies.last()))
                assertNotNull(page); assertEquals(request.seriesId, page!!.seriesId)
                assertEquals(seriesSeason, page.seasonId); assertEquals(seriesGroup, page.groupId)
                assertEquals(request.viewingTypes == null, page.groups != null)
                assertEquals(listOf(AbemaSlotRequest("sumo", "fixture-slot-1").resource.identity, "fixture-episode-1"),
                    page.entries.map { it.resource.identity })
                assertTrue(page.entries.all { it.availability == net.fstab.tachiai.provider.catalog.CatalogAvailability.UNKNOWN &&
                    it.scheduledStartEpochMs == null })
            }
            evaluate("window.__tachiaiGuest_$nonce.stop(); window.__tachiaiGuest_$nonce.status()")!!.let {
                assertEquals("STOPPED", JSONObject(it).getString("state"))
            }
            assertNull(evaluate("window.__tachiaiGuest_$nonce.reply?.(1) || null"))
            assertNull(evaluate("window.__tachiaiGuest_$nonce.guest?.() || null"))
        } finally {
            instrumentation.runOnMainSync { browser.get().stopLoading(); browser.get().destroy() }
        }
    }
}
