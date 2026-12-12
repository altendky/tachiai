package net.fstab.tachiai.platform.network

import java.io.File
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure
import net.fstab.tachiai.presentation.*
import org.json.JSONArray
import org.json.JSONObject
import kotlin.reflect.typeOf
import net.fstab.tachiai.core.ConformanceVectors
import net.fstab.tachiai.core.FailureRoute
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.RouteEvent
import net.fstab.tachiai.core.RoutePool
import net.fstab.tachiai.core.RouteStep
import net.fstab.tachiai.core.RouteStepResult
import net.fstab.tachiai.core.RoutingCapabilities
import net.fstab.tachiai.core.startupRejectionRetryable
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// #991: the shared core's route engine vectors (conformance/routes), run
// against Android's adapter. Where Android keeps a Kotlin class of its own
// (pools, retryability, the startup walk's leases and receipts), its result
// must match the core's expected result; the viewer's feed failures and
// transport evidence must reach the recovery trigger as the vectors state
// them. Every engine suite must also reach its owners intact through
// Android's process-wide facade (RouteOwnershipEngine).
//
// Cases that exercise a state Kotlin cannot construct are listed in `skipped`
// with the reason. Android no longer has its own recovery group, walk order
// or pass (switch-group, walk-order, recovery-pass): those are the engine's,
// and they differ on purpose from Android before the engine (D3 groups feeds
// on one configuration across instances; R12 changes playback after a
// settings change). ViewerRouteRunTest checks them through the viewer's run.
class RouteEngineDifferentialTest {
    private val root = File(checkNotNull(System.getProperty("tachiai.conformance")), "routes")
    private fun cases(file: String): List<JSONObject> = JSONObject(File(root, file).readText()).getJSONArray("cases")
        .let { array -> (0 until array.length()).map(array::getJSONObject) }
    private val profile = parseConnectionProfile("http://fixture-user:fixture-secret@proxy.example.test:3128".toByteArray())

    private fun upper(camel: String) = camel.replace(Regex("([a-z0-9])([A-Z])"), "$1_$2").uppercase()
    private fun camel(upperSnake: String) = upperSnake.lowercase().split('_')
        .mapIndexed { index, part -> if (index == 0) part else part.replaceFirstChar { it.uppercaseChar() } }.joinToString("")
    private fun JSONObject.nullable(key: String): Any? = opt(key).takeUnless { it == JSONObject.NULL }

