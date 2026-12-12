package net.fstab.tachiai.provider.abema.account

import android.app.Application
import android.app.Service
import android.content.Intent
import android.content.Context
import android.os.*
import android.os.Process
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.platform.diagnostics.diagnosticMessage
import net.fstab.tachiai.platform.diagnostics.logDiagnostic
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.presentation.validProviderInstanceId

// Closed RAM-only protocol. Bundle keys are unique; no JSON parsing or generic
// Parcelable/Serializable values are admitted. Credentials never enter Intents.
internal object AbemaAccountAccessIpc {
    const val OPEN = 1; const val ACQUIRE = 2; const val CHECK = 3; const val CLOSE = 4
    const val READY = 5; const val RESULT = 6; const val CHECKED = 7; const val CLOSED = 8; const val REVOKED = 9
    // Service to client: the acquired lease now expires later (same account).
    const val RENEWED = 10
    const val IPC_MS = 5000L
    // A durable CHECK reads protected owner and account storage that renewal
    // and other playback contend for (#729). The service bounds that work by
    // CHECK_MS; the client waits CHECK_REPLY_MS from dispatch for its verdict.
    const val CHECK_MS = 10_000L
    const val CHECK_REPLY_MS = CHECK_MS + 2_000L
    // A session's end waits up to END_MS for its work and owner attachment to
    // confirm cleanup, such as a cancelled validation finishing a store read or
    // route teardown (#783). The client waits CLOSE_REPLY_MS for that CLOSED,
    // so an end confirmed within the service's bound is never lost to the
    // client's own timer. Both stay inside the viewer's 20 s cleanup deadline.
    const val END_MS = 10_000L
    const val CLOSE_REPLY_MS = END_MS + 2_000L
    enum class Status { ACCOUNT, GUEST, FAILURE }
    class Request(val nonce: String, val instance: String, val proof: String, val source: String,
        val deadline: Long, val playback: Boolean, val continuousPlayback: Boolean = false) {
        override fun toString() = "AbemaAccountAccessRequest(redacted)"
    }
    class Result(val status: Status, val grant: AbemaAccountGrant? = null, val deviceId: String? = null,
        val failure: AbemaAccountFailure? = null) {
        override fun toString() = "AbemaAccountAccessResult(${status.name})"
    }
    private val keys = setOf("nonce", "instance", "proof", "source", "deadline", "playback", "sequence")
    fun fields(bundle: Bundle): Map<String, Any>? = runCatching {
        var size = 0
        buildMap {
            if (bundle.size() !in 7..13) return null
            for (key in bundle.keySet()) {
                if (key.length > 16) return null
                @Suppress("DEPRECATION") val value = bundle.get(key)
                if (value !is String && value !is Long && value !is Boolean) return null
                if (value is String) { size += value.length; if (value.length > 6144) return null }
                if (size > 8192) return null
                put(key, value)
            }
        }
    }.getOrNull()
    fun request(fields: Map<String, Any>, now: Long): Request? {
        val continuous = fields["continuous"] == true
        if (fields.keys != keys + (if (continuous) setOf("continuous") else emptySet()) ||
            now < 0 || fields["sequence"] !is Long || (fields["sequence"] as Long) < 1) return null
        val nonce = fields["nonce"] as? String ?: return null
        val instance = fields["instance"] as? String ?: return null
        val proof = fields["proof"] as? String ?: return null
        val source = fields["source"] as? String ?: return null
        val deadline = fields["deadline"] as? Long ?: return null
        val playback = fields["playback"] as? Boolean ?: return null
        if (!nonce.matches(Regex("[a-f0-9]{32}")) || !validProviderInstanceId(instance) ||
            !proof.matches(Regex("[a-f0-9]{64}")) || !source.matches(Regex("[a-f0-9]{64}")) ||
            deadline <= now || deadline - now > 300000 || (continuous && !playback)) return null
        return Request(nonce, instance, proof, source, deadline, playback, continuous)
    }
    fun base(request: Request, sequence: Long): Map<String, Any> = mapOf("nonce" to request.nonce,
        "instance" to request.instance, "proof" to request.proof, "source" to request.source,
        "deadline" to request.deadline, "playback" to request.playback, "sequence" to sequence) +
        (if (request.continuousPlayback) mapOf("continuous" to true) else emptyMap())
    fun matches(fields: Map<String, Any>, request: Request, sequence: Long) =
        base(request, sequence).all { (key, value) -> fields[key] == value }
    // The wire deadline always bounds startup. Only an acquired playback lease
    // can continue beyond it; grant/owner/revision admission remains separate.
    fun sessionCurrent(request: Request, began: Long, now: Long, acquired: Boolean): Boolean =
        began >= 0 && now >= began && ((request.continuousPlayback && request.playback && acquired) || now < request.deadline)

