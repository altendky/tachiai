package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.platform.diagnostics.logDiagnosticEvent
import net.fstab.tachiai.core.DiagnosticTag
import android.app.Service
import android.content.Intent
import android.os.*
import android.os.Process
import net.fstab.tachiai.core.AbemaMetadataRead

// Same-UID, nonexported, no work on bind. The existing process coordinator
// exclusively owns routes, runtime admission and uncertain-cleanup retention.
class AbemaSeriesMetadataService : Service() {
    private var runtime: AbemaMetadataRuntimeCoordinator? = null
    private class Active(val nonce: String, val reply: Messenger, val cancelCode: Int,
        val lease: AbemaEpisodeRequestLease, val death: IBinder.DeathRecipient)
    private var active: Active? = null
    private val handler = object : Handler(Looper.getMainLooper()) {
        override fun handleMessage(message: Message) {
            if (message.sendingUid != Process.myUid()) return
            val schedule = message.what in setOf(AbemaScheduleMetadataIpc.START, AbemaScheduleMetadataIpc.CANCEL, AbemaScheduleMetadataIpc.PULSE)
            val search = message.what in setOf(AbemaSearchMetadataIpc.START, AbemaSearchMetadataIpc.CANCEL, AbemaSearchMetadataIpc.PULSE)
            val replay = message.what in setOf(AbemaReplayLengthIpc.START, AbemaReplayLengthIpc.CANCEL, AbemaReplayLengthIpc.PULSE)
            val fields = runCatching { when {
                replay -> AbemaReplayLengthIpc.fields(message.data)
                search -> AbemaSearchMetadataIpc.fields(message.data)
                schedule -> AbemaScheduleMetadataIpc.fields(message.data)
                else -> AbemaSeriesMetadataIpc.fields(message.data)
            } }.getOrNull() ?: return
            when (message.what) {
                AbemaSeriesMetadataIpc.START -> {
                    val request = AbemaSeriesMetadataIpc.decodeStart(fields, SystemClock.elapsedRealtime()) ?: return
                    start(request, message.replyTo ?: return)
                }
                AbemaScheduleMetadataIpc.START -> {
                    val request = AbemaScheduleMetadataIpc.decodeStart(fields, SystemClock.elapsedRealtime()) ?: return
                    start(request, message.replyTo ?: return)
                }
                AbemaSearchMetadataIpc.START -> {
                    val request = AbemaSearchMetadataIpc.decodeStart(fields, SystemClock.elapsedRealtime()) ?: return
                    start(request, message.replyTo ?: return)
                }
                AbemaReplayLengthIpc.START -> {
                    val request = AbemaReplayLengthIpc.decodeStart(fields, SystemClock.elapsedRealtime()) ?: return
                    start(request, message.replyTo ?: return)
                }
                AbemaSeriesMetadataIpc.CANCEL, AbemaSeriesMetadataIpc.PULSE,
                AbemaScheduleMetadataIpc.CANCEL, AbemaScheduleMetadataIpc.PULSE,
                AbemaSearchMetadataIpc.CANCEL, AbemaSearchMetadataIpc.PULSE,
                AbemaReplayLengthIpc.CANCEL, AbemaReplayLengthIpc.PULSE -> {
                    val nonce = AbemaEpisodeMetadataIpc.decodeNonce(fields) ?: return
                    val cancelCode = when { replay -> AbemaReplayLengthIpc.CANCEL; search -> AbemaSearchMetadataIpc.CANCEL
                        schedule -> AbemaScheduleMetadataIpc.CANCEL; else -> AbemaSeriesMetadataIpc.CANCEL }
                    val owner = active?.takeIf { it.nonce == nonce && it.cancelCode == cancelCode && it.reply.binder == message.replyTo?.binder } ?: return
                    if (message.what == cancelCode || !owner.lease.pulse(nonce)) {
                        owner.lease.cancel(nonce); runtime?.cancel(nonce)
                    }
                }
            }
        }
    }
    private val messenger = Messenger(handler)
    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= 28) runtime = AbemaMetadataRuntimeProcess.get(this)
    }
    override fun onBind(intent: Intent): IBinder? = if (runtime != null) messenger.binder else null
    private fun start(request: AbemaSeriesMetadataIpc.Start, reply: Messenger) {
        start(request.nonce, request.deadline, reply, AbemaSeriesMetadataIpc.CANCEL, { lease ->
            AbemaMetadataRuntimeRequest(request.instanceId, AbemaMetadataRuntimeOperation.FETCH_SERIES,
                nonce = request.nonce, expectedOwnerProof = request.ownerProof, deadlineElapsedMs = request.deadline,
                seriesRequest = request.page, canRemainActive = lease::current)
        }) { result ->
            // Closed coordinator category only, as for search below.
            if (result.category != "EXACT_SERIES_PAGE") logDiagnosticEvent(android.util.Log.INFO, DiagnosticTag.ABEMA_SERIES_RUNTIME, result.category)
            val outcome = when (result.category) {
                "EXACT_SERIES_PAGE" -> if (result.seriesPage != null) "OK" else "TEMPORARY"
                else -> abemaMetadataReadOutcome(AbemaMetadataRead.SERIES, result.category)
            }
            send(reply, AbemaSeriesMetadataIpc.Result(request.nonce, outcome, result.seriesPage.takeIf { outcome == "OK" }), request.page.seriesId)
        }
    }
    private fun start(request: AbemaScheduleMetadataIpc.Start, reply: Messenger) {
        start(request.nonce, request.deadline, reply, AbemaScheduleMetadataIpc.CANCEL, { lease ->
            AbemaMetadataRuntimeRequest(request.instanceId, AbemaMetadataRuntimeOperation.FETCH_SCHEDULE,
                nonce = request.nonce, expectedOwnerProof = request.ownerProof, deadlineElapsedMs = request.deadline,
                scheduleRequest = request.request, canRemainActive = lease::current)
        }) { result ->
            if (result.category != "SCHEDULE_SNAPSHOT") logDiagnosticEvent(android.util.Log.INFO, DiagnosticTag.ABEMA_SCHEDULE_RUNTIME, result.category)
            val outcome = when (result.category) {
                "SCHEDULE_SNAPSHOT" -> if (result.scheduleSnapshot != null) "OK" else "TEMPORARY"
                else -> abemaMetadataReadOutcome(AbemaMetadataRead.SCHEDULE, result.category)
            }
            try { reply.send(Message.obtain().apply {
                what = AbemaScheduleMetadataIpc.RESULT
                data = AbemaScheduleMetadataIpc.result(AbemaScheduleMetadataIpc.Result(request.nonce, outcome,
                    result.scheduleSnapshot.takeIf { outcome == "OK" }))
            }) } catch (_: Exception) { /* Closed failure only. */ }
        }
    }
    private fun start(request: AbemaSearchMetadataIpc.Start, reply: Messenger) {
        start(request.nonce, request.deadline, reply, AbemaSearchMetadataIpc.CANCEL, { lease ->
            AbemaMetadataRuntimeRequest(request.instanceId, AbemaMetadataRuntimeOperation.FETCH_SEARCH,
                nonce = request.nonce, expectedOwnerProof = request.ownerProof, deadlineElapsedMs = request.deadline,
                searchRequest = request.search, canRemainActive = lease::current)
        }) { result ->
            // Coordinator categories are closed constants after cleanup;
            // query, titles, identities and provider bodies are never logged.
            if (result.category != "SEARCH_PAGE") logDiagnosticEvent(android.util.Log.INFO, DiagnosticTag.ABEMA_SEARCH_RUNTIME, result.category)
            val outcome = when (result.category) {
                "SEARCH_PAGE" -> if (result.searchReply != null) "OK" else "TEMPORARY"
                else -> abemaMetadataReadOutcome(AbemaMetadataRead.SEARCH, result.category)
            }
            try { reply.send(Message.obtain().apply {
                what = AbemaSearchMetadataIpc.RESULT
                data = AbemaSearchMetadataIpc.result(AbemaSearchMetadataIpc.Result(request.nonce, outcome,
                    result.searchReply.takeIf { outcome == "OK" }))
            }) } catch (_: Exception) { /* Closed failure only. */ }
        }
    }
    private fun start(request: AbemaReplayLengthIpc.Start, reply: Messenger) {
        start(request.nonce, request.deadline, reply, AbemaReplayLengthIpc.CANCEL, { lease ->
            AbemaMetadataRuntimeRequest(request.instanceId, AbemaMetadataRuntimeOperation.FETCH_REPLAY_LENGTHS,
                nonce = request.nonce, expectedOwnerProof = request.ownerProof, deadlineElapsedMs = request.deadline,
                replayRequest = request.request, canRemainActive = lease::current)
        }) { result ->
            // Closed coordinator category only; no slot, URL or manifest detail.
            if (result.category != "REPLAY_LENGTHS") logDiagnosticEvent(android.util.Log.INFO, DiagnosticTag.ABEMA_REPLAY_RUNTIME, result.category)
            val outcome = when (result.category) {
                "REPLAY_LENGTHS" -> if (result.replayLengths != null) "OK" else "TEMPORARY"
                else -> abemaMetadataReadOutcome(AbemaMetadataRead.REPLAY_LENGTHS, result.category)
            }
            try { reply.send(Message.obtain().apply {
                what = AbemaReplayLengthIpc.RESULT
                data = AbemaReplayLengthIpc.result(AbemaReplayLengthIpc.Result(request.nonce, outcome,
                    result.replayLengths.takeIf { outcome == "OK" }))
            }) } catch (_: Exception) { /* Closed failure only. */ }
        }
    }
    private fun start(nonce: String, deadline: Long, reply: Messenger, cancelCode: Int,
        request: (AbemaEpisodeRequestLease) -> AbemaMetadataRuntimeRequest, completed: (AbemaMetadataRuntimeResult) -> Unit) {
        val coordinator = runtime ?: return
        if (active != null || coordinator.unavailable) { completed(AbemaMetadataRuntimeResult("TEMPORARY")); return }
        val lease = AbemaEpisodeRequestLease(nonce, deadline, SystemClock::elapsedRealtime)
        var owner: Active? = null
        val death = IBinder.DeathRecipient { lease.cancel(nonce); handler.post {
            if (owner != null && active === owner) coordinator.cancel(nonce)
        } }
        try { reply.binder.linkToDeath(death, 0) } catch (_: Exception) { return }
        owner = Active(nonce, reply, cancelCode, lease, death); active = owner
        val accepted = coordinator.start(request(lease)) finished@{ result ->
            if (active !== owner) return@finished
            active = null; runCatching { reply.binder.unlinkToDeath(death, 0) }; completed(result)
        }
        if (!accepted) {
            active = null; lease.cancel(nonce); runCatching { reply.binder.unlinkToDeath(death, 0) }
            completed(AbemaMetadataRuntimeResult("TEMPORARY"))
        }
    }
    private fun send(reply: Messenger, result: AbemaSeriesMetadataIpc.Result, parent: String) {
        try { reply.send(Message.obtain().apply { what = AbemaSeriesMetadataIpc.RESULT; data = AbemaSeriesMetadataIpc.result(result, parent) }) }
        catch (_: Exception) { /* No response/identity/error text logging. */ }
    }
    private fun cancel() { active?.let { it.lease.cancel(it.nonce); runtime?.cancel(it.nonce) } }
    override fun onUnbind(intent: Intent): Boolean { cancel(); return false }
    override fun onDestroy() { cancel(); super.onDestroy() }
}
