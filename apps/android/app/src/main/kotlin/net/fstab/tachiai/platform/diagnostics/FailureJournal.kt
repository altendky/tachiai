package net.fstab.tachiai.platform.diagnostics

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.util.Collections
import java.util.IdentityHashMap
import java.util.UUID
import net.fstab.tachiai.core.FailureJournalFailure
import net.fstab.tachiai.core.FailureJournalStackElement
import net.fstab.tachiai.core.failureJournalAbemaAccountCategory
import net.fstab.tachiai.core.failureJournalAbemaChannelCategory
import net.fstab.tachiai.core.failureJournalApply
import net.fstab.tachiai.core.failureJournalDecode
import net.fstab.tachiai.core.failureJournalEncode
import net.fstab.tachiai.core.failureJournalFrames
import net.fstab.tachiai.core.failureJournalLimits
import net.fstab.tachiai.core.failureJournalMediaCategory
import net.fstab.tachiai.core.failureJournalStartupCategory
import net.fstab.tachiai.core.failureJournalTransportCategory
import net.fstab.tachiai.core.failureJournalTwitchAuthCategory
import net.fstab.tachiai.core.failureJournalTwitchHelixCategory
import net.fstab.tachiai.core.failureJournalTwitchNetworkCategory
import net.fstab.tachiai.core.failureJournalTwitchStoreCategory
import net.fstab.tachiai.core.failureJournalVocabulary
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.platform.media.NativeMediaRequestException
import net.fstab.tachiai.platform.media.NativeMediaRequestFailure
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativePlayerReleaseTimeoutException
import net.fstab.tachiai.platform.media.mediaLoadFailure
import net.fstab.tachiai.platform.network.ProviderStartupFailure
import net.fstab.tachiai.platform.network.ProviderStartupRejection
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportException
import net.fstab.tachiai.platform.network.ProviderTransportExceptionKind
import net.fstab.tachiai.platform.network.toCore
import net.fstab.tachiai.presentation.toCore
import net.fstab.tachiai.provider.abema.AbemaChannelException
import net.fstab.tachiai.provider.twitch.TwitchPlaybackForbiddenException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogAuthException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogNetworkException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogStoreException
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixException
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixNetworkException
import net.fstab.tachiai.provider.twitch.catalog.core
import net.fstab.tachiai.provider.abema.account.AbemaAccountException
import net.fstab.tachiai.provider.abema.account.core

// The failure journal's vocabulary, records, text format, retention and
// stack-frame allowlist are the shared core's (#1380), under Android's names.
// This file maps Android's errors onto its categories and does the file I/O.
internal typealias FailureStage = net.fstab.tachiai.core.FailureJournalStage
internal typealias FailureSlot = net.fstab.tachiai.core.FailureJournalSlot
internal typealias FailureThread = net.fstab.tachiai.core.FailureJournalThread
// SECONDARY is chronological association with a run, not inferred causality.
internal typealias FailureRelation = net.fstab.tachiai.core.FailureJournalRelation
internal typealias FailureCategory = net.fstab.tachiai.core.FailureJournalCategory
internal typealias FailureOwner = net.fstab.tachiai.core.FailureJournalOwner
internal typealias FailureMethod = net.fstab.tachiai.core.FailureJournalMethod
internal typealias FailureFrame = net.fstab.tachiai.core.FailureJournalFrame
// A failure's closed projection: its category, its causes' categories and
// allowlisted frames. There is no raw class, method, filename, thread name,
// message or cause text field.
internal typealias SafeFailure = FailureJournalFailure
internal typealias FailureObservation = net.fstab.tachiai.core.FailureJournalObservation
internal typealias FailureRecord = net.fstab.tachiai.core.FailureJournalRecord

internal fun safeFailure(category: FailureCategory, causes: List<FailureCategory> = emptyList(),
    frames: List<FailureFrame> = emptyList()) = SafeFailure(category, causes, frames)

// The transport and startup categories are the core's (#1498).
private fun transportCategory(value: ProviderTransportEvidence): FailureCategory =
    failureJournalTransportCategory(value.toCore())

// The media categories are the core's too (#1560).
private fun mediaCategory(value: NativeMediaRequestFailure): FailureCategory =
    failureJournalMediaCategory(mediaLoadFailure(value))

private fun startupCategory(value: ProviderStartupFailure): FailureCategory =
    failureJournalStartupCategory(value)

// A provider startup's closed reason, with its transport evidence's
// category as the cause when it has one.
internal fun FailureJournalFailure.Companion.startup(value: ProviderStartupRejection): SafeFailure =
    safeFailure(startupCategory(value.reason), listOfNotNull(value.transport?.let(::transportCategory)))