    fun operationDeadline(request: Request, began: Long, acquired: Boolean, limitMs: Long): Long? {
        if (began < 0 || limitMs !in 1L..ABEMA_ACCOUNT_LIMITS.checkMs || began > Long.MAX_VALUE - limitMs) return null
        val bounded = began + limitMs
        return (if (request.continuousPlayback && request.playback && acquired) bounded else minOf(request.deadline, bounded))
            .takeIf { it > began }
    }
    fun result(fields: Map<String, Any>, request: Request, sequence: Long, wall: Long): Result? = runCatching {
        if (!matches(fields, request, sequence)) return null
        val status = Status.valueOf(fields["status"] as? String ?: return null)
        when (status) {
            Status.GUEST -> if (fields.keys == base(request, sequence).keys + "status") Result(status) else null
            Status.FAILURE -> if (fields.keys == base(request, sequence).keys + setOf("status", "failure"))
                Result(status, failure = AbemaAccountFailure.valueOf(fields["failure"] as? String ?: return null)) else null
            Status.ACCOUNT -> {
                if (fields.keys != base(request, sequence).keys + setOf("status", "userId", "bearer", "expiry") +
                    (if (request.playback) setOf("deviceId") else emptySet())) return null
                val grant = decodedAbemaGrant(fields["bearer"] as? String ?: return null,
                    fields["userId"] as? String ?: return null, wall)
                if (fields["expiry"] != grant.expiresAtMs) return null
                val device = if (request.playback) abemaPlaybackDeviceId(grant, wall) else null
                if (request.playback && fields["deviceId"] != device) return null
                Result(status, grant, device)
            }
        }
    }.getOrNull()
    // One closed line naming why an account lease stopped (#729): the
    // client's or service's event and its cause as closed names, flags and a
    // bounded age. Never account values; the core redacts anything else.
    fun lossLine(side: DiagnosticKey, event: String, cause: String, playback: Boolean, continuous: Boolean,
        acquired: Boolean, ageMs: Long? = null): String = diagnosticMessage(DiagnosticTag.ABEMA_ACCOUNT,
        side to event, DiagnosticKey.CAUSE to cause, DiagnosticKey.PLAYBACK to playback,
        DiagnosticKey.CONTINUOUS to continuous, DiagnosticKey.ACQUIRED to acquired,
        DiagnosticKey.AGE_MS to ageMs?.takeIf { it >= 0 }?.coerceAtMost(86_400_000L))
    fun bundle(fields: Map<String, Any>) = Bundle().apply {
        for ((key, value) in fields) when (value) {
            is String -> putString(key, value); is Long -> putLong(key, value); is Boolean -> putBoolean(key, value)
            else -> error("Unsupported private field")
        }
    }
}

