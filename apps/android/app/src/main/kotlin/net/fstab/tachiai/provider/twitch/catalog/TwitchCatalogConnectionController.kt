package net.fstab.tachiai.provider.twitch.catalog

import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.diagnostics.diagnosticMessage
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.DiagnosticKey
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import net.fstab.tachiai.core.TwitchAccountNotice
import net.fstab.tachiai.core.TwitchAccountOperation
import net.fstab.tachiai.core.TwitchAccountState
import net.fstab.tachiai.core.TwitchAccountStatus
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchSignInFailure
import net.fstab.tachiai.core.TwitchSignInProgress
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.twitchAccountChecksAfterCancel
import net.fstab.tachiai.core.twitchAccountNoticeText
import net.fstab.tachiai.core.twitchAccountShowsFailure
import net.fstab.tachiai.core.twitchAccountStatus
import net.fstab.tachiai.core.twitchAccountStatusText
import net.fstab.tachiai.core.twitchAdmissionDeadlineMs
import net.fstab.tachiai.core.twitchAuthFailureText
import net.fstab.tachiai.core.twitchForgetNotice
import net.fstab.tachiai.core.twitchForgetNoticeText
import net.fstab.tachiai.core.twitchSignInFailureText
import net.fstab.tachiai.core.twitchSignInShowsActivation
import net.fstab.tachiai.provider.twitch.*
import net.fstab.tachiai.platform.diagnostics.*

internal class TwitchCatalogConnectionOwner(val instanceId: String, val name: String,
    val routeTitle: String, private val ownershipKey: String, val routeUsable: Boolean = true) {
    fun sameOwnership(other: TwitchCatalogConnectionOwner) = instanceId == other.instanceId &&
        routeUsable == other.routeUsable && ownershipKey == other.ownershipKey
    override fun toString() = "TwitchCatalogConnectionOwner(redacted)"
}

// Construction and all binding methods are worker-only. The Android binding owns
// the captured saved route; transport checks that owner again on every request.
internal interface TwitchCatalogConnectionBinding : AutoCloseable {
    fun owner(): TwitchCatalogConnectionOwner
    fun session(): TwitchCatalogSession
    fun startupSession(): TwitchCatalogSession = session()
    fun transport(canRequest: () -> Boolean): TwitchCatalogTransport
    // UI admission only. Implementations must not read stores or open routes.
    fun canPublishLocally(): Boolean = true
    val cleanupConfirmed: Boolean get() = true
}

internal enum class TwitchCatalogConnectionOperation { READ, CONNECT, VALIDATE, FORGET }
internal data class TwitchCatalogConnectionState(
    val name: String? = null, val routeTitle: String? = null,
    val ready: Boolean = false, val hasSavedGrant: Boolean = false, val canForget: Boolean = false,
    val status: String = twitchAccountStatusText(TwitchAccountStatus.READING).render(), val operation: TwitchCatalogConnectionOperation? = null,
    // The sign-in's progress (the shared core's, #1244), kept until the next Connect.
    val progress: TwitchSignInProgress? = null, val activation: DeviceActivation? = null, val message: String? = null,
) { val busy get() = operation != null }

// Accepted Forget survives a closing controller and gates a recreated activity
// and return to the picker. The durable store handles cross-process generations.
internal object TwitchCatalogConnectionWrites {
    private val lock = Any()
    private val pending = mutableMapOf<String, MutableSet<Job>>()
    private val failed = mutableSetOf<String>()
    fun track(id: String, job: Job) {
        synchronized(lock) { pending.getOrPut(id) { mutableSetOf() }.add(job) }
        job.invokeOnCompletion { synchronized(lock) {
            pending[id]?.let { it.remove(job); if (it.isEmpty()) pending.remove(id) }
        } }
    }
    fun markFailure(id: String, failure: Boolean) = synchronized(lock) {
        if (failure) failed.add(id) else failed.remove(id)
        Unit
    }
    fun isFailed(id: String) = synchronized(lock) { id in failed }
    fun isPending(id: String) = synchronized(lock) { pending[id]?.isNotEmpty() == true }
    suspend fun await(id: String) {
        while (true) {
            val jobs = synchronized(lock) { pending[id]?.toList().orEmpty() }
            if (jobs.isEmpty()) return
            jobs.forEach { it.join() }
        }
    }
}