    // Configured routes as Android's model: the choice, and a saved route's
    // configuration key or MISSING.
    private fun choice(route: JSONObject): SourceRouteChoice = route.getJSONObject("choice").let {
        if (it.getString("kind") == "systemNetwork") SourceRouteChoice.system
        else SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, it.getString("routeId"), route.getString("name"))
    }
    private fun key(route: JSONObject): String? = route.getJSONObject("config")
        .takeIf { it.getString("kind") == "key" }?.getString("key")
    private fun service(name: String) = PrototypeService.valueOf(upper(name))
    private fun runnable(instance: JSONObject) = instance.getJSONArray("routes").let { routes ->
        (0 until routes.length()).all { routes.getJSONObject(it).getBoolean("runnable") }
    }

    private fun snapshot(instance: JSONObject): ProviderRoutePoolSnapshot {
        val routes = instance.getJSONArray("routes").let { array -> (0 until array.length()).map(array::getJSONObject) }
        val choices = routes.map(::choice)
        val owner = ProviderInstance(instance.getString("instanceId"), service(instance.getString("service")), "Fixture",
            setup = ProviderSetup(choices.firstOrNull(), fallbackRoutes = choices.drop(1)))
        val saved = routes.filter { choice(it).mode == SourceRouteMode.SAVED_CONNECTION }
        val keys = saved.associate { choice(it).connectionId!! to (key(it) ?: "MISSING") }
        val profiles = saved.filter { key(it) != null }.associate { choice(it).connectionId!! to profile }
        return providerRoutePoolSnapshot(owner, profiles, keys)
    }

    private fun evidence(json: JSONObject) = ProviderTransportEvidence(ProviderTransportFailure.valueOf(upper(json.getString("failure"))),
        ProviderTransportPhase.valueOf(upper(json.getString("phase"))), json.getBoolean("localCancellation"))
    private fun rejection(json: JSONObject) = ProviderStartupRejection(ProviderStartupFailure.valueOf(upper(json.getString("reason"))),
        (json.nullable("transport") as JSONObject?)?.let(::evidence))
    private fun feedFailure(json: JSONObject) = PrototypeFeedFailure(PrototypeFailureReason.valueOf(upper(json.getString("reason"))),
        httpStatus = (json.nullable("httpStatus") as Int?),
        playerCode = (json.nullable("player") as JSONObject?)?.let { it.nullable("code") as Int? })
    private fun feedTransport(json: JSONObject?) = json?.let {
        NativePlaybackTransportFailure(NativeFailureStage.MEDIA_REQUEST_OPEN, it.getLong("ageMs"), evidence(it.getJSONObject("evidence")))
    }
    private fun strings(array: JSONArray) = (0 until array.length()).map(array::getString)

    private fun check(file: String, actual: (JSONObject) -> Any?, expected: (JSONObject) -> Any? = { it.get("expected").normalized() },
        skipped: Map<String, String> = emptyMap()) {
        val failures = mutableListOf<String>()
        val seen = mutableSetOf<String>()
        for (case in cases(file)) {
            val name = case.getString("name")
            if (name in skipped) { seen += name; continue }
            val input = case.getJSONObject("input")
            val result = runCatching { actual(input) }.getOrElse { "threw ${it::class.simpleName}" }
            val wanted = expected(case)
            if (result != wanted) failures += "$file: $name: Kotlin <$result>, core <$wanted>"
        }
        assertEquals("$file: unknown skipped cases", skipped.keys, seen)
        assertEquals(emptyList<String>(), failures)
    }

    private fun Any?.normalized(): Any? = when (this) {
        null, JSONObject.NULL -> null
        is JSONObject -> keys().asSequence().associateWith { get(it).normalized() }
        is JSONArray -> (0 until length()).map { get(it).normalized() }
        is Int -> toLong()
        else -> this
    }

    @Test fun `pool proofs and identities are Android's byte for byte`() = check("pool.json", { input ->
        val pool = snapshot(input.getJSONObject("instance"))
        listOf(pool.proof) + pool.candidates.map { listOf(it.proof, it.routeIdentity, it.available) }
    }, { case ->
        val pool = case.getJSONObject("expected")
        val candidates = pool.getJSONArray("candidates")
        listOf(pool.getString("proof")) + (0 until candidates.length()).map { index ->
            candidates.getJSONObject(index).let { listOf(it.getString("proof"), it.getString("identity"), it.getBoolean("available")) }
        }
    }, skipped = mapOf("a route kind the build cannot run is unavailable but keeps its proofs" to "D4: Android runs every kind"))

    @Test fun `pool resolution matches Android`() = check("pool-resolve.json", { input ->
        val json = input.getJSONObject("pool")
        val candidates = json.getJSONArray("candidates").let { array -> (0 until array.length()).map(array::getJSONObject) }
        val choices = candidates.map { candidate -> choice(JSONObject().put("choice", candidate.getJSONObject("choice"))
            .put("name", candidate.getJSONObject("name").optString("title", "System network"))) }
        val owner = ProviderInstance(json.getString("instanceId"), service(json.getString("service")), "Fixture",
            setup = ProviderSetup(choices.firstOrNull(), fallbackRoutes = choices.drop(1)))
        val pool = ProviderRoutePoolSnapshot(owner, candidates.zip(choices).map { (candidate, choice) ->
            ProviderRouteCandidate(choice, profile.takeIf { candidate.getBoolean("available") }, candidate.getBoolean("available"),
                candidate.getString("proof"), candidate.getString("identity"))
        }, ConformanceVectors.decode(json, typeOf<RoutePool>()) as RoutePool)
        runCatching { pool.resolve(input.nullable("expectedProof") as String?).proof }
            .getOrElse { "failed ${camel((it as ProviderRoutePoolException).reason.name)}" }
    }, { case ->
        val expected = case.getJSONObject("expected")
        if (expected.getString("kind") == "resolved") expected.getJSONObject("candidate").getString("proof")
        else "failed ${expected.getString("failure")}"
    })

    @Test fun `transport retryability matches Android`() =
        check("transport-retryable.json", { evidence(it.getJSONObject("evidence")).retryableAvailability })

    @Test fun `startup rejection retryability matches Android`() =
        check("startup-rejection-retryable.json", { startupRejectionRetryable(rejection(it.getJSONObject("rejection")).toCore()) })

    @Test fun `route transport feed failures match Android`() = check("transport-feed-failure.json", { input ->
        routeTransportFailure(feedFailure(input.getJSONObject("failure")), feedTransport(input.nullable("transport") as JSONObject?))
    })

    @Test fun `switch triggers match Android`() = check("switch-wanted.json", { input ->
        routeSwitchWanted(FeedAutoRecoveryDecision.valueOf(upper(input.getString("decision"))),
            feedFailure(input.getJSONObject("failure")), feedTransport(input.nullable("transport") as JSONObject?),
            input.getInt("configuredRoutes"))
    })

    // Android's process-wide facade hands each effect to the owner of its
    // scope or run, or returns it to the caller: together they are exactly the
    // engine's effects, each owner's in the engine's order, with the same
    // answers. Every route_engine_run suite (startup, binding, plan, recovery,
    // holds, config-change) passes through it.
    @Suppress("UNCHECKED_CAST")
    @Test fun `every engine effect reaches its owner through the process facade`() {
        val failures = mutableListOf<String>()
        var checked = 0
        for ((file, suite) in ConformanceVectors.suites()) {
            if (file.parentFile.name != "routes" || suite.getString("function") != "route_engine_run") continue
            val cases = suite.getJSONArray("cases")
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val where = "${file.name}: ${case.getString("name")}"
                val input = case.getJSONObject("input")
                val capabilities = ConformanceVectors.decode(input.getJSONObject("capabilities"),
                    typeOf<RoutingCapabilities>()) as RoutingCapabilities
                val steps = ConformanceVectors.decode(input.getJSONArray("steps"), typeOf<List<RouteStep>>()) as List<RouteStep>
                val expected = ConformanceVectors.decode(case.getJSONArray("expected"),
                    typeOf<List<RouteStepResult>>()) as List<RouteStepResult>
                val engine = RouteOwnershipEngine(capabilities = capabilities)
                val carried = mutableListOf<Pair<RouteCaller, RouteEffect>>()
                fun owner(key: RouteCaller) = object : RouteEffectOwner {
                    override fun carry(effects: List<RouteEffect>) { effects.forEach { carried += key to it } }
                }
                steps.forEachIndexed { at, step ->
                    when (val event = step.event) {
                        is RouteEvent.ScopeOpened -> engine.registerScope(event.scope, owner(RouteCaller.Scope(event.scope)))
                        is RouteEvent.PlaybackStarted -> engine.registerRun(event.run, owner(RouteCaller.Run(event.run)))
                        else -> Unit
                    }
                    carried.clear()
                    val returned = engine.apply(step.nowMs, step.event)
                    val answers = step.queries.map(engine::query)
                    val want = expected[at]
                    val got = returned + carried.map { it.second }
                    if (got.map(Any::toString).sorted() != want.effects.map(Any::toString).sorted())
                        failures += "$where step $at: effects $got, expected ${want.effects}"
                    for (key in carried.map { it.first }.distinct()) {
                        val mine = carried.filter { it.first == key }.map { it.second }
                        if (want.effects.filter { it in mine } != mine) failures += "$where step $at: $key out of order"
                    }
                    if (answers != want.answers) failures += "$where step $at: answers $answers, expected ${want.answers}"
                }
                checked++
            }
        }
        assertTrue(checked > 100)
        assertEquals(emptyList<String>(), failures)
    }

    @Test fun `the startup walk matches ProviderRouteStartup`() = check("startup.json", { input -> StartupHarness(input).run() },
        { case -> coreStartup(case) }, skipped = mapOf(
            "a scope for an instance that is not configured is revoked" to
                "Android's pool capture throws before a scope exists; the engine reports a revoked scope",
            "D4: a route kind the build cannot run is skipped like a missing profile" to "D4: Android runs every kind",
            "D4: no runnable route is exhausted without a System fallback" to "D4: Android runs every kind",
            "unconfirmedCleanup replaces an earlier stop" to
                "Android reaches an unconfirmed cleanup after another stop only through its lease receipts, which stay native",
        ))

    private fun title(route: Any?) = (route as? JSONObject)?.let { it.optString("title").ifEmpty { "System network" } }
    // The route a progress names, as the vectors' title gives it.
    private fun label(route: FailureRoute?) = when (route) {
        null -> null
        FailureRoute.SystemNetwork -> SourceRouteChoice.system.title
        is FailureRoute.Imported -> route.title
    }

    // The core's effects a startup harness can observe, flattened in order.
    private fun coreStartup(case: JSONObject): List<String> {
        val steps = case.getJSONArray("expected")
        val lines = mutableListOf<String>()
        for (index in 0 until steps.length()) {
            val result = steps.getJSONObject(index)
            val effects = result.getJSONArray("effects")
            for (effect in (0 until effects.length()).map(effects::getJSONObject)) when (effect.getString("kind")) {
                "progress" -> effect.getJSONObject("progress").let {
                    lines += "progress ${upper(it.getString("phase"))} ${it.getInt("ordinal")}/${it.getInt("count")} " +
                        "${title(it.nullable("route"))} ${(it.nullable("failure") as String?)?.let(::upper)} ${it.getBoolean("exhausted")}"
                }
                "tryRoute" -> lines += "try ${effect.getJSONObject("candidate").getString("proof")} ${effect.nullable("deadlineMs")}"
                "scopeResult" -> effect.getJSONObject("outcome").let {
                    lines += when (it.getString("kind")) {
                        "failed" -> "failed ${upper(it.getJSONObject("rejection").getString("reason"))} " +
                            "${it.getBoolean("exhausted")} ${title(it.nullable("route"))}"
                        else -> "${it.getString("kind")} ${it.getJSONObject("candidate").getString("proof")}"
                    }
                }
            }
            val answers = result.getJSONArray("answers")
            for (answer in (0 until answers.length()).map(answers::getJSONObject)) lines += when (answer.getString("kind")) {
                "use" -> "answer use ${answer.getJSONObject("candidate").getString("proof")}"
                "refuse" -> "answer refuse"
                "wait" -> "answer wait"
                else -> "answer unknown"
            }
        }
        return lines
    }

    // Drives one ProviderRouteStartup through a vector's steps. A provider
    // attempt consumes the following steps until its AttemptResult.
    private inner class StartupHarness(input: JSONObject) {
        private val steps = input.getJSONArray("steps").let { array -> (0 until array.length()).map(array::getJSONObject) }
        private var index = 0
        private var now = 0L
        private var settings: JSONObject? = null
        private var read: JSONObject = JSONObject().put("kind", "unchanged")
        private var pool: ProviderRoutePoolSnapshot? = null
        private var scope: ProviderRouteStartup? = null
        private var alarm: (() -> Unit)? = null
        private var deadline = 0L
        private var poisoned = false
        private var closed = false
        private val deferred = mutableListOf<JSONObject>()
        val lines = mutableListOf<String>()

        private fun observe(read: JSONObject) {
            this.read = read
            if (read.getString("kind") == "snapshot") settings = read.getJSONObject("settings")
        }

        private fun instance(id: String): JSONObject? = settings?.getJSONArray("instances")?.let { array ->
            (0 until array.length()).map(array::getJSONObject).singleOrNull { it.getString("instanceId") == id }
        }

        private fun current(): Boolean = when (read.getString("kind")) {
            "failed" -> false
            "cancelled" -> true
            else -> instance(pool!!.configuredInstance.id)?.let { snapshot(it).proof == pool!!.proof } == true
        }

        private fun answer(query: JSONObject) {
            val scope = scope!!
            lines += when {
                closed -> "answer unknown"
                scope.progress.phase in setOf(ProviderStartupPhase.FAILED, ProviderStartupPhase.CANCELLED,
                    ProviderStartupPhase.EXPIRED, ProviderStartupPhase.REVOKED, ProviderStartupPhase.CLEANUP_UNCONFIRMED) -> "answer refuse"
                scope.selectedRoute != null -> "answer use ${scope.selectedRoute!!.proof}"
                else -> "answer wait"
            }
            check(query.getString("kind") == "instance")
        }

        private fun answers(step: JSONObject) {
            val queries = step.getJSONArray("queries")
            for (index in 0 until queries.length()) answer(queries.getJSONObject(index))
        }

        private fun flush() { deferred.forEach(::answers); deferred.clear() }

        private fun result(result: ProviderStartupResult<*>) {
            lines += when (result) {
                is ProviderStartupResult.Ready -> "ready ${result.owner.proof}"
                is ProviderStartupResult.HeldForMutation -> "heldForMutation ${result.owner.proof}"
                is ProviderStartupResult.Failed -> "failed ${result.failure.reason.name} ${scope!!.progress.exhausted} " +
                    "${pool!!.attemptedRoute(scope!!.progress)?.title}"
            }
        }

        private fun outcome(json: JSONObject): ProviderStartupAttempt<String> = when (json.getString("kind")) {
            "admitted" -> ProviderStartupAttempt.Admitted("response")
            "requiresMutation" -> ProviderStartupAttempt.RequiresMutation
            else -> ProviderStartupAttempt.Rejected(rejection(json.getJSONObject("rejection")))
        }

        // Steps between a TryRoute and its result, processed inside the attempt.
        private fun attempt(): ProviderStartupAttempt<String> {
            while (true) {
                val step = steps[++index]
                now = step.getLong("nowMs")
                val event = step.getJSONObject("event")
                if (event.getString("kind") == "attemptResult") {
                    observe(event.getJSONObject("read"))
                    deferred += step
                    return outcome(event.getJSONObject("outcome"))
                }
                other(event)
                answers(step)
            }
        }

        private fun other(event: JSONObject) {
            when (event.getString("kind")) {
                "tick" -> {
                    val due = alarm?.takeIf { now >= deadline }
                    if (due != null) due() else scope?.canContinue()
                }
                "scopeGate" -> { observe(event.getJSONObject("read")); if (alarm == null) scope!!.checkCurrent() }
                "scopeCancelled" -> scope!!.cancel()
                "scopeCleanupUnconfirmed" -> { poisoned = true; scope!!.canContinue() }
                "settingsObserved" -> observe(event.getJSONObject("read"))
                else -> error("unsupported ${event.getString("kind")}")
            }
        }

        fun run(): List<String> {
            while (index < steps.size) {
                val step = steps[index]
                now = step.getLong("nowMs")
                val event = step.getJSONObject("event")
                when (event.getString("kind")) {
                    "scopeOpened" -> {
                        pool = snapshot(instance(event.getString("instanceId"))!!.also { check(runnable(it)) })
                        deadline = (event.nullable("deadlineMs") as Number?)?.toLong() ?: Math.addExact(now, 45_000L)
                        val skip = strings(event.getJSONArray("skip")).toSet()
                        scope = ProviderRouteStartup(pool!!, deadline, { now }, ::current, { progress ->
                            lines += "progress ${progress.phase} ${progress.ordinal}/${progress.count} ${label(progress.route)} " +
                                "${progress.failure} ${progress.exhausted}"
                        }, { _, action -> alarm = action; AutoCloseable { alarm = null } },
                            canPublishLocally = { !poisoned }, skipRouteIdentities = skip)
                    }
                    "scopeWalk" -> {
                        observe(event.getJSONObject("read"))
                        val mode = event.getJSONObject("mode")
                        result(when (mode.getString("kind")) {
                            "holdFirst" -> scope!!.holdFirstForMutation()
                            "holdExact" -> scope!!.holdForMutation(mode.getString("proof"))
                            else -> scope!!.runReadOnly { owner, context ->
                                flush()
                                lines += "try ${owner.proof} ${context.deadlineElapsedMs.takeUnless { it == Long.MAX_VALUE }}"
                                attempt()
                            }
                        })
                        flush()
                    }
                    "scopeClosed" -> { scope!!.close(); closed = true }
                    else -> other(event)
                }
                answers(step)
                index++
            }
            return lines
        }
    }
}