// Validation is shared only for the exact captured candidate proof. Another
// configured route cannot inherit this candidate's accepted profile response.
internal class AbemaAccountAccessOwnerRegistry {
    private class Entry(val owner: AbemaAccountAccessOwner, val routeCurrent: () -> Boolean) {
        val retired = AtomicBoolean()
        @Volatile var revoked = false
    }
    private val shared = ConcurrentHashMap<String, Entry>()
    private val retired = ConcurrentHashMap.newKeySet<AbemaAccountAccessOwner>()
    internal val retiredCount get() = retired.size
    fun owner(instanceId: String, ownerProof: String, routeCurrent: () -> Boolean = { true },
        create: () -> AbemaAccountAccessOwner): AbemaAccountAccessOwner {
        val key = "$instanceId|$ownerProof"
        while (true) {
            if (!runCatching(routeCurrent).getOrDefault(false)) accountRefused()
            val existing = shared[key]
            if (existing != null) {
                if (!existing.retired.get() && runCatching(existing.routeCurrent).getOrDefault(false)) return existing.owner
                if (existing.retired.compareAndSet(false, true)) {
                    retired.add(existing.owner)
                    existing.owner.retire() // Revoke old cheap leases before allowing replacement.
                    existing.revoked = true
                    existing.owner.whenRetiredIdle {
                        retired.remove(existing.owner); shared.remove(key, existing)
                    }
                }
                // Pending or uncertain old cleanup cannot start another backend.
                if (!existing.revoked || !existing.owner.cleanupConfirmed) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                shared.remove(key, existing)
                continue
            }
            val created = Entry(create(), routeCurrent)
            if (shared.putIfAbsent(key, created) == null) return created.owner
            created.owner.close() // Unattached factory allocation owns no transport.
        }
    }
}

// Only the ordinary process constructs stores/route owners. Cleanup poison is
// retained per instance, including across candidate/pool proof changes.
internal object AndroidAbemaAccountAccessOwners {
    private val owners = AbemaAccountAccessOwnerRegistry()
    private val blocked = ConcurrentHashMap.newKeySet<String>()
    fun poison(request: AbemaAccountAccessIpc.Request) {
        logOwner("INSTANCE_POISONED", DiagnosticKey.CAUSE to "SESSION_END")
        blocked.add(request.instance)
        AbemaAccountWorkers.poisoned(request.instance).set(true)
    }
    // A playback lease belongs to a playing feed: it follows the feed's route
    // across unrelated route-list changes (R12) instead of failing closed.
    fun attach(service: Service, request: AbemaAccountAccessIpc.Request): AbemaAccountAccessOwner.Attachment {
        return attach(service, request.instance, request.proof, refresh = true, follow = request.playback)
    }
    // refresh: an expired saved grant waits for the main process's renewal
    // (#635 step 6). Callers on the account worker, which renewal itself uses,
    // keep the default.
    fun attach(context: Context, instanceId: String, ownerProof: String,
        refresh: Boolean = false, follow: Boolean = false): AbemaAccountAccessOwner.Attachment {
        if (instanceId in blocked || AbemaAccountWorkers.poisoned(instanceId).get())
            throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED)
        val binding = androidAbemaAccountConnectionBinding(context, instanceId, ownerProof)
        val captured = binding.owner()
        if (captured.proof() != ownerProof || !binding.sameOwner(captured)) accountRefused()
        if (instanceId in blocked || AbemaAccountWorkers.poisoned(instanceId).get())
            throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED)
        val owner = owners.owner(instanceId, ownerProof, routeCurrent = { binding.routeCurrent }) {
            AbemaAccountAccessOwner(instanceId, ownerProof, binding.store, System::currentTimeMillis,
                SystemClock::elapsedRealtime, { binding.sameOwner(captured) },
                { gate -> binding.transport(captured, gate) },
                { transport -> ((transport as? OwnedAbemaAccountTransport)?.cleanupConfirmed == true).also { confirmed ->
                    if (!confirmed) {
                        logOwner("INSTANCE_POISONED", DiagnosticKey.CAUSE to "TRANSPORT_CLEANUP")
                        blocked.add(instanceId); AbemaAccountWorkers.poisoned(instanceId).set(true)
                    }
                } }, { marker -> logDiagnostic(android.util.Log.DEBUG, DiagnosticTag.ABEMA_ACCOUNT, marker) },
                routeRefusal = { binding.routeRefusal }, routeKept = { binding.keepsRoute(captured) })
        }
        // A reused registry owner does not replace the fresh caller's scope
        // check. Durable acquire/lease checks still validate the shared grant
        // revision and exact stored record against the captured route owner.
        return attachAbemaAccountAccessOwner(owner,
            freshScopeCurrent = { binding.sameOwner(captured) && instanceId !in blocked && !AbemaAccountWorkers.poisoned(instanceId).get() },
            cleanupFailed = {
                logOwner("INSTANCE_POISONED", DiagnosticKey.CAUSE to "ATTACH_ROLLBACK")
                blocked.add(instanceId); AbemaAccountWorkers.poisoned(instanceId).set(true)
            },
            refresh = if (refresh) androidAbemaAccountAccessRefresh(context, AbemaReadinessTarget(instanceId, ownerProof)) else null,
            follow = follow)
    }
}