internal class TwitchCatalogConnectionController(
    private val binding: TwitchCatalogConnectionBinding,
    private val owner: TwitchCatalogConnectionOwner,
    private val session: TwitchCatalogSession,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val waitMs: suspend (Long) -> Unit = { delay(it) },
    initiallyForeground: Boolean = false,
    private val diagnostics: FailureReporter = FailureReporter.NONE,
    private val debugLog: (String) -> Unit = { Log.d(DiagnosticTag.TWITCH_ACCOUNT.logTag, it) },
    // How long a closed page's sign-in may take to end: a refresh it waits
    // for, then its own token's revocation.
    private val signInEndMs: Long = 60_000,
) : AutoCloseable {
    private val lock = Any()
    private val mutable = MutableStateFlow(TwitchCatalogConnectionState(owner.name, owner.routeTitle))
    val state: StateFlow<TwitchCatalogConnectionState> = mutable
    private val foreground = DeviceAuthorizationForeground(false)
    private val revision = AtomicLong()
    private val active = AtomicReference<TwitchCatalogTransport?>()
    private var operation: Job? = null
    private var resumeJob: Job? = null
    // One child for each sign-in until it, and its token's revocation, ended.
    private val signIns = SupervisorJob()
    private val adoptingMaintenance = AtomicBoolean()
    private val maintenanceObservation: AutoCloseable
    private data class MaintenanceSignal(val revision: Long, val began: Long)
    private val pendingMaintenance = AtomicReference<MaintenanceSignal?>()
    @Volatile private var closed = false
    @Volatile private var desiredForeground = initiallyForeground
    @Volatile private var ownerBlocked = false

    init {
        session.setForeground(false)
        maintenanceObservation = session.observeMaintenance(::maintenanceAvailable)
        if (initiallyForeground) setForeground(true)
    }
    private fun publish(change: (TwitchCatalogConnectionState) -> TwitchCatalogConnectionState) = synchronized(lock) {
        if (!closed) mutable.value = change(mutable.value)
    }
    private fun matchesOwner(): Boolean = try { owner.sameOwnership(binding.owner()) }
        catch (error: Exception) { diagnostics.report(FailureStage.CATALOG_AUTH_OWNER, error); throw error }
    private fun current(token: Long) = !closed && revision.get() == token
    // The signal has no provider values and performs no protected reads. Adopt
    // published proof on this controller's worker, never start another request.
    private fun maintenanceAvailable() {
        if (closed || !desiredForeground || !foreground.isForeground) return
        pendingMaintenance.set(MaintenanceSignal(revision.get(), clockMs()))
        dispatchMaintenance()
    }
    private fun dispatchMaintenance() {
        if (closed || !desiredForeground || !foreground.isForeground || state.value.busy ||
            pendingMaintenance.get() == null || !adoptingMaintenance.compareAndSet(false, true)) return
        val signal = pendingMaintenance.getAndSet(null)
        if (signal == null) { adoptingMaintenance.set(false); return }
        val token = signal.revision
        // The shared core's admission window from the signal (#1491).
        val admission = twitchAdmissionDeadlineMs(signal.began)
        fun inBudget(): Boolean = admission != null && clockMs().let { it >= signal.began && it < admission }
        fun unavailable() {
            if (current(token) && foreground.isForeground && !state.value.busy) summary(
                TwitchCatalogSessionSummary(TwitchCatalogSessionState.TEMPORARY_FAILURE, TwitchCatalogAuthFailure.NETWORK), token)
        }
        scope.launch(io) {
            try {
                if (!current(token) || !foreground.isForeground || state.value.busy) return@launch
                if (!inBudget() || !binding.canPublishLocally()) { unavailable(); return@launch }
                TwitchCatalogConnectionWrites.await(owner.instanceId)
                if (!current(token) || !foreground.isForeground || state.value.busy) return@launch
                if (!inBudget() || !binding.canPublishLocally()) { unavailable(); return@launch }
                check(matchesOwner())
                if (!inBudget() || !binding.canPublishLocally()) { unavailable(); return@launch }
                val adopted = session.adoptAvailableMaintenance(signal.began)
                if (adopted == null) {
                    if (!binding.canPublishLocally() || !session.hasLocallyCurrentLease()) unavailable()
                    return@launch
                }
                if (!inBudget() || !binding.canPublishLocally()) { unavailable(); return@launch }
                if (current(token) && foreground.isForeground && matchesOwner()) {
                    if (inBudget() && binding.canPublishLocally()) summary(adopted.summary, token) else unavailable()
                }
            } catch (_: CancellationException) { }
            catch (error: Exception) {
                diagnostics.report(FailureStage.CATALOG_AUTH_REQUEST, error)
                if (current(token) && foreground.isForeground) {
                    unavailable()
                    publish { it.copy(ready = false,
                        message = twitchAccountNoticeText(TwitchAccountNotice.CHECK_FAILED).render()) }
                }
            } finally {
                adoptingMaintenance.set(false)
                // A newer publication during this adoption retains its captured
                // budget and receives its own guarded worker admission.
                dispatchMaintenance()
            }
        }
    }
    // Connect and Validate that ended without a result leave the saved account
    // as it was: the page shows it again beside how the action ended (#1618).
    private fun showSaved(token: Long) {
        val saved = session.readSummary()
        summary(saved, token, keepsMessage = true)
    }
    private fun summary(value: TwitchCatalogSessionSummary, token: Long? = null, keepsMessage: Boolean = false) {
        if (token != null && !current(token)) return
        debugLog(diagnosticMessage(DiagnosticTag.TWITCH_ACCOUNT, DiagnosticKey.STATE to value.state,
            DiagnosticKey.FAILURE to (value.failure?.name ?: "NONE")))
        if (value.state == TwitchCatalogSessionState.STORAGE_FAILURE) diagnostics.report(FailureStage.CATALOG_AUTH_STORAGE)
        val saved = value.state != TwitchCatalogSessionState.MISSING
        val state = TwitchAccountState.valueOf(value.state.name)
        publish { it.copy(ready = owner.routeUsable && foreground.isForeground && binding.canPublishLocally() &&
                value.state != TwitchCatalogSessionState.STORAGE_FAILURE &&
                !TwitchCatalogConnectionWrites.isFailed(owner.instanceId),
            hasSavedGrant = saved, canForget = saved || TwitchCatalogConnectionWrites.isFailed(owner.instanceId),
            // The shared core's status line and failure rule (#1244).
            status = twitchAccountStatusText(twitchAccountStatus(owner.routeUsable, state)).render(),
            message = if (twitchAccountShowsFailure(state)) value.failure?.let(::catalogFailureMessage)
                else it.message.takeIf { keepsMessage }) }
    }
    fun setForeground(value: Boolean) {
        if (closed) return
        desiredForeground = value
        pendingMaintenance.set(null)
        foreground.setForeground(false)
        session.setForeground(false)
        active.get()?.cancelActiveRequest()
        resumeJob?.cancel()
        publish { it.copy(ready = false, activation = if (it.operation == TwitchCatalogConnectionOperation.CONNECT) it.activation else null) }
        if (!value || ownerBlocked) {
            if (state.value.operation != TwitchCatalogConnectionOperation.CONNECT) {
                cancelOperation()
                publish { it.copy(operation = null, activation = null) }
            }
            return
        }
        resumeJob = scope.launch {
            try {
                withContext(io) {
                    TwitchCatalogConnectionWrites.await(owner.instanceId)
                    check(matchesOwner())
                }
                if (closed || !desiredForeground) return@launch
                // The session first: a waiting sign-in goes on at once.
                session.setForeground(true); foreground.setForeground(true)
                if (TwitchCatalogConnectionWrites.isFailed(owner.instanceId)) {
                    publish { it.copy(canForget = true, ready = false,
                        status = twitchAccountStatusText(TwitchAccountStatus.NOT_CLEARED).render()) }
                } else if (!owner.routeUsable) {
                    val saved = withContext(io) { session.readSummary() }
                    summary(saved)
                } else if (state.value.operation != TwitchCatalogConnectionOperation.CONNECT) revalidate()
            } catch (_: CancellationException) { }
            catch (error: Exception) {
                diagnostics.report(FailureStage.CATALOG_AUTH_OWNER, error)
                cancelOperation()
                publish { it.copy(ready = false, canForget = true, operation = null, activation = null,
                    message = twitchAccountNoticeText(TwitchAccountNotice.OWNER_CHANGED).render()) }
            }
        }
    }
    fun connect() = start(TwitchCatalogConnectionOperation.CONNECT) { token ->
        // Twitch is asked to revoke an issued token this Connect did not keep,
        // however it ended (#1245); Cancel does not stop that request, and
        // the closing page waits for it.
        val ending = Job(signIns)
        var issued: String? = null
        try { connect(token) { issued = it } }
        finally {
            issued?.let { value -> CoroutineScope(SupervisorJob() + io).launch { runCatching { session.revokeUnsaved(value) } } }
                .also { if (it == null) ending.complete() else it.invokeOnCompletion { ending.complete() } }
        }
    }
    private suspend fun connect(token: Long, issued: (String) -> Unit) {
        val attempt = session.beginConnection()
        val request = binding.transport { current(token) && foreground.isForeground }
        active.set(request)
        val result = try { requestTwitchCatalogAuthorization(request, foreground, clockMs, waitMs,
            onProgress = { progress -> if (current(token)) publish { it.copy(progress = progress,
                activation = if (twitchSignInShowsActivation(progress)) it.activation else null) } },
            onActivation = { activation -> if (current(token)) publish { it.copy(activation = activation) } },
            onResponseShape = { shape ->
                debugLog(diagnosticMessage(DiagnosticTag.TWITCH_ACCOUNT, DiagnosticKey.ENDPOINT to shape.endpoint,
                    DiagnosticKey.LIFETIME to shape.lifetime, DiagnosticKey.SCOPES to shape.scopes, DiagnosticKey.REFRESH to shape.refresh))
            }, onTokenIssued = issued) }
        finally { active.compareAndSet(request, null) }
        if (result is TwitchCatalogAuthorizationResult.Approved) {
            check(current(token) && foreground.isForeground && matchesOwner())
            val accepted = session.accept(result, attempt) { current(token) }
            try { check(matchesOwner()) }
            catch (error: Exception) {
                diagnostics.report(FailureStage.CATALOG_AUTH_OWNER, error)
                ownerBlocked = true
                foreground.setForeground(false); session.setForeground(false)
                publish { it.copy(ready = false, canForget = true,
                    status = twitchAccountStatusText(TwitchAccountStatus.BLOCKED).render()) }
                throw error
            }
            summary(accepted.summary, token)
            accepted.signInFailure?.let { signInFailed(TwitchSignInFailure.Auth(it), token) }
        } else if (result is TwitchCatalogAuthorizationResult.Failed) signInFailed(result.failure, token)
    }
    private fun signInFailed(failure: TwitchSignInFailure?, token: Long) {
        diagnostics.report(FailureStage.CATALOG_AUTH_REQUEST)
        if (!current(token)) return
        debugLog(diagnosticMessage(DiagnosticTag.TWITCH_ACCOUNT, DiagnosticKey.PHASE to signInEnd(failure),
            DiagnosticKey.FAILURE to ((failure as? TwitchSignInFailure.Auth)?.failure?.name ?: "NONE")))
        publish { it.copy(progress = failure?.let { TwitchSignInProgress.Failed(it) } ?: TwitchSignInProgress.Cancelled,
            message = (failure?.let(::twitchSignInFailureText)
                ?: twitchAccountNoticeText(TwitchAccountNotice.CONNECTION_CANCELLED)).render()) }
        showSaved(token)
    }
    fun revalidate() = start(TwitchCatalogConnectionOperation.VALIDATE) { token ->
        val result = session.validate(force = true, wanted = { current(token) })
        if (result.summary.state !in setOf(TwitchCatalogSessionState.CONNECTED, TwitchCatalogSessionState.MISSING,
                TwitchCatalogSessionState.PAUSED)) diagnostics.report(FailureStage.CATALOG_AUTH_REQUEST)
        summary(result.summary, token)
    }
    private fun start(kind: TwitchCatalogConnectionOperation, work: suspend (Long) -> Unit) {
        if (closed || !owner.routeUsable || !foreground.isForeground || state.value.busy || TwitchCatalogConnectionWrites.isFailed(owner.instanceId)) return
        val token = revision.incrementAndGet()
        publish { it.copy(operation = kind, progress = if (kind == TwitchCatalogConnectionOperation.CONNECT) null else it.progress,
            activation = null, message = null) }
        operation = scope.launch(io) {
            try {
                TwitchCatalogConnectionWrites.await(owner.instanceId)
                check(matchesOwner())
                summary(session.readSummary(), token)
                check(current(token) && foreground.isForeground)
                work(token)
            } catch (_: CancellationException) { }
            catch (error: Exception) {
                diagnostics.report(FailureStage.CATALOG_AUTH_REQUEST, error)
                if (current(token)) {
                    publish { it.copy(message = twitchAccountNoticeText(TwitchAccountNotice.ACTION_FAILED).render()) }
                    if (foreground.isForeground && !ownerBlocked) showSaved(token)
                }
            }
            finally {
                if (current(token)) publish { it.copy(operation = null, activation = null) }
                dispatchMaintenance()
            }
        }
    }
    fun forget() {
        if (closed || TwitchCatalogConnectionWrites.isPending(owner.instanceId)) return
        cancelOperation(); session.invalidate()
        publish { it.copy(operation = TwitchCatalogConnectionOperation.FORGET, ready = false, activation = null, message = null) }
        val write = CoroutineScope(SupervisorJob() + io).launch(start = CoroutineStart.LAZY) {
            var failed = true
            var confirmed = true
            try {
                val result = session.forget()
                failed = result.summary.state != TwitchCatalogSessionState.MISSING
                confirmed = result.revocationConfirmed
                if (failed) diagnostics.report(FailureStage.CATALOG_AUTH_STORAGE)
                TwitchCatalogConnectionWrites.markFailure(owner.instanceId, failed)
                summary(result.summary)
            } catch (error: Exception) {
                diagnostics.report(FailureStage.CATALOG_AUTH_STORAGE, error)
                TwitchCatalogConnectionWrites.markFailure(owner.instanceId, true)
            }
            finally { publish { it.copy(operation = null, ready = owner.routeUsable && !failed && foreground.isForeground,
                canForget = failed, message = twitchForgetNoticeText(twitchForgetNotice(!failed, confirmed)).render()) } }
        }
        TwitchCatalogConnectionWrites.track(owner.instanceId, write); write.start()
    }
    private fun cancelOperation() {
        revision.incrementAndGet(); operation?.cancel(); operation = null
        active.getAndSet(null)?.let { transport ->
            runCatching { transport.close() }.onFailure { diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP, it) }
        }
    }
    // Whether the page checks the account again afterwards.
    fun cancel(): Boolean {
        val cancelled = state.value.operation
        cancelOperation()
        // The check's request stops with it (#1618). A refresh already sent
        // goes on, and its new pair is saved.
        if (cancelled == TwitchCatalogConnectionOperation.VALIDATE) runCatching { session.cancelCheck() }
            .onFailure { diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP, it) }
        publish { it.copy(operation = null, progress = TwitchSignInProgress.Cancelled, activation = null) }
        val token = revision.get()
        scope.launch(io) {
            try {
                TwitchCatalogConnectionWrites.await(owner.instanceId)
                if (current(token) && foreground.isForeground && !ownerBlocked) showSaved(token)
            } catch (_: CancellationException) { }
            catch (error: Exception) { diagnostics.report(FailureStage.CATALOG_AUTH_REQUEST, error) }
        }
        return cancelled != null && twitchAccountChecksAfterCancel(TwitchAccountOperation.valueOf(cancelled.name))
    }
    fun browserUnavailable() {
        publish { if (it.operation == TwitchCatalogConnectionOperation.CONNECT && it.activation != null)
            it.copy(progress = TwitchSignInProgress.BrowserUnavailable) else it }
    }
    override fun close() {
        if (closed) return
        closed = true; desiredForeground = false; foreground.setForeground(false); session.setForeground(false)
        pendingMaintenance.set(null)
        maintenanceObservation.close()
        resumeJob?.cancel(); cancelOperation()
        CoroutineScope(SupervisorJob() + io).launch {
            TwitchCatalogConnectionWrites.await(owner.instanceId)
            // The route and session a sign-in still needs to revoke its token.
            withTimeoutOrNull(signInEndMs) { signIns.children.forEach { it.join() } }
            runCatching { session.close() }.onFailure { diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP, it) }
            runCatching { binding.close() }.onFailure { diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP, it) }
        }
    }
}

// The shared core's text for a validation failure (#1240).
private fun catalogFailureMessage(failure: TwitchCatalogAuthFailure): String =
    twitchAuthFailureText(TwitchAuthFailure.valueOf(failure.name)).render()

// How a sign-in ended, for diagnostics: its failure's kind, without values.
private fun signInEnd(failure: TwitchSignInFailure?): String = when (failure) {
    null -> "CANCELLED"
    TwitchSignInFailure.Denied -> "DENIED"
    TwitchSignInFailure.ActivationExpired -> "EXPIRED"
    TwitchSignInFailure.InvalidCode -> "INVALID_CODE"
    is TwitchSignInFailure.Auth -> "AUTH"
}
