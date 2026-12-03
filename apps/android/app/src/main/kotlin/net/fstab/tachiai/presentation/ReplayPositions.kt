package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.CatalogIdentity
import net.fstab.tachiai.core.PlaybackItem
import net.fstab.tachiai.core.PlaybackKind
import net.fstab.tachiai.core.ReplayPositionSaverEvent
import net.fstab.tachiai.core.ReplayResumeNotice
import net.fstab.tachiai.core.SideResumed
import net.fstab.tachiai.core.StartOverNotice
import net.fstab.tachiai.core.StoredPosition
import net.fstab.tachiai.core.pairOffsetRestoresAfterResume as corePairOffsetRestoresAfterResume
import net.fstab.tachiai.core.pairOffsetResumeBaselineMs as corePairOffsetResumeBaselineMs
import net.fstab.tachiai.core.rememberedReplayPositionMs as coreRememberedReplayPositionMs
import net.fstab.tachiai.core.replayPositionKey as coreReplayPositionKey
import net.fstab.tachiai.core.replayPositionKeys as coreReplayPositionKeys
import net.fstab.tachiai.core.replayPositionSaverApply
import net.fstab.tachiai.core.replayPositionSaverStart
import net.fstab.tachiai.core.replayResumeNotice as coreReplayResumeNotice
import net.fstab.tachiai.core.replayResumeTargetMs as coreReplayResumeTargetMs
import net.fstab.tachiai.core.startOverMovesOnlyReplays as coreStartOverMovesOnlyReplays
import net.fstab.tachiai.core.startOverNotice as coreStartOverNotice
import net.fstab.tachiai.core.validReplayPositionKey as coreValidReplayPositionKey
import net.fstab.tachiai.platform.media.NativeMixedSide
import net.fstab.tachiai.platform.media.NativePairSkipPlan
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.core
import net.fstab.tachiai.provider.catalog.CatalogResource

// Remembered replay positions (#655 part 2). Each replay or on-demand item's
// position is kept locally and resumed the next time it is opened. There is no
// finished threshold and no expiry: the most recently saved items are kept.
// The rules are the shared core's (#991); this file adapts Android's types.
internal const val MAX_REPLAY_POSITION_RECORDS = 200
// Bounds a stored value; real replays are hours long.
internal const val MAX_REPLAY_POSITION_MS = 7L * 24 * 60 * 60 * 1_000
internal const val REPLAY_POSITION_SAVE_INTERVAL_MS = 10_000L

internal fun validReplayPositionKey(key: String) = coreValidReplayPositionKey(key)

// Only a hash of the item's public catalog identity (an ABEMA slot or episode,
// a Twitch video). Titles, provider instances, accounts,
// routes and signed sources never contribute, so two accounts share an item.
internal fun replayPositionKey(resource: CatalogResource): String = coreReplayPositionKey(resource.coreIdentity())

internal fun CatalogResource.coreIdentity() = CatalogIdentity(providerId.value, kind, identity, intent.name)

internal fun PrototypePlaybackKind.core(): PlaybackKind = when (this) {
    PrototypePlaybackKind.LIVE -> PlaybackKind.LIVE
    PrototypePlaybackKind.REPLAY -> PlaybackKind.REPLAY
}

// Each replay feed remembers its own position, alone, paired with another
// replay or paired with a live feed (user, 2026-12-02). A live feed is never
// remembered; it plays live.
internal fun replayPositionKeys(selection: ConfiguredPlaybackSelection): List<String?> =
    coreReplayPositionKeys(selection.slots.map { feed -> feed?.let { PlaybackItem(it.kind.core(), it.resource.coreIdentity()) } })

// A retry resumes this session's last position. Otherwise a feed that has not
// prepared yet in this session resumes its saved position.
internal fun replayResumeTargetMs(retrying: Boolean, retryPositionMs: Long?, savedPositionMs: Long?): Long? =
    coreReplayResumeTargetMs(retrying, retryPositionMs, savedPositionMs)

// A ready replay's position outside an advertisement; nothing else is remembered.
internal fun rememberedReplayPositionMs(snapshot: NativeTimingSnapshot?): Long? =
    coreRememberedReplayPositionMs(snapshot?.core())

