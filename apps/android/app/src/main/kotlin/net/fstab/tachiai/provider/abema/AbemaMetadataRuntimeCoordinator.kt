package net.fstab.tachiai.provider.abema

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import net.fstab.tachiai.core.AbemaSeriesContents
import net.fstab.tachiai.core.AbemaSeriesStructure
import net.fstab.tachiai.core.abemaManifestSeconds
import net.fstab.tachiai.core.abemaReplayLengthManifest
import net.fstab.tachiai.core.abemaReplayLengthSlot
import net.fstab.tachiai.core.abemaSeriesContents
import net.fstab.tachiai.core.abemaSeriesSections
import net.fstab.tachiai.core.abemaSeriesStructure
import net.fstab.tachiai.core.revealAbemaMediaToken
import net.fstab.tachiai.platform.media.DASH_MANIFEST
import net.fstab.tachiai.presentation.validProviderInstanceId
import net.fstab.tachiai.provider.catalog.*
import org.json.JSONObject
import org.json.JSONTokener
import net.fstab.tachiai.provider.abema.account.AbemaAccountChallenge
import net.fstab.tachiai.provider.abema.account.abemaAccountChallenge
import net.fstab.tachiai.provider.abema.account.AbemaAccountValidationContext
import net.fstab.tachiai.provider.abema.account.abemaAccountValidationContext
import net.fstab.tachiai.provider.abema.account.validAbemaTokenBody

internal class AbemaMetadataRuntimeRequest(
    val instanceId: String,
    val operation: AbemaMetadataRuntimeOperation,
    val episodeId: String? = null,
    val nonce: String,
    val expectedOwnerProof: String? = null,
    val deadlineElapsedMs: Long,
    val seriesRequest: AbemaSeriesPageRequest? = null,
    val slotRequest: AbemaSlotRequest? = null,
    val searchRequest: AbemaSearchRequest? = null,
    val scheduleRequest: AbemaScheduleRequest = AbemaScheduleRequest(),
    val replayRequest: AbemaReplayLengthRequest? = null,
    val canRemainActive: () -> Boolean,
) {
    init {
        require(validProviderInstanceId(instanceId))
        require(nonce.matches(Regex("[a-f0-9]{32}")))
        require(expectedOwnerProof == null || expectedOwnerProof.matches(Regex("[a-f0-9]{64}")))
        require(if (operation == AbemaMetadataRuntimeOperation.FETCH_EPISODE)
            episodeId != null && AbemaMetadataRuntimePolicy.validEpisodeId(episodeId) && expectedOwnerProof != null else episodeId == null)
        require(deadlineElapsedMs >= 0)
        require(if (operation == AbemaMetadataRuntimeOperation.FETCH_SERIES) seriesRequest != null && expectedOwnerProof != null else seriesRequest == null)
        require(if (operation == AbemaMetadataRuntimeOperation.FETCH_SLOT) slotRequest != null && expectedOwnerProof != null else slotRequest == null)
        require(operation != AbemaMetadataRuntimeOperation.FETCH_SCHEDULE || expectedOwnerProof != null)
        require(operation == AbemaMetadataRuntimeOperation.FETCH_SCHEDULE || scheduleRequest.channelId == null)
        require(if (operation == AbemaMetadataRuntimeOperation.FETCH_SEARCH) searchRequest != null && expectedOwnerProof != null else searchRequest == null)
        require(if (operation == AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS) replayRequest != null && expectedOwnerProof != null else replayRequest == null)
        require(operation !in setOf(AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK,
            AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION) || expectedOwnerProof != null)
    }
    val policyEpisodeId get() = episodeId ?: AbemaMetadataRuntimePolicy.EPISODE_ID
    override fun toString() = "AbemaMetadataRuntimeRequest(redacted)"
}

internal class AbemaMetadataRuntimeResult(val category: String, val entry: CatalogEntry? = null,
    val accountChallenge: AbemaAccountChallenge? = null, val accountValidation: AbemaAccountValidationContext? = null,
    val seriesPage: AbemaSeriesPage? = null, val scheduleSnapshot: AbemaScheduleSnapshot? = null, val searchReply: AbemaSearchReply? = null,
    val replayLengths: AbemaReplayLengths? = null) {
    override fun toString() = "AbemaMetadataRuntimeResult(status only)"
}

