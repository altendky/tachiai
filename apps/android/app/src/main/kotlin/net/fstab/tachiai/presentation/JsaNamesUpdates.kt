package net.fstab.tachiai.presentation

import android.content.Context
import android.os.SystemClock
import android.util.AtomicFile
import android.util.Log
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.CookieHandler
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.GlossaryList
import net.fstab.tachiai.core.JsaNamesCheck
import net.fstab.tachiai.core.JsaNamesStore
import net.fstab.tachiai.core.JsaNamesUpdate
import net.fstab.tachiai.core.JsaProfile
import net.fstab.tachiai.core.jsaBanzukeParse
import net.fstab.tachiai.core.jsaBanzukeRequests
import net.fstab.tachiai.core.jsaNamesCheckDelayMs
import net.fstab.tachiai.core.jsaNamesCheckRecord
import net.fstab.tachiai.core.jsaNamesProfilesWanted
import net.fstab.tachiai.core.jsaNamesStoreDecode
import net.fstab.tachiai.core.jsaNamesStoreEncode
import net.fstab.tachiai.core.jsaNamesUpdate
import net.fstab.tachiai.core.jsaNamesUpdateLimits
import net.fstab.tachiai.core.jsaProfileNameParse
import net.fstab.tachiai.core.jsaProfileUrl
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage
import net.fstab.tachiai.platform.diagnostics.logTag

// Checking for a new JSA names list while the app runs (#1752, user decision
// 2026-12-16): about once a day while the app is in the foreground, directly
// over the device's normal network (no provider route), the JSA's English
// banzuke and then profile pages only for new or renamed rikishi, one request
// at a time. The shared core decides when a check is due, which requests to
// make, the list built from the answers, which lists to keep and how they are
// stored; this file makes the requests, stores the core's text in app-private
// no-backup storage and swaps the process's glossary. Answers are read only
// by the core's parsers and never stored or logged; only the names-only lists
// (rikishi id, kanji, kana, official romaji, basho) are kept. A failed check
// is quiet: the shipped and stored lists stay, and the core's back-off decides
// when to try again.

private val LIMITS = jsaNamesUpdateLimits()

/** How a check ended. Only this name and counts are logged. */
internal enum class JsaNamesCheckResult { COMPLETE, INCOMPLETE, FAILED, STOPPED }

internal class JsaNamesCheckOutcome(val result: JsaNamesCheckResult, val update: JsaNamesUpdate?, val requests: Int)

/** A request not made because the app stopped the check. */
private class JsaNamesCheckStopped : Exception()

/**
 * One check: the six divisions of the English banzuke, then the profile pages
 * the core wants, one request at a time and at least the core's interval
 * apart. [fetch] returns an answer's text, or null when the server refused it
 * (a status other than 200, or too large), and throws [IOException] when the
 * network failed. A failed division ends the check; so does a network failure
 * while reading profiles, while a refused or unreadable profile is skipped.
 */