// A saved pair offset is relative to both feeds at their default starts (the
// start of a replay, the live position of a live feed). When this session
// resumed a feed, the first prepared pair already holds that displacement, so
// it starts as the applied offset (A relative to B): the saved offset then
// restores only the remaining difference instead of being added again. Null
// when it is outside the supported offset range.
internal fun pairOffsetResumeBaselineMs(resumed: Boolean, a: NativeTimingSnapshot?, b: NativeTimingSnapshot?): Long? =
    corePairOffsetResumeBaselineMs(resumed, a?.core(), b?.core())

// Whether a saved pair offset is restored at startup after this session
// resumed a feed. A replay paired with a live feed keeps its resumed position
// (user, 2026-12-02): restoring the offset there would move the replay away
// from it, since the live feed plays live. The saved offset is kept, not
// applied, and an explicit Timing change or toggle applies it as usual. A
// pair of replays restores only the remaining difference.
internal fun pairOffsetRestoresAfterResume(resumed: Boolean, selection: ConfiguredPlaybackSelection?): Boolean =
    corePairOffsetRestoresAfterResume(resumed, selection?.feeds?.map { it.kind.core() })

internal data class ReplayResumed(val positionMs: Long, val durationMs: Long)

// "Resumed at 2:14:05." or, in a pair, "Resumed A at 2:14:05, B at 2:14:17."
internal fun replayResumeNotice(resumed: Map<NativeMixedSide, ReplayResumed>, pair: Boolean): String? =
    coreReplayResumeNotice(resumed.map { (side, value) -> SideResumed(side.core(), value.positionMs, value.durationMs) }, pair)
        ?.let(::replayResumeText)

internal fun replayResumeText(notice: ReplayResumeNotice): String {
    val where = if (!notice.named) notice.feeds.first().let { "at ${formatPlaybackTime(it.positionMs, it.durationMs)}" }
        else notice.feeds.joinToString(", ") { "${it.side.name} at ${formatPlaybackTime(it.positionMs, it.durationMs)}" }
    return "Resumed $where. Start over is in ⋯ More."
}

// Start over (in More) moves every feed back by one shared amount, as far as
// the earliest feed's start, so a pair keeps its offset (#655).
internal const val START_OVER_MS = -Long.MAX_VALUE

// In a view pairing a replay with a live feed, Start over moves only the
// replay back to 0:00 and the live feed stays where it is (user, 2026-12-02).
internal fun startOverMovesOnlyReplays(selection: ConfiguredPlaybackSelection?): Boolean =
    coreStartOverMovesOnlyReplays(selection?.feeds?.map { it.kind.core() })

internal fun startOverNotice(plan: NativePairSkipPlan, targetMs: Long?, durationMs: Long, pair: Boolean): String? {
    if (plan.outcome != NativeSeekOutcome.REQUESTED && plan.outcome != NativeSeekOutcome.CLAMPED)
        plan.reason?.let { return "$it; neither feed moved." } // A pair's refusal after holding (#660).
    return coreStartOverNotice(plan.core(), targetMs, durationMs, pair)?.let(::startOverText)
}

internal fun startOverText(notice: StartOverNotice): String = when (notice) {
    is StartOverNotice.StartedOver -> "Started over · ${formatPlaybackPosition(notice.positionMs, notice.durationMs)}"
    is StartOverNotice.Refused -> skipRefusalText(notice.refusal)
}

// Decides when positions are written: every interval while they change, and
// at once when forced (pause, leaving, background). Unchanged positions, such
// as a paused feed's, are not written again.
internal class ReplayPositionSaver(startMs: Long, intervalMs: Long = REPLAY_POSITION_SAVE_INTERVAL_MS) {
    private var state = replayPositionSaverStart(startMs, intervalMs)

    private fun apply(event: ReplayPositionSaverEvent): List<StoredPosition> =
        replayPositionSaverApply(state, listOf(event)).let { state = it.state; it.outcomes.single() }

    private fun Map<String, Long>.stored() = map { (key, value) -> StoredPosition(key, value) }

    // Positions already stored, read when the viewer opened.
    fun seed(positions: Map<String, Long>) { apply(ReplayPositionSaverEvent.Seed(positions.stored())) }

    fun due(nowMs: Long, current: Map<String, Long>, force: Boolean): Map<String, Long> =
        apply(ReplayPositionSaverEvent.Due(nowMs, current.stored(), force)).associateTo(LinkedHashMap()) {
            it.item to it.positionMs
        }

    // Start over and Play again remove the stored position; the next one is written anew.
    fun forget(keys: Set<String>) { apply(ReplayPositionSaverEvent.Forget(keys.toList())) }
}