internal interface AbemaMetadataRuntimeMain {
    fun checkThread()
    fun post(token: Any, action: () -> Unit)
    fun delay(token: Any, millis: Long, action: () -> Unit)
    fun remove(token: Any)
}
internal interface AbemaMetadataRuntimeOwner { val proof: String }
internal interface AbemaMetadataRuntimePreparation : AutoCloseable {
    fun cancel()
    fun cancelTransport()
    val cleanupConfirmed: Boolean
    // Worker-only access proof, checked before projection publication/closure.
    fun checkAccess(): Boolean = true
}
// Each call answers the page's raw JavaScript result, or null.
internal interface AbemaMetadataRuntimeView {
    fun open()
    fun status(callback: (String?) -> Unit)
    // Whether the page holds the saved account's bearer (configured
    // discovery), so no guest signs in.
    val accountBound: Boolean get() = false
    // The page's fetch wrapper (#1300): start one GET of a core-built URL
    // (or the page's media token request) and answer its handle, then its
    // reply's state, its body in chunks and, for replay lengths, the provider
    // selector's manifest. complete ends the operation.
    fun fetch(url: String, maximum: Int, timeoutMs: Int, item: Boolean, bearer: Boolean, callback: (String?) -> Unit) { callback(null) }
    // The guest chain: the guest login's handle, then binding the ID and
    // bearer the core read; the device-authorization request body (from
    // ABEMA's model) and, once the core has checked it, its handle; the
    // token request body and, for the observation, its handle.
    fun guest(callback: (String?) -> Unit) { callback(null) }
    fun bind(userId: String, bearer: String, callback: (String?) -> Unit) { callback(null) }
    fun challengeBody(clientId: String, callback: (String?) -> Unit) { callback(null) }
    fun challenge(callback: (String?) -> Unit) { callback(null) }
    fun tokenBody(deviceCode: String, expiresIn: Long, callback: (String?) -> Unit) { callback(null) }
    fun deviceToken(callback: (String?) -> Unit) { callback(null) }
    fun mediaToken(callback: (String?) -> Unit) { callback(null) }
    fun reply(handle: Int, callback: (String?) -> Unit) { callback(null) }
    fun body(handle: Int, offset: Int, callback: (String?) -> Unit) { callback(null) }
    fun release(handle: Int) {}
    fun select(playback: String, drm: Boolean, slotId: String, mediaToken: String, callback: (String?) -> Unit) { callback(null) }
    fun complete(callback: (String?) -> Unit) { callback(null) }
    fun destroy(): Boolean
    val cleanupConfirmed: Boolean get() = true
}
internal interface AbemaMetadataRuntimeEnvironment {
    fun readOwner(instanceId: String): AbemaMetadataRuntimeOwner
    fun readOwner(instanceId: String, expectedProof: String?): AbemaMetadataRuntimeOwner = readOwner(instanceId)
    fun sameOwner(owner: AbemaMetadataRuntimeOwner): Boolean
    fun newPreparation(): AbemaMetadataRuntimePreparation
    fun prepare(owner: AbemaMetadataRuntimeOwner, request: AbemaMetadataRuntimeRequest,
        preparation: AbemaMetadataRuntimePreparation, canRequest: () -> Boolean): Map<String, ByteArray>
    fun install(preparation: AbemaMetadataRuntimePreparation, callback: (Boolean) -> Unit)
    fun newView(request: AbemaMetadataRuntimeRequest, preparation: AbemaMetadataRuntimePreparation,
        files: Map<String, ByteArray>, canRequest: () -> Boolean,
        currentView: (AbemaMetadataRuntimeView) -> Boolean,
        failed: (AbemaMetadataRuntimeView, String) -> Unit): AbemaMetadataRuntimeView
    fun clear(callback: () -> Unit)
    fun report(error: Throwable)
}