// Worker-only seam: cached owners must not substitute their original caller's
// scope for the current attach request. No protected work occurs under a lock.
internal fun attachAbemaAccountAccessOwner(owner: AbemaAccountAccessOwner, freshScopeCurrent: () -> Boolean,
    cleanupFailed: () -> Unit, refresh: AbemaAccountAccessRefresh? = null, follow: Boolean = false): AbemaAccountAccessOwner.Attachment {
    if (!runCatching(freshScopeCurrent).getOrDefault(false)) accountRefused()
    val attachment = owner.attach(refresh, follow)
    if (!runCatching(freshScopeCurrent).getOrDefault(false)) {
        attachment.close()
        if (!attachment.cleanupConfirmed) cleanupFailed()
        accountRefused()
    }
    return attachment
}

class AbemaAccountAccessService : Service() {
    companion object {
        // Independent waiters can attach to the core-owned shared flight. The
        // account mutation executor remains separately serialized.
        private val workers = ThreadPoolExecutor(4, 4, 0L, TimeUnit.MILLISECONDS,
            ArrayBlockingQueue<Runnable>(32), { task -> Thread(task, "abema-account-access").apply { isDaemon = true } })
        // #770: sessions, their messages and replies run on this one thread
        // instead of the main process's main looper, which settings screens
        // also use. Its single thread keeps the former main-owned ordering.
        private val looper: Looper by lazy { HandlerThread("abema-account-service").apply { start() }.looper }
    }
    private val lane = Handler(looper)
    private val sessions = mutableMapOf<String, Session>() // Lane-owned.
    private val messenger = Messenger(object : Handler(looper) {
        override fun handleMessage(message: Message) {
            if (message.sendingUid != Process.myUid()) return
            val reply = message.replyTo ?: return
            val fields = AbemaAccountAccessIpc.fields(message.data) ?: return
            message.data.clear()
            val nonce = fields["nonce"] as? String ?: return
            val sequence = fields["sequence"] as? Long ?: return
            if (message.what == AbemaAccountAccessIpc.OPEN) {
                val request = AbemaAccountAccessIpc.request(fields, SystemClock.elapsedRealtime()) ?: return
                if (sequence != 1L || sessions.containsKey(nonce)) return
                val session = Session(request, reply)
                sessions[nonce] = session
                session.open(); return
            }
            val session = sessions[nonce] ?: return
            if (message.what !in setOf(AbemaAccountAccessIpc.ACQUIRE, AbemaAccountAccessIpc.CHECK, AbemaAccountAccessIpc.CLOSE)) return
            if (!AbemaAccountAccessIpc.matches(fields, session.request, sequence) ||
                fields.keys != AbemaAccountAccessIpc.base(session.request, sequence).keys ||
                reply.binder != session.reply.binder || sequence <= session.sequence) return
            session.sequence = sequence
            when (message.what) {
                AbemaAccountAccessIpc.ACQUIRE -> session.acquire(sequence)
                AbemaAccountAccessIpc.CHECK -> {
                    // How long the check waited for this lane (#752, #770).
                    runCatching { AbemaAccountCheckStats.owner.time("receiveHop",
                        SystemClock.uptimeMillis() - message.`when`, SystemClock.elapsedRealtime()) }
                    session.check(sequence)
                }
                AbemaAccountAccessIpc.CLOSE -> session.end(sequence)
            }
        }
    })
    private inner class Session(val request: AbemaAccountAccessIpc.Request, val reply: Messenger) {
        var sequence = 1L
        private val began = SystemClock.elapsedRealtime()
        private val ended = AtomicBoolean()
        private val busy = AtomicBoolean()
        private val jobs = AtomicInteger()
        @Volatile private var attachment: AbemaAccountAccessOwner.Attachment? = null
        @Volatile private var lease: AbemaAccountAccessLease? = null
        private var acquireStarted = false
        private var announcedExpiry: Long? = null // Lane-owned.
        private val death = IBinder.DeathRecipient { lane.post { end(sequence) } }
        private fun current(): Boolean {
            val now = SystemClock.elapsedRealtime()
            return !ended.get() && AbemaAccountAccessIpc.sessionCurrent(request, began, now, lease != null) && lease?.current() != false
        }
        // Why this session stopped being current, as one closed line (#729).
        private fun lost(event: String, cause: String? = null) = runCatching {
            val reason = cause ?: when {
                ended.get() -> "ENDED"
                !AbemaAccountAccessIpc.sessionCurrent(request, began, SystemClock.elapsedRealtime(), lease != null) -> "SESSION_EXPIRED"
                lease?.current() == false -> "LEASE_LOST"
                else -> "NONE"
            }
            android.util.Log.d(DiagnosticTag.ABEMA_ACCOUNT.logTag, AbemaAccountAccessIpc.lossLine(DiagnosticKey.SERVICE, event, reason,
                request.playback, request.continuousPlayback, lease != null))
        }
        fun open() {
            try { reply.binder.linkToDeath(death, 0) }
            catch (_: Throwable) { end(sequence); return }
            send(AbemaAccountAccessIpc.READY, 1)
            pulse()
        }
        private fun pulse() {
            if (!current()) { lost("LEASE_REVOKED"); send(AbemaAccountAccessIpc.REVOKED, sequence); end(sequence); return }
            val announced = announcedExpiry
            val expiry = if (announced == null) null else runCatching { lease?.expiresAtMs() }.getOrNull()
            if (announced != null && expiry != null && expiry > announced) {
                announcedExpiry = expiry
                send(AbemaAccountAccessIpc.RENEWED, sequence, mapOf("expiry" to expiry))
            }
            lane.postAtTime({ pulse() }, this, SystemClock.uptimeMillis() + 100)
        }
        private fun worker(action: () -> Unit) {
            jobs.incrementAndGet()
            try { workers.execute {
                try { action() } catch (_: Throwable) { lane.post { end(sequence) } }
                finally { jobs.decrementAndGet() }
            } } catch (_: Throwable) { jobs.decrementAndGet(); busy.set(false); lane.post { end(sequence) } }
        }
        fun acquire(seq: Long) {
            if (acquireStarted || !current() || !busy.compareAndSet(false, true)) { end(seq); return }
            acquireStarted = true
            val began = SystemClock.elapsedRealtime()
            val deadline = AbemaAccountAccessIpc.operationDeadline(request, began, acquired = false, limitMs = ABEMA_ACCOUNT_LIMITS.checkMs)
                ?: run { busy.set(false); end(seq); return }
            worker {
                var result = AbemaAccountAccessIpc.Result(AbemaAccountAccessIpc.Status.FAILURE, failure = AbemaAccountFailure.CANCELLED)
                // Which step a failure came from (#633), as a closed marker.
                var stage = "SCOPE"
                try {
                    if (!current()) accountRefused()
                    stage = "ATTACH"
                    val attached = AndroidAbemaAccountAccessOwners.attach(this@AbemaAccountAccessService, request)
                    attachment = attached
                    stage = "ATTACHED_SCOPE"
                    if (!current()) { attached.close(); accountRefused() }
                    stage = "ACQUIRE"
                    when (val access = attached.acquire(began, deadline)) {
                        is AbemaAccountAccessResult.Account -> {
                            val grant = access.lease.grant ?: accountRefused()
                            val device = if (request.playback) abemaPlaybackDeviceId(grant, System.currentTimeMillis()) else null
                            if (!current() || !access.lease.checkWorker() || !current()) accountRefused()
                            lease = access.lease
                            result = AbemaAccountAccessIpc.Result(AbemaAccountAccessIpc.Status.ACCOUNT, grant, device)
                        }
                        is AbemaAccountAccessResult.Guest -> {
                            if (!current() || !access.lease.checkWorker() || !current()) accountRefused()
                            lease = access.lease; result = AbemaAccountAccessIpc.Result(AbemaAccountAccessIpc.Status.GUEST)
                        }
                        is AbemaAccountAccessResult.Failed -> result = AbemaAccountAccessIpc.Result(
                            AbemaAccountAccessIpc.Status.FAILURE, failure = access.category)
                    }
                } catch (error: AbemaAccountException) {
                    result = AbemaAccountAccessIpc.Result(AbemaAccountAccessIpc.Status.FAILURE, failure = error.category)
                } catch (_: Throwable) { result = AbemaAccountAccessIpc.Result(
                    AbemaAccountAccessIpc.Status.FAILURE, failure = AbemaAccountFailure.TEMPORARY) }
                val observed = result
                observed.failure?.let { logOwner("ACQUIRE_FAILED", DiagnosticKey.STAGE to stage, DiagnosticKey.CATEGORY to it) }
                lane.post {
                    busy.set(false)
                    if (ended.get()) return@post
                    val values = mutableMapOf<String, Any>("status" to observed.status.name)
                    observed.grant?.let { values["userId"] = it.userId; values["bearer"] = it.bearer; values["expiry"] = it.expiresAtMs }
                    observed.deviceId?.let { values["deviceId"] = it }
                    observed.failure?.let { values["failure"] = it.name }
                    if (observed.status != AbemaAccountAccessIpc.Status.FAILURE && !current()) { end(seq); return@post }
                    send(AbemaAccountAccessIpc.RESULT, seq, values)
                    announcedExpiry = observed.grant?.expiresAtMs
                }
            }
        }
        fun check(seq: Long) {
            if (!current() || lease == null || !busy.compareAndSet(false, true)) {
                lost("CHECK_REFUSED", if (current() && lease != null) "BUSY" else null); end(seq); return
            }
            val began = SystemClock.elapsedRealtime()
            val deadline = AbemaAccountAccessIpc.operationDeadline(request, began, acquired = true,
                limitMs = AbemaAccountAccessIpc.CHECK_MS) ?: run { lost("CHECK_REFUSED", "TIME_LIMIT"); busy.set(false); end(seq); return }
            fun inTime() = SystemClock.elapsedRealtime().let { it >= began && it < deadline }
            worker {
                val started = SystemClock.elapsedRealtime()
                // The first refused step, as a closed cause (#729).
                val refusal = when {
                    !inTime() -> "TIME_LIMIT"
                    !current() -> null
                    !runCatching { lease?.checkWorker() == true }.getOrDefault(false) -> "DURABLE_REFUSED"
                    !current() -> null
                    !inTime() -> "TIME_LIMIT"
                    else -> "ADMITTED"
                }
                runCatching { AbemaAccountCheckStats.owner.time("queued", started - began, started) }
                AbemaAccountCheckStats.record(AbemaAccountCheckStats.owner, "check", started,
                    SystemClock.elapsedRealtime(), refusal == "ADMITTED")
                logAbemaCheckStats(AbemaAccountCheckStats.owner)
                val checked = SystemClock.elapsedRealtime()
                lane.post {
                    runCatching { SystemClock.elapsedRealtime().let { AbemaAccountCheckStats.owner.time("replyHop", it - checked, it) } }
                    busy.set(false)
                    if (ended.get()) return@post
                    val admitted = refusal == "ADMITTED" && current() && inTime()
                    if (!admitted) lost("CHECK_REFUSED", refusal.takeIf { it != "ADMITTED" } ?:
                        if (current()) "TIME_LIMIT" else null)
                    send(AbemaAccountAccessIpc.CHECKED, seq, mapOf("current" to admitted))
                    if (!admitted) end(seq)
                }
            }
        }
        private fun send(what: Int, seq: Long, extra: Map<String, Any> = emptyMap()) {
            val data = AbemaAccountAccessIpc.bundle(AbemaAccountAccessIpc.base(request, seq) + extra)
            try { reply.send(Message.obtain().apply { this.what = what; this.data = data }) }
            catch (_: Throwable) { lane.post { end(sequence) } }
            finally { data.clear() }
        }
        fun end(seq: Long) {
            if (!ended.compareAndSet(false, true)) return
            lane.removeCallbacksAndMessages(this)
            attachment?.close(); lease = null
            try { AbemaSessionEndWorkers.executor.execute {
                val began = SystemClock.elapsedRealtime()
                // Creation can finish after cancellation; close that exact attachment too.
                val waited = awaitAbemaSessionEnd(AbemaAccountAccessIpc.END_MS, SystemClock::elapsedRealtime,
                    { Thread.sleep(10) }, { attachment?.close() }, { jobs.get() == 0 },
                    { attachment?.cleanupConfirmed != false })
                // Debug builds can force this outcome (#783); the cleanup above still ran.
                val result = if (DebugAbemaAccountCleanupFaults.take()) AbemaSessionEnd.DEBUG_FAULT else waited
                val receipt = result == AbemaSessionEnd.CONFIRMED
                runCatching { android.util.Log.d(DiagnosticTag.ABEMA_ACCOUNT.logTag,
                    abemaSessionEndLine(result, SystemClock.elapsedRealtime() - began)) }
                if (!receipt) AndroidAbemaAccountAccessOwners.poison(request)
                lane.post {
                    send(AbemaAccountAccessIpc.CLOSED, seq, mapOf("confirmed" to receipt))
                    if (receipt) {
                        runCatching { reply.binder.unlinkToDeath(death, 0) }
                        if (sessions[request.nonce] === this) sessions.remove(request.nonce)
                        attachment = null; lease = null
                    } // Uncertainty retains the exact session/owner until process restart.
                }
            } } catch (_: Throwable) {
                runCatching { android.util.Log.d(DiagnosticTag.ABEMA_ACCOUNT.logTag, abemaSessionEndLine(AbemaSessionEnd.REJECTED, -1)) }
                AndroidAbemaAccountAccessOwners.poison(request)
                send(AbemaAccountAccessIpc.CLOSED, seq, mapOf("confirmed" to false))
            }
        }
    }
    override fun onBind(intent: Intent): IBinder? = if (Build.VERSION.SDK_INT >= 28 &&
        Application.getProcessName() == packageName) messenger.binder else null
    // Sessions are lane-owned, so they end there.
    override fun onDestroy() { lane.post { sessions.values.toList().forEach { it.end(it.sequence) } }; super.onDestroy() }
}

// One owner marker under TachiaiAbemaAccount: a closed event and closed fields.
private fun logOwner(event: String, vararg entries: Pair<DiagnosticKey, Any?>) =
    logDiagnostic(android.util.Log.DEBUG, DiagnosticTag.ABEMA_ACCOUNT,
        diagnosticFields(DiagnosticKey.OWNER to event) + diagnosticFields(*entries))