private val STACK_LIMITS = failureJournalLimits()

// An error's category, its causes' and the core's allowlisted frames of
// their stacks (the core's bound: at most 64 elements of each of five errors).
// Provider errors give typed, closed values, whose categories are the core's
// (#1699); provider strings and grant fields never become diagnostic vocabulary.
internal fun FailureJournalFailure.Companion.capture(error: Throwable?): SafeFailure {
    if (error == null) return safeFailure(FailureCategory.NONE)
    fun category(value: Throwable): FailureCategory = when {
        // Avoid an Android dependency in the pure JVM codec/tests.
        value.javaClass.name == "android.os.NetworkOnMainThreadException" -> FailureCategory.NETWORK_ON_MAIN_THREAD
        value is AbemaChannelException -> failureJournalAbemaChannelCategory(value.category)
        value is AbemaAccountException -> failureJournalAbemaAccountCategory(value.category.core())
        value is TwitchCatalogAuthException -> failureJournalTwitchAuthCategory(value.failure.core())
        value is TwitchHelixException -> failureJournalTwitchHelixCategory(value.failure)
        value is TwitchCatalogNetworkException -> failureJournalTwitchNetworkCategory(value.category)
        value is TwitchHelixNetworkException -> failureJournalTwitchNetworkCategory(value.category)
        value is TwitchCatalogStoreException -> failureJournalTwitchStoreCategory(value.failure)
        value is TwitchPlaybackForbiddenException -> FailureCategory.TWITCH_PLAYBACK_FORBIDDEN
        value is NativeMediaRequestException -> value.transportEvidence
            ?.takeIf { it.exceptionKind == ProviderTransportExceptionKind.ROUTE_REFUSED }
            ?.let(::transportCategory) ?: mediaCategory(value.failure)
        value is NativePlayerReleaseTimeoutException -> FailureCategory.PLAYER_RELEASE_TIMEOUT
        value is ProviderTransportException -> transportCategory(value.evidence)
        value is java.util.concurrent.CancellationException -> FailureCategory.CANCELLED
        value is IOException -> FailureCategory.IO
        value is IllegalStateException -> FailureCategory.ILLEGAL_STATE
        value is IllegalArgumentException -> FailureCategory.ILLEGAL_ARGUMENT
        value is SecurityException -> FailureCategory.SECURITY
        else -> FailureCategory.OTHER
    }
    val seen = Collections.newSetFromMap(IdentityHashMap<Throwable, Boolean>())
    val causes = mutableListOf<FailureCategory>()
    val elements = mutableListOf<FailureJournalStackElement>()
    var current: Throwable? = error
    while (current != null && seen.add(current) && seen.size <= STACK_LIMITS.stackErrors) {
        if (current !== error) causes.add(category(current))
        current.stackTrace.take(STACK_LIMITS.stackFramesPerError).forEach { element ->
            elements.add(FailureJournalStackElement(element.className, element.methodName, element.lineNumber))
        }
        current = current.cause
    }
    return SafeFailure(category(error), causes, failureJournalFrames(elements))
}

