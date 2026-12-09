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
import net.fstab.tachiai.core.failureJournalApply
import net.fstab.tachiai.core.failureJournalDecode
import net.fstab.tachiai.core.failureJournalEncode
import net.fstab.tachiai.core.failureJournalFrames
import net.fstab.tachiai.core.failureJournalLimits
import net.fstab.tachiai.core.failureJournalVocabulary
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.platform.media.NativeMediaRequestException
import net.fstab.tachiai.platform.media.NativeMediaRequestFailure
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativePlayerReleaseTimeoutException
import net.fstab.tachiai.platform.network.ProviderStartupFailure
import net.fstab.tachiai.platform.network.ProviderStartupRejection
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportException
import net.fstab.tachiai.platform.network.ProviderTransportExceptionKind
import net.fstab.tachiai.platform.network.ProviderTransportFailure
import net.fstab.tachiai.provider.abema.AbemaChannelException
import net.fstab.tachiai.provider.abema.AbemaChannelFailure
import net.fstab.tachiai.provider.twitch.DeviceNetworkFailure
import net.fstab.tachiai.provider.twitch.TwitchPlaybackForbiddenException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogAuthException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogAuthFailure
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogNetworkException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogStoreException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogStoreFailure
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixException
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixFailure
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixNetworkException
import net.fstab.tachiai.provider.abema.account.AbemaAccountException
import net.fstab.tachiai.provider.abema.account.AbemaAccountFailure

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

private fun transportCategory(value: ProviderTransportEvidence): FailureCategory =
    if (value.localCancellationRequested) FailureCategory.TRANSPORT_CANCELLED
    else if (value.exceptionKind == ProviderTransportExceptionKind.ROUTE_REFUSED) FailureCategory.TRANSPORT_ROUTE_REFUSED
    else when (value.failure) {
        ProviderTransportFailure.DNS -> FailureCategory.TRANSPORT_DNS
        ProviderTransportFailure.CONNECT -> FailureCategory.TRANSPORT_CONNECT
        ProviderTransportFailure.TIMEOUT -> FailureCategory.TRANSPORT_TIMEOUT
        ProviderTransportFailure.TLS -> FailureCategory.TRANSPORT_TLS
        ProviderTransportFailure.CANCELLED -> FailureCategory.TRANSPORT_CANCELLED
        ProviderTransportFailure.UNKNOWN -> FailureCategory.TRANSPORT_UNKNOWN
    }

private fun mediaCategory(value: NativeMediaRequestFailure): FailureCategory = when (value) {
    NativeMediaRequestFailure.DNS -> FailureCategory.TRANSPORT_DNS
    NativeMediaRequestFailure.CONNECT -> FailureCategory.TRANSPORT_CONNECT
    NativeMediaRequestFailure.TIMEOUT -> FailureCategory.TRANSPORT_TIMEOUT
    NativeMediaRequestFailure.TLS -> FailureCategory.TRANSPORT_TLS
    NativeMediaRequestFailure.TRANSPORT_CANCELLED -> FailureCategory.TRANSPORT_CANCELLED
    NativeMediaRequestFailure.TRANSPORT_UNKNOWN -> FailureCategory.TRANSPORT_UNKNOWN
    NativeMediaRequestFailure.REQUEST_DEADLINE -> FailureCategory.MEDIA_REQUEST_DEADLINE
    NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED -> FailureCategory.MEDIA_REQUEST_ADMISSION_REFUSED
    NativeMediaRequestFailure.PLAYBACK_INACTIVE -> FailureCategory.MEDIA_PLAYBACK_INACTIVE
    NativeMediaRequestFailure.HTTP_REJECTED -> FailureCategory.MEDIA_HTTP_REJECTED
    NativeMediaRequestFailure.RANGE_NOT_HONORED -> FailureCategory.MEDIA_RANGE_NOT_HONORED
    NativeMediaRequestFailure.RESPONSE_LIMIT -> FailureCategory.MEDIA_RESPONSE_LIMIT
    NativeMediaRequestFailure.IO -> FailureCategory.IO
    NativeMediaRequestFailure.ILLEGAL_STATE -> FailureCategory.ILLEGAL_STATE
    NativeMediaRequestFailure.ILLEGAL_ARGUMENT -> FailureCategory.ILLEGAL_ARGUMENT
    NativeMediaRequestFailure.SECURITY -> FailureCategory.SECURITY
    NativeMediaRequestFailure.CANCELLED -> FailureCategory.CANCELLED
    NativeMediaRequestFailure.NETWORK_ON_MAIN_THREAD -> FailureCategory.NETWORK_ON_MAIN_THREAD
    NativeMediaRequestFailure.OTHER -> FailureCategory.OTHER
}

