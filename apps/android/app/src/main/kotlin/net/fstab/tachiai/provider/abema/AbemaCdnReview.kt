package net.fstab.tachiai.provider.abema

import java.io.File
import java.io.FileOutputStream
import java.io.ByteArrayOutputStream
import java.net.URI
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import net.fstab.tachiai.core.AbemaMediaUrlVerdict
import net.fstab.tachiai.core.abemaCdnReview
import net.fstab.tachiai.core.abemaCdnReviewJournalDecode
import net.fstab.tachiai.core.abemaCdnReviewJournalEncode
import net.fstab.tachiai.core.abemaCdnReviewLimits
import net.fstab.tachiai.core.abemaDeclaredMediaVerdict

// The shared core's review of a playback origin and its journal (#1553).
internal typealias AbemaCdnDecision = net.fstab.tachiai.core.AbemaCdnDecision
internal typealias AbemaCdnRule = net.fstab.tachiai.core.AbemaCdnRule
internal typealias AbemaCdnStage = net.fstab.tachiai.core.AbemaCdnStage
internal typealias AbemaCdnReviewRecord = net.fstab.tachiai.core.AbemaCdnReviewRecord

// User-approved debug-prototype boundary, not a claim of CDN ownership or
// provider permission. One DNS label only; no arbitrary Akamai subdomains.
// The shared core holds the family and the exact approvals (#991, #1553);
// add an exact origin there only after recording the user's decision in
// docs/src/project/media-origin-approvals.md. The journal never grants access.
internal object AbemaCdnApprovalPolicy {
    // Only the origin is kept; the path, query, fragment and user info never
    // leave the core's review. Unsafe/ambiguous authorities cannot be reviewed.
    fun review(uri: URI, stage: AbemaCdnStage, nowMs: Long): AbemaCdnReviewRecord? =
        abemaCdnReview(uri.toString(), stage, nowMs)
}

// A file the selected manifest declares: on the manifest's own CDN host, a
// plain path and no query or fragment. The shared core holds the rule (#991).
internal fun allowsAbemaDeclaredMedia(uri: URI, manifest: URI): Boolean =
    abemaDeclaredMediaVerdict(uri.toString(), manifest.toString()) == AbemaMediaUrlVerdict.ALLOWED

// The same observation, whenever it was first seen.
internal val AbemaCdnReviewRecord.identity: AbemaCdnReviewRecord get() = copy(firstSeenMs = 0)

// The core's journal format (tachiai-abema-cdn-review-v1). A refusal throws.
internal object AbemaCdnReviewCodec {
    private val limits = abemaCdnReviewLimits()
    val MAX_BYTES = limits.maxBytes
    val MAX_RECORDS = limits.maxRecords
    fun encode(records: List<AbemaCdnReviewRecord>): ByteArray =
        checkNotNull(abemaCdnReviewJournalEncode(records)).toByteArray(Charsets.US_ASCII)

    fun decode(bytes: ByteArray): List<AbemaCdnReviewRecord> {
        check(bytes.size <= MAX_BYTES)
        return checkNotNull(abemaCdnReviewJournalDecode(bytes.toString(Charsets.UTF_8)))
    }
}

// App-private, no-backup, bounded evidence. Decisions here cannot change the
// compiled policy. Both duplicate slots synchronize atomic read/merge/write.
// Existing observations are deduplicated in memory: segment numbers/tokens do
// not create disk writes or new rows. No pruning/automatic approvals occur.
internal class AbemaCdnReviewJournal(private val file: File) {
    companion object { private val lock = Any() }
    private val seen = mutableSetOf<AbemaCdnReviewRecord>()

    fun record(value: AbemaCdnReviewRecord) = synchronized(lock) {
        if (value.identity in seen) return@synchronized
        val parent = checkNotNull(file.parentFile)
        check(!Files.isSymbolicLink(file.toPath()) && parent.isDirectory &&
            !Files.isSymbolicLink(parent.toPath()))
        val records = if (file.exists()) {
            check(file.isFile && file.length() <= AbemaCdnReviewCodec.MAX_BYTES)
            file.inputStream().use { input ->
                val bytes = ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    check(bytes.size() + count <= AbemaCdnReviewCodec.MAX_BYTES)
                    bytes.write(buffer, 0, count)
                }
                AbemaCdnReviewCodec.decode(bytes.toByteArray())
            }
        } else emptyList()
        if (records.none { it.identity == value.identity }) {
            val bytes = AbemaCdnReviewCodec.encode(records + value)
            val temporary = File.createTempFile(".cdn-review-", ".tmp", parent)
            try {
                FileOutputStream(temporary).use { output -> output.write(bytes); output.fd.sync() }
                check(!Files.isSymbolicLink(file.toPath()) && !Files.isSymbolicLink(parent.toPath()))
                Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } finally { check(!temporary.exists() || temporary.delete()) }
        }
        seen.add(value.identity)
    }
}
