package net.fstab.tachiai.platform.diagnostics

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.util.Collections
import net.fstab.tachiai.core.HealthJournalException
import net.fstab.tachiai.core.playbackHealthJournalAppend
import net.fstab.tachiai.core.playbackHealthJournalDecode
import net.fstab.tachiai.core.playbackHealthJournalEncode
import net.fstab.tachiai.core.playbackHealthJournalLimits

// The journal's records, bounds and text are the shared core's (#1380):
// closed immutable groups only, with no URI, host, provider/account identity,
// exception, format metadata, absolute content clock or freeform text field.
// Window-relative positions may legitimately be negative. Ages and decoder
// counters are scalar observations, never provider/native clock timestamps.
// The core refuses a record whose counts, ages or timestamp are negative, or
// whose player state or suppression reason is out of range.
internal typealias PlaybackHealthSlot = net.fstab.tachiai.core.PlaybackHealthSlot
internal typealias PlaybackHealthReason = net.fstab.tachiai.core.PlaybackHealthReason
internal typealias PlaybackHealthIntent = net.fstab.tachiai.core.PlaybackHealthIntent
internal typealias PlaybackHealthPlayer = net.fstab.tachiai.core.PlaybackHealthPlayer
internal typealias PlaybackHealthTransport = net.fstab.tachiai.core.PlaybackHealthTransport
internal typealias PlaybackHealthRecord = net.fstab.tachiai.core.PlaybackHealthRecord

internal enum class PlaybackHealthJournalFailure { INVALID_RECORD, STORAGE }
internal class PlaybackHealthJournalException(val failure: PlaybackHealthJournalFailure) : Exception(failure.name)

internal object PlaybackHealthJournalCodec {
    private val limits = playbackHealthJournalLimits()
    val HEADER: String = limits.header
    val MAX_RECORDS: Int = limits.records
    val MAX_BYTES: Int = limits.bytes

    // An invalid record or too many is a caller error, as before.
    fun encode(records: List<PlaybackHealthRecord>): ByteArray = try {
        playbackHealthJournalEncode(records).toByteArray(Charsets.US_ASCII)
    } catch (_: HealthJournalException) { throw IllegalArgumentException("Invalid playback health record") }

    // Bytes as Latin-1 characters, so any byte outside printable ASCII
    // reaches the core and is refused there.
    fun decode(bytes: ByteArray): List<PlaybackHealthRecord> = try {
        if (bytes.size > MAX_BYTES) throw PlaybackHealthJournalException(PlaybackHealthJournalFailure.INVALID_RECORD)
        Collections.unmodifiableList(playbackHealthJournalDecode(bytes.toString(Charsets.ISO_8859_1)))
    } catch (_: HealthJournalException) { throw PlaybackHealthJournalException(PlaybackHealthJournalFailure.INVALID_RECORD) }
}

// Worker-only bounded append/read. A stable sidecar owns the entire read/trim/
// atomic-replace transaction. Corrupt or unsafe paths are never reset.
internal class PlaybackHealthJournal(private val file: File,
    private val replace: (File, File) -> Unit = { from, to ->
        Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        Unit
    },
) {
    companion object { private val lock = Any() }
    fun append(value: PlaybackHealthRecord) = locked {
        val bytes = PlaybackHealthJournalCodec.encode(playbackHealthJournalAppend(readUnlocked(), value))
        val temporary = File.createTempFile(".playback-health-", ".tmp", checkNotNull(file.parentFile))
        try {
            FileOutputStream(temporary).use { output -> output.write(bytes); output.fd.sync() }
            checkSafe(file)
            replace(temporary, file)
        } finally { check(!temporary.exists() || temporary.delete()) }
    }

    fun read(): List<PlaybackHealthRecord> = locked { readUnlocked() }
    private fun readUnlocked(): List<PlaybackHealthRecord> {
        checkSafe(file)
        if (!file.exists()) return emptyList()
        check(file.isFile)
        if (file.length() > PlaybackHealthJournalCodec.MAX_BYTES)
            throw PlaybackHealthJournalException(PlaybackHealthJournalFailure.INVALID_RECORD)
        return file.inputStream().use { input ->
            val bytes = ByteArrayOutputStream()
            val buffer = ByteArray(4096)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                if (bytes.size() + count > PlaybackHealthJournalCodec.MAX_BYTES)
                    throw PlaybackHealthJournalException(PlaybackHealthJournalFailure.INVALID_RECORD)
                bytes.write(buffer, 0, count)
            }
            PlaybackHealthJournalCodec.decode(bytes.toByteArray())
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
    } catch (error: PlaybackHealthJournalException) { throw error }
    catch (_: Exception) { throw PlaybackHealthJournalException(PlaybackHealthJournalFailure.STORAGE) }
}
