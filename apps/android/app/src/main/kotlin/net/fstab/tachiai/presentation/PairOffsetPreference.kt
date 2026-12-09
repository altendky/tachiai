package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PairFeedIdentity
import net.fstab.tachiai.core.PairOffsetCorrespondence as CoreCorrespondence
import net.fstab.tachiai.core.PairOffsetPreference as CorePreference
import net.fstab.tachiai.core.pairOffsetIdentity
import net.fstab.tachiai.core.pairOffsetOrient
import net.fstab.tachiai.core.pairOffsetOrientOffset
import net.fstab.tachiai.core.timingConstants
import net.fstab.tachiai.core.validPairOffsetKey as coreValidPairOffsetKey
import net.fstab.tachiai.platform.media.NativeTimelineEvidence
import net.fstab.tachiai.platform.media.core
import net.fstab.tachiai.platform.media.native

// A bounded user preference, not a measured synchronization result. One day
// covers live latency/replay alignment without admitting arbitrary Long values.
internal val MAX_PAIR_OFFSET_MS: Long = timingConstants().maxPairOffsetMs
internal data class PairOffsetCorrespondence(val aMs: Long, val bMs: Long,
    val aLive: Boolean, val bLive: Boolean, val aTimeline: NativeTimelineEvidence?,
    val bTimeline: NativeTimelineEvidence?, val residualMs: Long = 0L) {
    init {
        require(aMs >= 0 && bMs >= 0)
        require(residualMs in -MAX_PAIR_OFFSET_MS..MAX_PAIR_OFFSET_MS)
    }
    override fun toString() = "PairOffsetCorrespondence(clocks=redacted, aLive=$aLive, bLive=$bLive, residualMs=$residualMs)"
}

internal data class PairOffsetPreference(val offsetMs: Long, val enabled: Boolean,
    val correspondence: PairOffsetCorrespondence? = null) {
    init { require(offsetMs in -MAX_PAIR_OFFSET_MS..MAX_PAIR_OFFSET_MS) }
}

internal fun PairOffsetCorrespondence.core() =
    CoreCorrespondence(aMs, bMs, aLive, bLive, aTimeline?.core(), bTimeline?.core(), residualMs)
internal fun CoreCorrespondence.native() =
    PairOffsetCorrespondence(aMs, bMs, aLive, bLive, aTimeline?.native(), bTimeline?.native(), residualMs)
internal fun PairOffsetPreference.core() = CorePreference(offsetMs, enabled, correspondence?.core())
internal fun CorePreference.native() = PairOffsetPreference(offsetMs, enabled, correspondence?.native())

internal fun validPairOffsetKey(key: String) = coreValidPairOffsetKey(key)

// Contains only a hash and orientation. Titles, local item UUIDs, routes,
// authorization and signed sources never contribute to this durable identity.
// The identity and orientation rules are the shared core's (#991).
internal class PairOffsetIdentity private constructor(val key: String, private val reversed: Boolean) {
    fun toCanonical(offsetMs: Long): Long? = pairOffsetOrientOffset(offsetMs, reversed)
    fun toDisplay(offsetMs: Long): Long? = pairOffsetOrientOffset(offsetMs, reversed)
    fun toCanonical(preference: PairOffsetPreference): PairOffsetPreference? = orient(preference)
    fun toDisplay(preference: PairOffsetPreference): PairOffsetPreference? = orient(preference)
    private fun orient(value: PairOffsetPreference): PairOffsetPreference? = pairOffsetOrient(value.core(), reversed)?.native()

    companion object {
        fun forSelection(selection: ConfiguredPlaybackSelection): PairOffsetIdentity {
            require(selection.isPair) { "Pair offsets require both selected feeds" }
            fun feed(value: ConfiguredPlaybackFeed) =
                PairFeedIdentity(value.instanceId, value.resource.coreIdentity(), value.kind.core())
            // Identical sources cannot reveal an assignment reversal; they keep
            // deterministic A/B slot orientation (+1).
            val identity = pairOffsetIdentity(feed(checkNotNull(selection.a)), feed(checkNotNull(selection.b)))
            return PairOffsetIdentity(identity.digest, identity.reversed)
        }
    }
}