internal class JsaNamesCheckRun(
    private val fetch: (url: String, form: String?, maxBytes: Int) -> String?,
    private val active: () -> Boolean,
    private val monotonicMs: () -> Long = SystemClock::elapsedRealtime,
    private val sleep: (Long) -> Unit = Thread::sleep,
) {
    private var lastStartMs: Long? = null
    private var requests = 0

    private fun request(url: String, form: String?, maxBytes: Int): String? {
        if (!active()) throw JsaNamesCheckStopped()
        lastStartMs?.let { last ->
            val wait = last + LIMITS.requestIntervalMs - monotonicMs()
            if (wait > 0) try { sleep(wait) } catch (_: InterruptedException) {
                Thread.currentThread().interrupt(); throw JsaNamesCheckStopped()
            }
        }
        if (!active()) throw JsaNamesCheckStopped()
        lastStartMs = monotonicMs(); requests++
        return fetch(url, form, maxBytes)
    }

    private fun ended(result: JsaNamesCheckResult) = JsaNamesCheckOutcome(result, null, requests)

    fun run(lists: List<GlossaryList>): JsaNamesCheckOutcome {
        val divisions = try {
            jsaBanzukeRequests().map { division ->
                request(division.url, division.form, LIMITS.banzukeMaxBytes)?.let(::jsaBanzukeParse)
                    ?: return ended(JsaNamesCheckResult.FAILED)
            }
        } catch (_: JsaNamesCheckStopped) {
            return ended(JsaNamesCheckResult.STOPPED)
        } catch (_: IOException) {
            return ended(JsaNamesCheckResult.FAILED)
        }
        val profiles = mutableListOf<JsaProfile>()
        var stopped: JsaNamesCheckResult? = null
        for (rikishiId in jsaNamesProfilesWanted(lists, divisions)) {
            val body = try {
                request(jsaProfileUrl(rikishiId), null, LIMITS.profileMaxBytes)
            } catch (_: JsaNamesCheckStopped) {
                stopped = JsaNamesCheckResult.STOPPED; break
            } catch (_: IOException) {
                stopped = JsaNamesCheckResult.FAILED; break
            }
            body?.let(::jsaProfileNameParse)?.let { profiles += JsaProfile(rikishiId, it) }
        }
        val update = jsaNamesUpdate(lists, divisions, profiles)
        val result = stopped ?: if (update.complete) JsaNamesCheckResult.COMPLETE else JsaNamesCheckResult.INCOMPLETE
        return JsaNamesCheckOutcome(result, update, requests)
    }
}

/**
 * One HTTPS request to the JSA over the device's normal network: no provider
 * route, redirects, caches or cookies, the core's generic User-Agent, timeouts
 * and size limit. The text, or null when the answer is refused.
 */
internal fun jsaNamesFetch(url: String, form: String?, maxBytes: Int): String? {
    if (CookieHandler.getDefault() != null) return null
    val connection = URL(url).openConnection() as? HttpsURLConnection ?: return null
    try {
        connection.instanceFollowRedirects = false
        connection.connectTimeout = LIMITS.connectTimeoutMs
        connection.readTimeout = LIMITS.readTimeoutMs
        connection.useCaches = false
        connection.setRequestProperty("User-Agent", LIMITS.userAgent)
        if (form != null) {
            val bytes = form.toByteArray(Charsets.UTF_8)
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.outputStream.use { it.write(bytes) }
        }
        if (connection.responseCode != HttpURLConnection.HTTP_OK) return null
        if (connection.contentLengthLong > maxBytes) return null
        val output = ByteArrayOutputStream()
        connection.inputStream.use { input ->
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                if (output.size() + count > maxBytes) return null
                output.write(buffer, 0, count)
            }
        }
        return String(output.toByteArray(), Charsets.UTF_8)
    } finally {
        connection.disconnect()
    }
}

/**
 * The core's stored text in the app's no-backup storage, and a lock file held
 * across processes for the length of a check, so only one process checks.
 */
internal class JsaNamesStorage(private val file: File, private val lockFile: File) {
    private val atomic = AtomicFile(file)

    fun read(): JsaNamesStore = runCatching {
        if (file.length() > MAX_FILE_BYTES) null else jsaNamesStoreDecode(String(atomic.readFully(), Charsets.UTF_8))
    }.getOrNull() ?: EMPTY

    fun write(store: JsaNamesStore) {
        val bytes = jsaNamesStoreEncode(store).toByteArray(Charsets.UTF_8)
        val output = atomic.startWrite()
        try {
            output.write(bytes)
            atomic.finishWrite(output)
        } catch (error: Throwable) {
            atomic.failWrite(output); throw error
        }
    }

    /** [action] while holding the check lock, or null when another process holds it. */
    fun <T> checking(action: () -> T): T? = RandomAccessFile(lockFile, "rw").use { handle ->
        handle.channel.tryLock()?.use { action() }
    }

    companion object {
        val EMPTY = JsaNamesStore(JsaNamesCheck(null, 0), emptyList())
        private const val MAX_FILE_BYTES = 4L shl 20
    }
}