// Map typed, closed adapter values explicitly; provider strings and grant
// fields never become diagnostic vocabulary.
private fun providerCategory(value: AbemaAccountFailure): FailureCategory = when (value) {
    AbemaAccountFailure.REFUSED -> FailureCategory.ABEMA_ACCOUNT_REFUSED
    AbemaAccountFailure.NOT_VERIFIED -> FailureCategory.ABEMA_ACCOUNT_NOT_VERIFIED
    AbemaAccountFailure.TEMPORARY -> FailureCategory.ABEMA_ACCOUNT_TEMPORARY
    AbemaAccountFailure.TIME_LIMIT_REACHED -> FailureCategory.ABEMA_ACCOUNT_TIME_LIMIT_REACHED
    AbemaAccountFailure.EXPIRED -> FailureCategory.ABEMA_ACCOUNT_EXPIRED
    AbemaAccountFailure.CANCELLED -> FailureCategory.ABEMA_ACCOUNT_CANCELLED
    AbemaAccountFailure.CLEANUP_FAILED -> FailureCategory.ABEMA_ACCOUNT_CLEANUP_FAILED
    AbemaAccountFailure.STORAGE_FAILED -> FailureCategory.ABEMA_ACCOUNT_STORAGE_FAILED
}

private fun providerCategory(value: AbemaChannelFailure): FailureCategory = when (value) {
    AbemaChannelFailure.INVALID_RESPONSE -> FailureCategory.ABEMA_CHANNEL_INVALID_RESPONSE
    AbemaChannelFailure.RESPONSE_LIMIT -> FailureCategory.ABEMA_CHANNEL_RESPONSE_LIMIT
    AbemaChannelFailure.POLICY_REFUSED -> FailureCategory.ABEMA_CHANNEL_POLICY_REFUSED
    AbemaChannelFailure.COOKIE_HANDLER_REFUSED -> FailureCategory.ABEMA_CHANNEL_COOKIE_HANDLER_REFUSED
    AbemaChannelFailure.CANCELLED -> FailureCategory.ABEMA_CHANNEL_CANCELLED
    AbemaChannelFailure.TIME_LIMIT_REACHED -> FailureCategory.ABEMA_CHANNEL_TIME_LIMIT_REACHED
    AbemaChannelFailure.NETWORK_FAILED -> FailureCategory.ABEMA_CHANNEL_NETWORK_FAILED
    AbemaChannelFailure.CLEANUP_FAILED -> FailureCategory.ABEMA_CHANNEL_CLEANUP_FAILED
}

private fun providerCategory(value: TwitchCatalogAuthFailure): FailureCategory = when (value) {
    TwitchCatalogAuthFailure.INVALID_RESPONSE -> FailureCategory.TWITCH_CATALOG_AUTH_INVALID_RESPONSE
    TwitchCatalogAuthFailure.REJECTED -> FailureCategory.TWITCH_CATALOG_AUTH_REJECTED
    TwitchCatalogAuthFailure.CLIENT_MISMATCH -> FailureCategory.TWITCH_CATALOG_AUTH_CLIENT_MISMATCH
    TwitchCatalogAuthFailure.USER_MISMATCH -> FailureCategory.TWITCH_CATALOG_AUTH_USER_MISMATCH
    TwitchCatalogAuthFailure.SCOPE_MISMATCH -> FailureCategory.TWITCH_CATALOG_AUTH_SCOPE_MISMATCH
    TwitchCatalogAuthFailure.EXPIRED -> FailureCategory.TWITCH_CATALOG_AUTH_EXPIRED
    TwitchCatalogAuthFailure.NETWORK -> FailureCategory.TWITCH_CATALOG_AUTH_NETWORK
}

private fun providerCategory(value: TwitchHelixFailure): FailureCategory = when (value) {
    TwitchHelixFailure.INVALID_INPUT -> FailureCategory.TWITCH_HELIX_INVALID_INPUT
    TwitchHelixFailure.INVALID_RESPONSE -> FailureCategory.TWITCH_HELIX_INVALID_RESPONSE
}