// One coordinator owns the process-wide proxy, admission and poisoned context.
// Only its main queue mutates attempt/view state; owner/disk/backend work stays
// on workers. The environment seams are exercised by orchestration fixtures.
internal class AbemaMetadataRuntimeCoordinator(
    private val environment: AbemaMetadataRuntimeEnvironment,
    private val main: AbemaMetadataRuntimeMain,
    private val worker: Executor,
    private val cleanup: Executor,
    private val clockMs: () -> Long,
    // Wall time, for whether a broadcast has ended (replay lengths).
    private val wallMs: () -> Long = System::currentTimeMillis,
) {
    private val admission = AbemaMetadataRuntimeLifecycle(clockMs)
    private class Attempt(val run: Long, val request: AbemaMetadataRuntimeRequest, val beganElapsedMs: Long,
        val preparation: AbemaMetadataRuntimePreparation, val progress: (String) -> Unit,
        val completed: (AbemaMetadataRuntimeResult) -> Unit) {
        val prepared = CountDownLatch(1)
        val cancellationFinished = CountDownLatch(1)
        val cleanupFailed = AtomicBoolean()
        val retained = AtomicBoolean()
        @Volatile var owner: AbemaMetadataRuntimeOwner? = null
        @Volatile var view: AbemaMetadataRuntimeView? = null
        var fetching = false
        var entry: CatalogEntry? = null
        var accountChallenge: AbemaAccountChallenge? = null
        var accountValidation: AbemaAccountValidationContext? = null
        var seriesPage: AbemaSeriesPage? = null
        var scheduleSnapshot: AbemaScheduleSnapshot? = null
        var searchReply: AbemaSearchReply? = null
        var replayLengths: AbemaReplayLengths? = null
    }
    @Volatile private var attempt: Attempt? = null
    private var retainedAttempt: Attempt? = null
    val unavailable get() = admission.unavailable

    private fun current(active: Attempt): Boolean = attempt === active &&
        admission.current(active.run, runCatching(active.request.canRemainActive).getOrDefault(false)) &&
        clockMs() < active.request.deadlineElapsedMs
    private fun runtimeCurrent(active: Attempt) = current(active) && admission.canRunRuntime(active.run, true)
    private fun sameOwner(active: Attempt): Boolean {
        if (!current(active)) return false
        val owner = active.owner ?: return false
        return (active.request.expectedOwnerProof == null || active.request.expectedOwnerProof == owner.proof) &&
            environment.sameOwner(owner) && current(active)
    }

    fun start(request: AbemaMetadataRuntimeRequest, progress: (String) -> Unit = {},
        completed: (AbemaMetadataRuntimeResult) -> Unit): Boolean {
        main.checkThread()
        val now = clockMs()
        if (request.deadlineElapsedMs <= now || request.deadlineElapsedMs - now > 45_000 ||
            !runCatching(request.canRemainActive).getOrDefault(false)) return false
        val run = admission.begin(true) ?: return false
        val preparation = try { environment.newPreparation() } catch (error: Exception) {
            environment.report(error)
            admission.beginCleanup(run)
            admission.destroyBeforeRouteClear(run, { true }, {})
            admission.finishCleanup(run, true, {}) { completed(AbemaMetadataRuntimeResult("PREPARATION_REFUSED")) }
            return true
        }
        val active = Attempt(run, request, now, preparation, progress, completed)
        attempt = active
        progress("PREPARING")
        main.delay(active, request.deadlineElapsedMs - now) { stop(active, "TIMEOUT") }
        // A lost foreground/death pulse is bounded even when no JS callback is
        // pending. This does not claim instantaneous cross-process observation.
        fun pulse() {
            if (attempt !== active) return
            if (!current(active)) stop(active, "CANCELLED") else main.delay(active, 100, ::pulse)
        }
        main.delay(active, 100, ::pulse)
        worker.execute {
            try {
                active.owner = environment.readOwner(request.instanceId, request.expectedOwnerProof)
                check(sameOwner(active))
                val files = environment.prepare(checkNotNull(active.owner), request, active.preparation) { sameOwner(active) }
                check(sameOwner(active))
                main.post(active) {
                    if (current(active)) guarded(active) { environment.install(active.preparation) { applied ->
                        main.checkThread()
                        if (!applied || !current(active) || !admission.routeApplied(run, true)) stop(active, "ROUTE_REFUSED")
                        else verifyThen(active) {
                            val view = environment.newView(request, active.preparation, files, { sameOwner(active) },
                                { candidate -> active.view === candidate && runtimeCurrent(active) },
                                { candidate, category -> main.post(active) {
                                    if (active.view === candidate && runtimeCurrent(active)) stop(active, category)
                                } })
                            active.view = view
                            view.open(); poll(active)
                        }
                    } }
                }
            } catch (error: Exception) {
                environment.report(error)
                main.post(active) { stop(active, "PREPARATION_REFUSED") }
            } finally {
                // Cancellation alone never closes a backend. Cleanup owns
                // that boundary only after destruction and override clear.
                active.prepared.countDown()
            }
        }
        return true
    }

    private fun verifyThen(active: Attempt, next: () -> Unit) {
        worker.execute {
            val valid = runCatching { sameOwner(active) && active.preparation.checkAccess() && sameOwner(active) }
                .onFailure(environment::report).getOrDefault(false)
            main.post(active) { if (current(active)) { if (valid) guarded(active, next) else stop(active, "OWNER_CHANGED") } }
        }
    }

    private fun guarded(active: Attempt, action: () -> Unit) {
        try { action() } catch (error: Exception) {
            environment.report(error); stop(active, "RUNTIME_REFUSED")
        }
    }

    private fun json(raw: String?, maximum: Int): JSONObject? = runCatching {
        val outer = JSONTokener(raw?.takeIf { it.length <= maximum } ?: return null)
        val text = outer.nextValue() as? String ?: return null
        if (outer.nextClean() != '\u0000') return null
        val inner = JSONTokener(text)
        val value = inner.nextValue() as? JSONObject ?: return null
        value.takeIf { inner.nextClean() == '\u0000' }
    }.getOrNull()

    private fun poll(active: Attempt) {
        if (!runtimeCurrent(active)) return
        val view = active.view ?: return
        view.status { raw ->
            if (!runtimeCurrent(active) || active.view !== view) return@status
            val value = json(raw, 256)?.takeIf { it.length() == 2 }
            val state = value?.opt("state") as? String
            val failure = value?.opt("failure") as? String
            when {
                state == "READY" && failure == "NONE" ->
                    // The page asks for nothing itself; a second READY means a request went missing.
                    if (active.fetching) stop(active, "STATUS_REFUSED")
                    else { active.fetching = true; guarded(active) { drive(active, view) } }
                state == "REFUSED" && failure in FAILURES && (failure?.startsWith("CHALLENGE_") != true ||
                    active.request.operation in setOf(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION,
                        AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN, AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK)) && (failure?.startsWith("TOKEN_") != true ||
                    active.request.operation == AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN) &&
                    (failure?.startsWith("SLOT_") != true || active.request.operation == AbemaMetadataRuntimeOperation.FETCH_SLOT) &&
                    (failure?.startsWith("SCHEDULE_") != true || active.request.operation == AbemaMetadataRuntimeOperation.FETCH_SCHEDULE) &&
                    (failure?.startsWith("SEARCH_") != true || active.request.operation == AbemaMetadataRuntimeOperation.FETCH_SEARCH) &&
                    (failure?.startsWith("REPLAY_") != true || active.request.operation == AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS) &&
                    (active.request.operation != AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS ||
                        listOf("EPISODE_", "SERIES_", "SLOT_", "SCHEDULE_", "SEARCH_", "PROFILE_").none { failure?.startsWith(it) == true }) &&
                    (active.request.operation != AbemaMetadataRuntimeOperation.FETCH_SEARCH ||
                        listOf("EPISODE_", "SERIES_", "SLOT_", "SCHEDULE_", "PROFILE_").none { failure?.startsWith(it) == true }) &&
                    (active.request.operation != AbemaMetadataRuntimeOperation.FETCH_SCHEDULE ||
                        failure?.startsWith("EPISODE_") != true && failure?.startsWith("SERIES_") != true && failure?.startsWith("PROFILE_") != true) &&
                    (active.request.operation != AbemaMetadataRuntimeOperation.FETCH_SLOT ||
                        failure?.startsWith("EPISODE_") != true && failure?.startsWith("SERIES_") != true && failure?.startsWith("PROFILE_") != true) -> stop(active, "GUEST_$failure")
                raw == null || raw == "null" || (state in setOf("WAITING", "MODULES") && failure == "NONE") ->
                    main.delay(active, 100) { poll(active) }
                else -> stop(active, "STATUS_REFUSED")
            }
        }
    }

    // Kotlin drives every operation (#1300): a guest signs in first unless the
    // page holds the saved account, then each request is built here, sent by
    // the page and its answer read by the shared core.
    private fun drive(active: Attempt, view: AbemaMetadataRuntimeView) {
        val discovery = active.request.operation in AbemaMetadataRuntimePolicy.FETCHING
        when {
            view.accountBound -> if (discovery) fetchOperation(active, view) else stop(active, "STATUS_REFUSED")
            discovery -> signIn(active, view) { fetchOperation(active, view) }
            else -> signIn(active, view) { guest -> guestOperation(active, view, guest) }
        }
    }

    // Completes the operation: the page's last account, budget and challenge
    // check. Its refusal keeps the page's own category (poll); anything else,
    // or a result the host cannot take, ends with `refused`.
    private fun complete(active: Attempt, view: AbemaMetadataRuntimeView, category: String, refused: String,
        publish: () -> Boolean) = view.complete { raw ->
        if (!live(active, view)) return@complete
        when (raw) {
            "true" -> guarded(active) { if (publish()) verifyThen(active) { stop(active, category) } else stop(active, refused) }
            "false" -> poll(active)
            else -> stop(active, refused)
        }
    }

    // The page's string result (a request body it built), or null.
    private fun string(raw: String?, maximum: Int): String? = runCatching {
        val outer = JSONTokener(raw?.takeIf { it.length <= maximum } ?: return null)
        (outer.nextValue() as? String)?.takeIf { outer.nextClean() == '\u0000' }
    }.getOrNull()

    // The guest login: the page sends it with ABEMA's own models, the core
    // reads the answer and the page binds the guest's ID and bearer for the
    // requests that follow. A refused answer is the page's RESPONSE.
    private fun signIn(active: Attempt, view: AbemaMetadataRuntimeView, next: (AbemaGuestIdentity) -> Unit) =
        read(active, view, view::guest, ANSWER_UNITS, false) { text ->
            parse(active, view, checkNotNull(text), ::abemaGuestRead) { guest ->
                if (guest == null) return@parse stop(active, "GUEST_RESPONSE")
                view.bind(guest.userId, guest.bearer) { raw ->
                    if (!live(active, view)) return@bind
                    when (raw) {
                        "true" -> guarded(active) { next(guest) }
                        "false" -> poll(active)
                        else -> stop(active, "GUEST_RESPONSE")
                    }
                }
            }
        }

    // A guest operation after sign-in: the guest's own profile must name the
    // guest, then a validation or device authorization continues from it.
    private fun guestOperation(active: Attempt, view: AbemaMetadataRuntimeView, guest: AbemaGuestIdentity) {
        val operation = active.request.operation
        if (operation == AbemaMetadataRuntimeOperation.GUEST_ONLY) return complete(active, view, "PREPARED", "GUEST_RESPONSE") { true }
        val url = AbemaMetadataRuntimePolicy.profileUrl(guest.userId)
        read(active, view, { view.fetch(url, ANSWER_UNITS, ABEMA_REQUEST_MS, false, true, it) }, ANSWER_UNITS, false) { text ->
            parse(active, view, checkNotNull(text), ::abemaGuestProfileRead) { profileId ->
                if (profileId == null || profileId != guest.userId) return@parse stop(active, "GUEST_PROFILE_RESPONSE")
                when (operation) {
                    AbemaMetadataRuntimeOperation.VERIFY_PROFILE ->
                        complete(active, view, "GUEST_PROFILE_BOUND", "GUEST_PROFILE_RESPONSE") { true }
                    // The fresh guest's proof, for the validation's original deadline.
                    AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION ->
                        complete(active, view, "ACCOUNT_VALIDATION_READY", "GUEST_PROFILE_RESPONSE") {
                            val now = clockMs()
                            active.accountValidation = runCatching {
                                check(now >= active.beganElapsedMs)
                                abemaAccountValidationContext(guest.userId, guest.bearer, active.request.deadlineElapsedMs, now)
                            }.getOrNull()
                            active.accountValidation != null
                        }
                    else -> deviceAuthorization(active, view, guest, profileId)
                }
            }
        }
    }

    // The device authorization: the page builds each request body from
    // ABEMA's model for the profile matched to this guest, the core checks it
    // before the page sends it, and the core reads the challenge. Only the
    // observation sends the token request.
    private fun deviceAuthorization(active: Attempt, view: AbemaMetadataRuntimeView, guest: AbemaGuestIdentity, clientId: String) {
        val operation = active.request.operation
        val observe = operation == AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN
        view.challengeBody(clientId) { raw ->
            if (!live(active, view)) return@challengeBody
            val body = string(raw, BODY_RAW) ?: return@challengeBody poll(active)
            parse(active, view, body, { abemaChallengeBodyRead(it, clientId) }) { valid ->
                if (valid != true) return@parse stop(active, "GUEST_CHALLENGE_POLICY")
                read(active, view, view::challenge, ANSWER_UNITS, false) { text ->
                    parse(active, view, checkNotNull(text), ::abemaDeviceChallengeRead) { challenge ->
                        if (challenge == null) return@parse stop(active, "GUEST_CHALLENGE_RESPONSE")
                        if (operation == AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION)
                            return@parse complete(active, view, "CHALLENGE_VALIDATED_AND_DISCARDED", "GUEST_CHALLENGE_RESPONSE") { true }
                        view.tokenBody(challenge.deviceCode, challenge.expiresIn) { rawToken ->
                            if (!live(active, view)) return@tokenBody
                            val tokenBody = string(rawToken, BODY_RAW) ?: return@tokenBody poll(active)
                            parse(active, view, tokenBody, { validAbemaTokenBody(it, clientId, challenge.deviceCode) }) { validToken ->
                                if (validToken != true) return@parse stop(active, if (observe) "GUEST_TOKEN_POLICY" else "GUEST_CHALLENGE_POLICY")
                                if (observe) observeToken(active, view)
                                else complete(active, view, "ACCOUNT_LINK_READY", "GUEST_CHALLENGE_RESPONSE") {
                                    active.accountChallenge = runCatching {
                                        abemaAccountChallenge(guest.userId, guest.bearer, clientId, challenge.deviceCode, tokenBody,
                                            challenge.verificationUri, challenge.expiresIn, active.beganElapsedMs, clockMs())
                                    }.getOrNull()
                                    active.accountChallenge != null
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // The one token request's observation: the page's closed HTTP category
    // and, for a refusal body it read, the core's closed reading of it.
    private fun observeToken(active: Attempt, view: AbemaMetadataRuntimeView) =
        answer(active, view, view::deviceToken, ANSWER_UNITS, false) { reply, text ->
            val http = reply?.opt("http") as? String
            val schema = reply?.opt("schema")
            if (reply == null || text == null || http == null || schema != null && schema !is String ||
                reply.keys().asSequence().any { it !in setOf("state", "length", "http", "schema") }) return@answer stop(active, "STATUS_REFUSED")
            parse(active, view, text, { abemaDeviceTokenRead(http, schema as String?, it) }) { category ->
                if (category == null) stop(active, "STATUS_REFUSED")
                else complete(active, view, category, "GUEST_TOKEN_RESPONSE") { true }
            }
        }

    // Kotlin drives a discovery operation (#1300): it builds each request with
    // the shared core, the page fetches it and the core reads each answer. A
    // refused answer ends the operation as the page's refusal of it did.
    private fun fetchOperation(active: Attempt, view: AbemaMetadataRuntimeView) {
        val request = active.request
        val refused = "GUEST_${AbemaMetadataRuntimePolicy.FETCHING.getValue(request.operation)}RESPONSE"
        // Each step ends the operation on a refused read.
        fun <T> step(text: String?, read: (String) -> T?, next: (T) -> Unit) =
            parse(active, view, checkNotNull(text), read) { value -> if (value == null) stop(active, refused) else next(value) }
        fun finish(category: String, publish: () -> Unit) = complete(active, view, category, refused) { publish(); true }
        fun get(url: String, maximum: Int, next: (String?) -> Unit) =
            read(active, view, { view.fetch(url, maximum, ABEMA_REQUEST_MS, false, true, it) }, maximum, false, next)
        when (request.operation) {
            AbemaMetadataRuntimeOperation.VERIFY_EPISODE, AbemaMetadataRuntimeOperation.FETCH_EPISODE ->
                get(AbemaMetadataRuntimePolicy.episodeUrl(request.policyEpisodeId), 512 * 1024) { text ->
                    step(text, { abemaEpisodeRead(it, request.policyEpisodeId) }) { entry ->
                        finish("EXACT_EPISODE_METADATA") {
                            if (request.operation == AbemaMetadataRuntimeOperation.FETCH_EPISODE) active.entry = entry
                        }
                    }
                }
            AbemaMetadataRuntimeOperation.FETCH_SLOT -> {
                val slot = checkNotNull(request.slotRequest)
                get(slot.url(), 512 * 1024) { text ->
                    step(text, { abemaSlotRead(it, slot) }) { entry -> finish("EXACT_SLOT_METADATA") { active.entry = entry } }
                }
            }
            AbemaMetadataRuntimeOperation.FETCH_SCHEDULE -> get(AbemaMetadataRuntimePolicy.SCHEDULE, 8 * 1024 * 1024) { text ->
                step(text, { abemaScheduleRead(it, request.scheduleRequest) }) { snapshot ->
                    finish("SCHEDULE_SNAPSHOT") { active.scheduleSnapshot = snapshot }
                }
            }
            AbemaMetadataRuntimeOperation.FETCH_SEARCH -> {
                val search = checkNotNull(request.searchRequest)
                get(search.url(), 512 * 1024) { text ->
                    step(text, { abemaSearchRead(it, search) }) { reply -> finish("SEARCH_PAGE") { active.searchReply = reply } }
                }
            }
            // Only the series chain, in order: the structure and the chosen
            // group's sections on a first page, then that group's contents.
            AbemaMetadataRuntimeOperation.FETCH_SERIES -> {
                val series = checkNotNull(request.seriesRequest)
                fun contents(structure: AbemaSeriesStructure?, season: String?, group: String?, types: List<Int>) {
                    fun page(contents: AbemaSeriesContents?) {
                        val page = abemaSeriesPage(series, structure, types, contents) ?: return stop(active, refused)
                        finish("EXACT_SERIES_PAGE") { active.seriesPage = page }
                    }
                    if (types.isEmpty() || group == null || season == null) page(null)
                    else get(series.contentsUrl(group, season, types), 512 * 1024) { text ->
                        step(text, ::abemaSeriesContents, ::page)
                    }
                }
                val types = series.viewingTypes
                if (types != null) contents(null, series.seasonId, series.groupId, types)
                else get(series.seriesUrl(), 256 * 1024) { text ->
                    step(text, { abemaSeriesStructure(it, series.seriesId, series.seasonId, series.groupId) }) { structure ->
                        val group = structure.groupId
                        val season = structure.seasonId
                        if (group == null || season == null) contents(structure, season, group, emptyList())
                        else get(series.sectionsUrl(group, season), 64 * 1024) { sections ->
                            step(sections, ::abemaSeriesSections) { found ->
                                contents(structure, season, group, found)
                            }
                        }
                    }
                }
            }
            AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS -> replayLengths(active, view, checkNotNull(request.replayRequest), refused) { lengths ->
                finish("REPLAY_LENGTHS") { active.replayLengths = lengths }
            }
            else -> stop(active, "STATUS_REFUSED")
        }
    }

    // Finished broadcasts' replay lengths (#672, #1340), through playback's
    // own source path: one media token, each slot's answer and the unchanged
    // provider selector's catch-up manifest, read by the core. Five at a
    // time, starting nothing after 16 s so every request ends inside the
    // operation's budget; a slot never started is unread, for another run.
    // A refused, unreadable, live or upcoming slot keeps its listed span.
    private fun replayLengths(active: Attempt, view: AbemaMetadataRuntimeView, request: AbemaReplayLengthRequest,
        refused: String, done: (AbemaReplayLengths) -> Unit) {
        val began = clockMs()
        read(active, view, view::mediaToken, 65536, false) { tokenText ->
            parse(active, view, checkNotNull(tokenText), ::revealAbemaMediaToken) { mediaToken ->
                if (mediaToken == null) return@parse stop(active, refused)
                val found = arrayOfNulls<Long>(request.slots.size)
                var next = 0
                var running = REPLAY_WORKERS
                fun item(url: String, maximum: Int, bearer: Boolean, then: (String?) -> Unit) =
                    read(active, view, { view.fetch(url, maximum, REPLAY_ITEM_MS, true, bearer, it) }, maximum, true, then)
                fun length(slot: AbemaSlotRequest, then: (Long?) -> Unit) = item(slot.url(), 512 * 1024, true) { text ->
                    if (text == null) return@item then(null)
                    parse(active, view, text, { abemaReplayLengthSlot(it, slot.channelId, slot.slotId, wallMs()) }) { admitted ->
                        if (admitted == null) return@parse then(null)
                        view.select(admitted.playback, admitted.drm, slot.slotId, mediaToken) { raw ->
                            if (!live(active, view)) return@select
                            val selected = json(raw, 16384) ?: return@select poll(active)
                            val uri = selected.opt("uri") as? String
                            if (selected.length() != 1 || uri == null || !abemaReplayLengthManifest(uri, slot.slotId, mediaToken)) {
                                return@select then(null)
                            }
                            item(uri, DASH_MANIFEST.bytes, false) { manifest ->
                                if (manifest == null) then(null)
                                else parse(active, view, manifest, ::abemaManifestSeconds, then)
                            }
                        }
                    }
                }
                fun nextSlot() {
                    if (next < request.slots.size && clockMs() - began < REPLAY_START_MS) {
                        val index = next++
                        length(request.slots[index]) { seconds -> found[index] = seconds; nextSlot() }
                    } else if (--running == 0) {
                        val lengths = runCatching {
                            AbemaReplayLengths(request, request.slots.indices.mapNotNull { index ->
                                found[index]?.let { request.slots[index].resource to it } }.toMap(), request.slots.size - next)
                        }.getOrNull()
                        if (lengths == null) stop(active, refused) else done(lengths)
                    }
                }
                repeat(REPLAY_WORKERS) { nextSlot() }
            }
        }
    }

    private fun live(active: Attempt, view: AbemaMetadataRuntimeView) = runtimeCurrent(active) && active.view === view

    // The core reads an answer off the main thread; null when it refuses it.
    private fun <T> parse(active: Attempt, view: AbemaMetadataRuntimeView, text: String, read: (String) -> T?, next: (T?) -> Unit) {
        try {
            worker.execute {
                val value = runCatching { read(text) }.getOrNull()
                main.post(active) { if (live(active, view)) guarded(active) { next(value) } }
            }
        } catch (error: Exception) { environment.report(error); stop(active, "RUNTIME_REFUSED") }
    }

    // One request through the page: start it, wait for its answer and read
    // the body back in chunks. A replay item's refusal is null; any other
    // refusal ends the operation with the page's closed category (poll).
    private fun read(active: Attempt, view: AbemaMetadataRuntimeView, start: ((String?) -> Unit) -> Unit, maximum: Int,
        item: Boolean, done: (String?) -> Unit) = answer(active, view, start, maximum, item) { _, text -> done(text) }

    // read, also handing over the page's reply object (a device-token reply
    // names its closed HTTP category); null with a skipped item.
    private fun answer(active: Attempt, view: AbemaMetadataRuntimeView, start: ((String?) -> Unit) -> Unit, maximum: Int,
        item: Boolean, done: (JSONObject?, String?) -> Unit) {
        start { raw -> if (live(active, view)) guarded(active) {
            val handle = raw?.toIntOrNull()?.takeIf { it > 0 } ?: return@guarded poll(active)
            fun await() {
                view.reply(handle) reply@{ rawReply ->
                    if (!live(active, view)) return@reply
                    val value = json(rawReply, 256) ?: return@reply poll(active)
                    when (value.opt("state") as? String) {
                        "PENDING" -> main.delay(active, REPLY_POLL_MS) { if (live(active, view)) await() }
                        "FAILED" -> if (item) { view.release(handle); done(null, null) } else poll(active)
                        "DONE" -> {
                            val length = (value.opt("length") as? Int)?.takeIf { it in 0..maximum }
                                ?: return@reply stop(active, "STATUS_REFUSED")
                            val text = StringBuilder(length)
                            fun chunk() {
                                if (text.length == length) { view.release(handle); done(value, text.toString()); return }
                                view.body(handle, text.length) body@{ rawChunk ->
                                    if (!live(active, view)) return@body
                                    if (rawChunk == null || rawChunk == "null") return@body poll(active)
                                    val part = runCatching {
                                        val outer = JSONTokener(rawChunk.takeIf { it.length <= REPLY_CHUNK_RAW } ?: return@runCatching null)
                                        (outer.nextValue() as? String)?.takeIf { outer.nextClean() == '\u0000' }
                                    }.getOrNull()
                                    if (part.isNullOrEmpty() || text.length + part.length > length) return@body stop(active, "STATUS_REFUSED")
                                    text.append(part); chunk()
                                }
                            }
                            chunk()
                        }
                        else -> stop(active, "STATUS_REFUSED")
                    }
                }
            }
            await()
        } }
    }

    fun cancel(nonce: String) {
        main.checkThread()
        attempt?.takeIf { it.request.nonce == nonce }?.let { stop(it, "CANCELLED") }
    }
    private fun stop(active: Attempt, category: String) {
        main.checkThread()
        if (attempt !== active || !admission.beginCleanup(active.run)) return
        attempt = null
        main.remove(active)
        try { active.preparation.cancel() } catch (error: Throwable) {
            active.cleanupFailed.set(true); environment.report(error)
        }
        cleanup.execute {
            try { active.preparation.cancelTransport() } catch (error: Throwable) {
                active.cleanupFailed.set(true); environment.report(error)
            } finally { active.cancellationFinished.countDown() }
        }
        val dispatched = admission.destroyBeforeRouteClear(active.run, {
            val view = active.view
            val destroyed = view?.destroy() ?: true
            if (view?.cleanupConfirmed == false) active.cleanupFailed.set(true)
            if (destroyed) active.view = null else retain(active)
            destroyed
        }) {
            active.progress("ENDING")
            main.delay(active, 20_000) { finish(active, false, category) }
            try { environment.clear {
                cleanup.execute {
                    try {
                        if (!active.prepared.await(15, TimeUnit.SECONDS) ||
                            !active.cancellationFinished.await(5, TimeUnit.SECONDS)) active.cleanupFailed.set(true)
                    } catch (error: Exception) { active.cleanupFailed.set(true); environment.report(error) }
                    try { active.preparation.close() } catch (error: Throwable) {
                        active.cleanupFailed.set(true); environment.report(error)
                    }
                    val confirmed = !active.cleanupFailed.get() && active.preparation.cleanupConfirmed
                    // Protected owner read AFTER confirmed teardown, never on
                    // main. A changed owner suppresses the candidate metadata.
                    val ownerCurrent = if (confirmed) runCatching {
                        val owner = active.owner
                        owner != null && environment.sameOwner(owner) &&
                            (active.request.expectedOwnerProof == null || active.request.expectedOwnerProof == owner.proof)
                    }.onFailure(environment::report).getOrDefault(false) else false
                    main.post(active) { finish(active, confirmed, if (ownerCurrent) category else "OWNER_CHANGED") }
                }
            } } catch (error: Throwable) {
                environment.report(error); finish(active, false, category)
            }
        }
        if (!dispatched) {
            retain(active); main.remove(active)
            active.completed(AbemaMetadataRuntimeResult("CLEANUP_FAILED"))
        }
    }
    private fun retain(active: Attempt) {
        active.replayLengths = null
        active.searchReply = null
        active.scheduleSnapshot = null
        active.seriesPage = null
        active.entry = null
        active.accountChallenge = null
        active.accountValidation = null
        active.retained.set(true); retainedAttempt = active
    }
    private fun finish(active: Attempt, confirmed: Boolean, category: String) {
        main.checkThread()
        admission.finishCleanup(active.run, confirmed, { main.remove(active) }) { safe ->
            if (!safe) retain(active)
            val admitted = safe && runCatching(active.request.canRemainActive).getOrDefault(false) &&
                clockMs() < active.request.deadlineElapsedMs
            val outcome = if (!safe) "CLEANUP_FAILED" else if (!admitted) "CANCELLED" else category
            val entry = active.entry.takeIf { outcome in setOf("EXACT_EPISODE_METADATA", "EXACT_SLOT_METADATA") }
            val seriesPage = active.seriesPage.takeIf { outcome == "EXACT_SERIES_PAGE" }
            val scheduleSnapshot = active.scheduleSnapshot.takeIf { outcome == "SCHEDULE_SNAPSHOT" }
            val searchReply = active.searchReply.takeIf { outcome == "SEARCH_PAGE" }
            val replayLengths = active.replayLengths.takeIf { outcome == "REPLAY_LENGTHS" }
            active.replayLengths = null
            active.searchReply = null
            active.scheduleSnapshot = null
            active.seriesPage = null
            val challenge = active.accountChallenge?.takeIf { outcome == "ACCOUNT_LINK_READY" && clockMs() < it.deadlineElapsedMs }
            val validation = active.accountValidation?.takeIf { outcome == "ACCOUNT_VALIDATION_READY" &&
                clockMs() >= active.beganElapsedMs && clockMs() < it.deadlineElapsedMs }
            active.entry = null
            active.accountChallenge = null
            active.accountValidation = null
            val missingPrivateResult = outcome == "ACCOUNT_LINK_READY" && challenge == null ||
                outcome == "ACCOUNT_VALIDATION_READY" && validation == null
            active.completed(AbemaMetadataRuntimeResult(if (missingPrivateResult) "CANCELLED" else outcome, entry, challenge, validation, seriesPage, scheduleSnapshot, searchReply,
                replayLengths))
        }
    }

    companion object {
        // How often a pending page request is asked for its answer.
        private const val REPLY_POLL_MS = 20L
        // The guest chain's longest answer: the page reads at most 64 KiB,
        // so at most as many UTF-16 units.
        private const val ANSWER_UNITS = 65536
        // A request body the page built (at most 8 KiB) as its page result,
        // each character escaped at most 6 characters.
        private const val BODY_RAW = 8192 * 6 + 2
        // One body chunk's page result: 262,144 units, each escaped at most 6 characters.
        private const val REPLY_CHUNK_RAW = 262_144 * 6 + 2
        // A replay-length run (#672): concurrent slots, the time after which
        // none starts, and one slot or manifest request's limit.
        private const val REPLAY_WORKERS = 5
        private const val REPLAY_START_MS = 16_000L
        private const val REPLAY_ITEM_MS = 7000
        private val FAILURES = setOf("HTTP", "RESPONSE", "POLICY", "RUNTIME", "TIMEOUT", "PROFILE_HTTP", "PROFILE_RESPONSE",
            "REPLAY_RESPONSE", "REPLAY_TIMEOUT", "REPLAY_TRANSPORT", "REPLAY_REDIRECT",
            "REPLAY_HTTP_401", "REPLAY_HTTP_403", "REPLAY_HTTP_404", "REPLAY_HTTP_410", "REPLAY_HTTP_429",
            "REPLAY_HTTP_3XX", "REPLAY_HTTP_4XX", "REPLAY_HTTP_5XX", "REPLAY_HTTP_OTHER",
            "SEARCH_RESPONSE", "SEARCH_TIMEOUT", "SEARCH_TRANSPORT", "SEARCH_REDIRECT",
            "SEARCH_HTTP_401", "SEARCH_HTTP_403", "SEARCH_HTTP_404", "SEARCH_HTTP_410", "SEARCH_HTTP_429",
            "SEARCH_HTTP_3XX", "SEARCH_HTTP_4XX", "SEARCH_HTTP_5XX", "SEARCH_HTTP_OTHER",
            "SCHEDULE_RESPONSE", "SCHEDULE_TIMEOUT", "SCHEDULE_TRANSPORT", "SCHEDULE_REDIRECT",
            "SCHEDULE_HTTP_401", "SCHEDULE_HTTP_403", "SCHEDULE_HTTP_404", "SCHEDULE_HTTP_410", "SCHEDULE_HTTP_429",
            "SCHEDULE_HTTP_3XX", "SCHEDULE_HTTP_4XX", "SCHEDULE_HTTP_5XX", "SCHEDULE_HTTP_OTHER",
            "SLOT_RESPONSE", "SLOT_TIMEOUT", "SLOT_TRANSPORT", "SLOT_REDIRECT",
            "SLOT_HTTP_401", "SLOT_HTTP_403", "SLOT_HTTP_404", "SLOT_HTTP_410", "SLOT_HTTP_429",
            "SLOT_HTTP_3XX", "SLOT_HTTP_4XX", "SLOT_HTTP_5XX", "SLOT_HTTP_OTHER",
            "SERIES_RESPONSE", "SERIES_TIMEOUT", "SERIES_TRANSPORT", "SERIES_REDIRECT",
            "SERIES_HTTP_401", "SERIES_HTTP_403", "SERIES_HTTP_404", "SERIES_HTTP_410", "SERIES_HTTP_429",
            "SERIES_HTTP_3XX", "SERIES_HTTP_4XX", "SERIES_HTTP_5XX", "SERIES_HTTP_OTHER",
            "PROFILE_TIMEOUT", "EPISODE_RESPONSE", "EPISODE_TIMEOUT", "EPISODE_TRANSPORT", "EPISODE_REDIRECT",
            "EPISODE_HTTP_401", "EPISODE_HTTP_403", "EPISODE_HTTP_404", "EPISODE_HTTP_410", "EPISODE_HTTP_429",
            "EPISODE_HTTP_3XX", "EPISODE_HTTP_4XX", "EPISODE_HTTP_5XX", "EPISODE_HTTP_OTHER",
            "CHALLENGE_POLICY", "CHALLENGE_RESPONSE", "CHALLENGE_TIMEOUT", "CHALLENGE_TRANSPORT", "CHALLENGE_REDIRECT",
            "CHALLENGE_HTTP_401", "CHALLENGE_HTTP_403", "CHALLENGE_HTTP_404", "CHALLENGE_HTTP_410", "CHALLENGE_HTTP_429",
            "CHALLENGE_HTTP_3XX", "CHALLENGE_HTTP_4XX", "CHALLENGE_HTTP_5XX", "CHALLENGE_HTTP_OTHER",
            "TOKEN_POLICY", "TOKEN_RESPONSE", "TOKEN_TIMEOUT", "TOKEN_TRANSPORT", "TOKEN_REDIRECT", "TOKEN_CHALLENGE_EXPIRED")
        fun safeEpisodeTitle(title: String): Boolean {
            if (title.length !in 1..160 || title != title.trim()) return false
            var at = 0
            while (at < title.length) {
                val character = title[at++]
                val codePoint = if (Character.isHighSurrogate(character)) {
                    if (at == title.length || !Character.isLowSurrogate(title[at])) return false
                    Character.toCodePoint(character, title[at++])
                } else {
                    if (Character.isLowSurrogate(character)) return false
                    character.code
                }
                if (Character.isISOControl(codePoint) || Character.getType(codePoint) == Character.FORMAT.toInt()) return false
            }
            return true
        }
    }
}