/**
 * The process's checks, on one background thread while a viewer activity is
 * resumed: one is made at once when due (also at startup), then about once a
 * day. A stored list replaces the process's glossary at once.
 */
internal object JsaNamesUpdates {
    private val worker = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "TachiaiJsaNames").apply { isDaemon = true }
    }
    private val lock = Any()
    private var storage: JsaNamesStorage? = null
    private var next: ScheduledFuture<*>? = null
    @Volatile private var running = false
    // Worker only: the lists the process's glossary was built with.
    private var used: List<GlossaryList>? = null

    /** The app is in the foreground: check now if one is due, otherwise when it is. */
    fun resume(context: Context) = synchronized(lock) {
        if (storage == null) {
            val directory = context.applicationContext.noBackupFilesDir
            storage = JsaNamesStorage(File(directory, "jsa-names.json"), File(directory, "jsa-names.lock"))
        }
        running = true
        scheduleLocked(0)
    }

    /** The app left the foreground: nothing more is requested; a check stops before its next request. */
    fun pause() = synchronized(lock) {
        running = false
        next?.cancel(false); next = null
    }

    private fun schedule(delayMs: Long) = synchronized(lock) { if (running) scheduleLocked(delayMs) }

    private fun scheduleLocked(delayMs: Long) {
        next?.cancel(false)
        next = worker.schedule(::step, delayMs.coerceAtLeast(0), TimeUnit.MILLISECONDS)
    }

    private fun useLists(lists: List<GlossaryList>) {
        if (lists == used) return
        useStoredNamesLists(lists)
        used = lists
    }

    private fun step() {
        val storage = synchronized(lock) { storage } ?: return
        if (!running) return
        try {
            val stored = storage.read()
            useLists(stored.lists)
            val delay = jsaNamesCheckDelayMs(stored.check, System.currentTimeMillis())
            if (delay > 0) { schedule(delay); return }
            val after = storage.checking {
                // Another process may have checked since.
                val current = storage.read()
                if (jsaNamesCheckDelayMs(current.check, System.currentTimeMillis()) > 0) return@checking current
                val started = SystemClock.elapsedRealtime()
                val outcome = JsaNamesCheckRun(::jsaNamesFetch, { running }).run(current.lists)
                val checked = JsaNamesStore(
                    jsaNamesCheckRecord(current.check, System.currentTimeMillis(), outcome.result == JsaNamesCheckResult.COMPLETE),
                    outcome.update?.lists ?: current.lists)
                storage.write(checked)
                log(outcome, SystemClock.elapsedRealtime() - started)
                checked
            }
            if (after == null) { schedule(LIMITS.retryFirstMs); return }
            useLists(after.lists)
            schedule(jsaNamesCheckDelayMs(after.check, System.currentTimeMillis()))
        } catch (_: Exception) {
            // Quiet: the lists already in use stay, and the next try is a back-off away.
            if (BuildConfig.DEBUG) runCatching {
                Log.d(DiagnosticTag.FRAME_TEXT.logTag, diagnosticEventMessage(DiagnosticTag.FRAME_TEXT, "NAMES_UPDATE",
                    DiagnosticKey.RESULT to "ERROR"))
            }
            schedule(LIMITS.retryFirstMs)
        }
    }

    // Debug builds only: the result's name, the number of requests and the time taken; never URLs, names or answers.
    private fun log(outcome: JsaNamesCheckOutcome, elapsedMs: Long) {
        if (!BuildConfig.DEBUG) return
        runCatching {
            Log.d(DiagnosticTag.FRAME_TEXT.logTag, diagnosticEventMessage(DiagnosticTag.FRAME_TEXT, "NAMES_UPDATE",
                DiagnosticKey.RESULT to outcome.result, DiagnosticKey.COUNT to outcome.requests,
                DiagnosticKey.ELAPSED_MS to elapsedMs))
        }
    }
}