private fun providerCategory(value: DeviceNetworkFailure): FailureCategory = when (value) {
    DeviceNetworkFailure.DNS -> FailureCategory.TWITCH_CATALOG_NETWORK_DNS
    DeviceNetworkFailure.TIMEOUT -> FailureCategory.TWITCH_CATALOG_NETWORK_TIMEOUT
    DeviceNetworkFailure.TLS -> FailureCategory.TWITCH_CATALOG_NETWORK_TLS
    DeviceNetworkFailure.CONNECTION -> FailureCategory.TWITCH_CATALOG_NETWORK_CONNECTION
    DeviceNetworkFailure.INTERRUPTED -> FailureCategory.TWITCH_CATALOG_NETWORK_INTERRUPTED
    DeviceNetworkFailure.BUDGET -> FailureCategory.TWITCH_CATALOG_NETWORK_BUDGET
    DeviceNetworkFailure.BACKGROUND -> FailureCategory.TWITCH_CATALOG_NETWORK_BACKGROUND
    DeviceNetworkFailure.IO -> FailureCategory.TWITCH_CATALOG_NETWORK_IO
}

private fun providerCategory(value: TwitchCatalogStoreFailure): FailureCategory = when (value) {
    TwitchCatalogStoreFailure.STORAGE -> FailureCategory.TWITCH_CATALOG_STORE_STORAGE
    TwitchCatalogStoreFailure.INVALID_RECORD -> FailureCategory.TWITCH_CATALOG_STORE_INVALID_RECORD
    TwitchCatalogStoreFailure.CLIENT_MISMATCH -> FailureCategory.TWITCH_CATALOG_STORE_CLIENT_MISMATCH
}

private fun startupCategory(value: ProviderStartupFailure): FailureCategory = when (value) {
    ProviderStartupFailure.TRANSPORT -> FailureCategory.STARTUP_TRANSPORT
    ProviderStartupFailure.CONFIGURATION_UNAVAILABLE -> FailureCategory.STARTUP_CONFIGURATION_UNAVAILABLE
    ProviderStartupFailure.CHOICE_REQUIRED -> FailureCategory.STARTUP_CHOICE_REQUIRED
    ProviderStartupFailure.AUTHENTICATION -> FailureCategory.STARTUP_AUTHENTICATION
    ProviderStartupFailure.ENTITLEMENT -> FailureCategory.STARTUP_ENTITLEMENT
    ProviderStartupFailure.DRM -> FailureCategory.STARTUP_DRM
    ProviderStartupFailure.TLS -> FailureCategory.STARTUP_TLS
    ProviderStartupFailure.REGION -> FailureCategory.STARTUP_REGION
    ProviderStartupFailure.HTTP -> FailureCategory.STARTUP_HTTP
    ProviderStartupFailure.RATE_LIMITED -> FailureCategory.STARTUP_RATE_LIMITED
    ProviderStartupFailure.MALFORMED -> FailureCategory.STARTUP_MALFORMED
    ProviderStartupFailure.UNKNOWN -> FailureCategory.STARTUP_UNKNOWN
    ProviderStartupFailure.CANCELLED -> FailureCategory.STARTUP_CANCELLED
    ProviderStartupFailure.DEADLINE -> FailureCategory.STARTUP_DEADLINE
    ProviderStartupFailure.REVOKED -> FailureCategory.STARTUP_REVOKED
    ProviderStartupFailure.CLEANUP_UNCONFIRMED -> FailureCategory.STARTUP_CLEANUP_UNCONFIRMED
}

// A provider startup's closed reason, with its transport evidence's
// category as the cause when it has one.
internal fun FailureJournalFailure.Companion.startup(value: ProviderStartupRejection): SafeFailure =
    safeFailure(startupCategory(value.reason), listOfNotNull(value.transport?.let(::transportCategory)))

// An error's category, its causes' and the core's allowlisted frames of
// their stacks (at most 64 elements of each of five errors).
internal fun FailureJournalFailure.Companion.capture(error: Throwable?): SafeFailure {
    if (error == null) return safeFailure(FailureCategory.NONE)
    fun category(value: Throwable): FailureCategory = when {
        // Avoid an Android dependency in the pure JVM codec/tests.
        value.javaClass.name == "android.os.NetworkOnMainThreadException" -> FailureCategory.NETWORK_ON_MAIN_THREAD
        value is AbemaChannelException -> providerCategory(value.category)
        value is AbemaAccountException -> providerCategory(value.category)
        value is TwitchCatalogAuthException -> providerCategory(value.failure)
        value is TwitchHelixException -> providerCategory(value.failure)
        value is TwitchCatalogNetworkException -> providerCategory(value.category)
        value is TwitchHelixNetworkException -> providerCategory(value.category)
        value is TwitchCatalogStoreException -> providerCategory(value.failure)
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
    while (current != null && seen.add(current) && seen.size <= 5) {
        if (current !== error) causes.add(category(current))
        current.stackTrace.take(64).forEach { element ->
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
