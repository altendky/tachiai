package net.fstab.tachiai.platform.media

import java.util.Base64
import java.util.UUID
import net.fstab.tachiai.core.ClearKeyKidMatch
import net.fstab.tachiai.core.ClearKeyRequestShape
import net.fstab.tachiai.core.ClearKeySessionType
import net.fstab.tachiai.core.clearKeyLimits
import net.fstab.tachiai.core.clearKeyRequest
import net.fstab.tachiai.core.revealClearKeyLicense

internal enum class RequestProbeOutcome {
    REQUEST_PREPARED, CANCELLED, CDM_UNSUPPORTED, NOT_PROVISIONED,
    SESSION_FAILED, REQUEST_FAILED, CLEANUP_FAILED,
    INITIALIZATION_REJECTED, CDM_STATE_REJECTED, REQUEST_METADATA_UNAVAILABLE,
}
internal enum class RequestShape { STANDARD_KIDS_JSON, EMPTY, OTHER, OVERSIZED }
internal enum class RequestSessionType { TEMPORARY, ABSENT, UNAVAILABLE }
internal enum class RequestKind { INITIAL, RENEWAL, RELEASE, NONE, UPDATE, OTHER }
internal enum class RequestDestination { EMPTY, PRESENT }
internal enum class RequestKidMatch { SAME_SET, DIFFERENT_SET, UNAVAILABLE }

// Only closed metadata may cross the platform boundary. No challenge, IDs or URL.
internal data class RequestMetadata(
    val shape: RequestShape,
    val bytes: Int,
    val kidCount: Int = 0,
    val sessionType: RequestSessionType = RequestSessionType.UNAVAILABLE,
    val kidMatch: RequestKidMatch = RequestKidMatch.UNAVAILABLE,
    val kind: RequestKind = RequestKind.OTHER,
    val destination: RequestDestination = RequestDestination.EMPTY,
)
internal data class RequestProbeResult(val outcome: RequestProbeOutcome, val metadata: RequestMetadata? = null)

// The shared core's Clear Key size bounds (#1497): a challenge, and a helper's
// answer or the licence a CDM receives.
internal val CLEAR_KEY_LIMITS = clearKeyLimits()

// The shared core's Clear Key challenge rule (#1373): only the small,
// standard request grammar is recognized. Nonstandard payloads remain OTHER;
// no generic JSON dump or error text fallback.
internal fun clearKeyRequestMetadata(data: ByteArray, expectedKids: List<UUID>): RequestMetadata {
    val request = clearKeyRequest(Base64.getEncoder().encodeToString(data), expectedKids.map(UUID::toString))
    return RequestMetadata(
        when (request.shape) {
            ClearKeyRequestShape.STANDARD_KIDS_JSON -> RequestShape.STANDARD_KIDS_JSON
            ClearKeyRequestShape.EMPTY -> RequestShape.EMPTY
            ClearKeyRequestShape.OTHER -> RequestShape.OTHER
            ClearKeyRequestShape.OVERSIZED -> RequestShape.OVERSIZED
        },
        request.bytes,
        request.kidCount,
        when (request.sessionType) {
            ClearKeySessionType.TEMPORARY -> RequestSessionType.TEMPORARY
            ClearKeySessionType.ABSENT -> RequestSessionType.ABSENT
            ClearKeySessionType.UNAVAILABLE -> RequestSessionType.UNAVAILABLE
        },
        when (request.kidMatch) {
            ClearKeyKidMatch.SAME_SET -> RequestKidMatch.SAME_SET
            ClearKeyKidMatch.DIFFERENT_SET -> RequestKidMatch.DIFFERENT_SET
            ClearKeyKidMatch.UNAVAILABLE -> RequestKidMatch.UNAVAILABLE
        },
    )
}

// The page or isolate normalized the licence helper's answer; it must be
// exactly the shared core's standard Clear Key licence for this challenge
// (#1373). Kept in memory only, for the same fresh CDM.
internal fun standardClearKeyLicense(response: ByteArray, challenge: ByteArray): Boolean {
    val encoder = Base64.getEncoder()
    val licence = revealClearKeyLicense(encoder.encodeToString(response), encoder.encodeToString(challenge)) ?: return false
    val bytes = licence.toByteArray(Charsets.UTF_8)
    return try { bytes.contentEquals(response) } finally { bytes.fill(0) }
}

internal class RequestProbeUnavailable(val outcome: RequestProbeOutcome) : Exception()

// No license/provisioning transport or response operation exists on this interface.
internal interface RequestOnlyCdm : AutoCloseable {
    fun openSession()
    fun describeRequest(initialization: ByteArray, expectedKids: List<UUID>): RequestMetadata
    fun closeSession()
}

internal fun prepareRequestOnly(
    initialization: ByteArray,
    kids: List<UUID>,
    canRun: () -> Boolean,
    create: () -> RequestOnlyCdm,
): RequestProbeResult {
    var cdm: RequestOnlyCdm? = null
    var opened = false
    var stage = RequestProbeOutcome.CDM_UNSUPPORTED
    var result = RequestProbeResult(RequestProbeOutcome.CANCELLED)
    var cleanupFailed = false
    try {
        if (canRun()) {
            cdm = create()
            stage = RequestProbeOutcome.SESSION_FAILED
            if (canRun()) {
                cdm.openSession()
                opened = true
                stage = RequestProbeOutcome.REQUEST_FAILED
                if (canRun()) {
                    val metadata = cdm.describeRequest(initialization, kids)
                    if (canRun()) result = RequestProbeResult(RequestProbeOutcome.REQUEST_PREPARED, metadata)
                }
            }
        }
    } catch (failure: RequestProbeUnavailable) {
        result = RequestProbeResult(failure.outcome)
    } catch (_: Exception) {
        result = RequestProbeResult(if (canRun()) stage else RequestProbeOutcome.CANCELLED)
    } finally {
        if (opened) try { cdm?.closeSession() } catch (_: Exception) { cleanupFailed = true }
        try { cdm?.close() } catch (_: Exception) { cleanupFailed = true }
        initialization.fill(0)
    }
    return when {
        !canRun() -> RequestProbeResult(RequestProbeOutcome.CANCELLED)
        cleanupFailed -> RequestProbeResult(RequestProbeOutcome.CLEANUP_FAILED)
        else -> result
    }
}
