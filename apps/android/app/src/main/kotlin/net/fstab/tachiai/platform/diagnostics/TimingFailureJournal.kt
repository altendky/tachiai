package net.fstab.tachiai.platform.diagnostics

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.util.Collections
import net.fstab.tachiai.core.TimingJournalException
import net.fstab.tachiai.core.timingFailureEvidenceIsValid
import net.fstab.tachiai.core.timingFailureJournalAppend
import net.fstab.tachiai.core.timingFailureJournalDecode
import net.fstab.tachiai.core.timingFailureJournalEncode
import net.fstab.tachiai.core.timingFailureJournalLimits

// The core's timing failure records and their version 1 text (#1380).
internal typealias TimingFailureKind = net.fstab.tachiai.core.TimingFailureKind
internal typealias TimingFailureOutcome = net.fstab.tachiai.core.TimingFailureOutcome
internal typealias TimingFailureSide = net.fstab.tachiai.core.TimingFailureSide
internal typealias TimingFailureTarget = net.fstab.tachiai.core.TimingFailureTarget
internal typealias TimingFailureEvidence = net.fstab.tachiai.core.TimingFailureEvidence
internal enum class TimingFailureJournalFailure { INVALID_RECORD, STORAGE }
internal class TimingFailureJournalException(val failure: TimingFailureJournalFailure) : Exception(failure.name)

// Numeric positions are relative to their own windows. No absolute source
// clock, provider identity, URI, account, exception text or freeform field
// exists. The record keeps its own copy of the targets; the core decides
// whether it is valid.
internal fun TimingFailureEvidence(
    kind: TimingFailureKind,
    requestedDeltaMs: Long,
    targets: List<TimingFailureTarget>,
): TimingFailureEvidence = TimingFailureEvidence(kind, requestedDeltaMs,
    Collections.unmodifiableList(targets.toList()), TimingFailureOutcome.UNCONFIRMED)
    .also { require(timingFailureEvidenceIsValid(it)) }

internal object TimingFailureJournalCodec {
    private val limits = timingFailureJournalLimits()
    val HEADER: String = limits.header
    val MAX_RECORDS: Int = limits.records
    val MAX_BYTES: Int = limits.bytes

    fun encode(records: List<TimingFailureEvidence>): ByteArray = try {
        timingFailureJournalEncode(records).toByteArray(Charsets.US_ASCII)
    } catch (_: TimingJournalException) { throw IllegalArgumentException("Invalid timing failure records") }

    fun decode(bytes: ByteArray): List<TimingFailureEvidence> = try {
        Collections.unmodifiableList(timingFailureJournalDecode(String(bytes, Charsets.ISO_8859_1)))
    } catch (_: TimingJournalException) { throw TimingFailureJournalException(TimingFailureJournalFailure.INVALID_RECORD) }
}

// Worker-only append/read. A stable sidecar lock protects the bounded read/trim/
// replace transaction across instances and processes; corruption is never reset.
internal class TimingFailureJournal(
    private val file: File,
    private val replace: (File, File) -> Unit = { from, to ->
        Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        Unit
    },
) {
    companion object { private val lock = Any() }
    fun append(value: TimingFailureEvidence) = locked {
        val bytes = TimingFailureJournalCodec.encode(timingFailureJournalAppend(readUnlocked(), value))
        val temporary = File.createTempFile(".timing-failure-", ".tmp", checkNotNull(file.parentFile))
        try {
            FileOutputStream(temporary).use { output -> output.write(bytes); output.fd.sync() }
            checkSafe(file)
            replace(temporary, file)
        } finally { check(!temporary.exists() || temporary.delete()) }
    }

    fun read(): List<TimingFailureEvidence> = locked { readUnlocked() }
    private fun readUnlocked(): List<TimingFailureEvidence> {
        checkSafe(file)
        if (!file.exists()) return emptyList()
        check(file.isFile)
        if (file.length() > TimingFailureJournalCodec.MAX_BYTES)
            throw TimingFailureJournalException(TimingFailureJournalFailure.INVALID_RECORD)
        return file.inputStream().use { input ->
            val bytes = ByteArrayOutputStream()
            val buffer = ByteArray(4096)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                if (bytes.size() + count > TimingFailureJournalCodec.MAX_BYTES)
                    throw TimingFailureJournalException(TimingFailureJournalFailure.INVALID_RECORD)
                bytes.write(buffer, 0, count)
            }
            TimingFailureJournalCodec.decode(bytes.toByteArray())
        }
    }
    private fun checkSafe(target: File) {
        val parent = checkNotNull(target.parentFile)
        check(parent.isDirectory && !Files.isSymbolicLink(parent.toPath()) && !Files.isSymbolicLink(target.toPath()))
    }
    private fun <T> locked(action: () -> T): T = try {
        synchronized(lock) {
            checkSafe(file)
            val sidecar = File(file.parentFile, "${file.name}.lock")
            checkSafe(sidecar)
            FileChannel.open(sidecar.toPath(), StandardOpenOption.CREATE, StandardOpenOption.WRITE).use { channel ->
                channel.lock().use { action() }
            }
        }
    } catch (error: TimingFailureJournalException) { throw error }
    catch (_: Exception) { throw TimingFailureJournalException(TimingFailureJournalFailure.STORAGE) }
}