internal class FailureReporter(
    private val sink: (FailureObservation) -> Unit,
    private val clock: () -> Long = System::currentTimeMillis,
    private val thread: () -> FailureThread = { FailureThread.WORKER },
    private val fallback: () -> Unit = {},
    private val sessionId: String = newId(),
    private val slot: FailureSlot = FailureSlot.NONE,
    private val nativeEvidence: ((FailureSlot, NativeFailureStage, ProviderTransportEvidence) -> Unit)? = null,
) {
    companion object {
        val NONE = FailureReporter({})
        internal fun newId(): String = UUID.randomUUID().toString().replace("-", "")
    }
    fun newSession(): FailureReporter = FailureReporter(sink, clock, thread, fallback, slot = slot, nativeEvidence = nativeEvidence)
    fun forSlot(value: FailureSlot): FailureReporter = FailureReporter(sink, clock, thread, fallback, sessionId, value, nativeEvidence)
    fun withNativeEvidence(sink: (FailureSlot, NativeFailureStage, ProviderTransportEvidence) -> Unit) =
        FailureReporter(this.sink, clock, thread, fallback, sessionId, slot, sink)
    fun observeNativeEvidence(stage: NativeFailureStage, evidence: ProviderTransportEvidence) {
        try { nativeEvidence?.invoke(slot, stage, evidence) } catch (_: Throwable) {
            try { fallback() } catch (_: Throwable) { /* Diagnostics cannot replace playback failure. */ }
        }
    }
    internal val diagnosticSlot: FailureSlot get() = slot
    fun report(stage: FailureStage, error: Throwable? = null, reason: PrototypeFailureReason? = null) =
        record(stage, { SafeFailure.capture(error) }, false, reason)
    // Typed app-owned evidence has no throwable, stack, causes or arbitrary text.
    fun reportCategory(stage: FailureStage, category: FailureCategory, reason: PrototypeFailureReason? = null) =
        record(stage, { safeFailure(category) }, false, reason)
    fun reportFailure(stage: FailureStage, failure: SafeFailure, reason: PrototypeFailureReason? = null) =
        record(stage, { failure }, false, reason)
    fun blocked(stage: FailureStage) = record(stage, { safeFailure(FailureCategory.NONE) }, true, null)
    private fun record(stage: FailureStage, safe: () -> SafeFailure, blocked: Boolean, reason: PrototypeFailureReason?) {
        try {
            sink(FailureObservation(clock().coerceIn(0, FailureJournalCodec.MAX_TIMESTAMP_MS), sessionId, stage, slot,
                thread(), blocked, safe(), reason))
        } catch (_: Throwable) {
            try { fallback() } catch (_: Throwable) { /* Diagnostics cannot replace the original failure. */ }
        }
    }
    fun cleanup(stage: FailureStage, action: () -> Unit): Boolean = cleanupException(stage, action)
    fun cleanupException(stage: FailureStage, action: () -> Unit): Boolean = try {
        action(); true
    } catch (error: Exception) { report(stage, error); false }
    // Preserve runCatching's behavior only at sites that previously caught all
    // Throwable values. Provider catches retain their original Exception scope.
    fun cleanupAll(stage: FailureStage, action: () -> Unit): Boolean = try {
        action(); true
    } catch (error: Throwable) { report(stage, error); false }
}

// The core's version 1 text, byte for byte. The file's bytes reach the core
// one character each (Latin-1), so any byte outside printable ASCII, tab and
// line feed is refused.
internal object FailureJournalCodec {
    private val limits = failureJournalLimits()
    val MAX_BYTES = limits.bytes
    val MAX_RECORDS = limits.records
    val RETENTION_MS = limits.retentionMs
    val MAX_TIMESTAMP_MS = limits.timestampMs
    val HEADER: String = failureJournalVocabulary().header

    fun encode(records: List<FailureRecord>): ByteArray = failureJournalEncode(records).toByteArray(Charsets.US_ASCII)
    fun decode(bytes: ByteArray): List<FailureRecord> = failureJournalDecode(String(bytes, Charsets.ISO_8859_1))
}

// The static lock serializes threads/instances; a stable sidecar file lock also
// coordinates the debug prototype's separate processes across atomic renames.
// Only fixed validated records reach disk. Reporters reach it through
// FailureJournalWriter (#757); recordAll applies a batch in order with one
// read, replace and sync, exactly as the same sequence of single records would.
internal class FailureJournal(private val file: File) {
    companion object { private val lock = Any() }
    fun record(value: FailureObservation) = recordAll(listOf(value))
    fun recordAll(values: List<FailureObservation>) = locked {
        val records = failureJournalApply(readUnlocked(), values, values.map { FailureReporter.newId() })
        val bytes = FailureJournalCodec.encode(records)
        val parent = checkNotNull(file.parentFile)
        val temporary = File.createTempFile(".failure-diagnostics-", ".tmp", parent)
        try {
            FileOutputStream(temporary).use { output -> output.write(bytes); output.fd.sync() }
            checkSafe(file)
            Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally { check(!temporary.exists() || temporary.delete()) }
    }

    fun read(): List<FailureRecord> = locked { readUnlocked() }
    private fun readUnlocked(): List<FailureRecord> {
        checkSafe(file)
        if (!file.exists()) return emptyList()
        check(file.isFile && file.length() <= FailureJournalCodec.MAX_BYTES)
        return file.inputStream().use { input ->
            val bytes = ByteArrayOutputStream()
            val buffer = ByteArray(4_096)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                check(bytes.size() + count <= FailureJournalCodec.MAX_BYTES)
                bytes.write(buffer, 0, count)
            }
            FailureJournalCodec.decode(bytes.toByteArray())
        }
    }
    private fun checkSafe(target: File) {
        val parent = checkNotNull(target.parentFile)
        check(parent.isDirectory && !Files.isSymbolicLink(parent.toPath()) && !Files.isSymbolicLink(target.toPath()))
    }
    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        checkSafe(file)
        val lockFile = File(file.parentFile, "${file.name}.lock")
        checkSafe(lockFile)
        FileChannel.open(lockFile.toPath(), StandardOpenOption.CREATE, StandardOpenOption.WRITE).use { channel ->
            channel.lock().use { action() }
        }
    }
}
