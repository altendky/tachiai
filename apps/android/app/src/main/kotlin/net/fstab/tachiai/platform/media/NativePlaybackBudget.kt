package net.fstab.tachiai.platform.media

import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import net.fstab.tachiai.core.HlsPlaylistAdmission
import net.fstab.tachiai.core.hlsPlaylistAdmission
import net.fstab.tachiai.core.nativePlayerTuning

internal enum class NativeMediaEvent {
    MANIFEST_BYTES, PLAYLIST_PARSED, MEDIA_BYTES, HTTP_REJECTED, RANGE_NOT_HONORED, SOURCE_NOT_ALLOWLISTED, REQUEST_FAILED, REQUEST_CANCELLED,
    REQUEST_SETUP_FAILED, CONNECTION_OPEN_FAILED, RESPONSE_OPEN_FAILED, RESPONSE_POLICY_FAILED, INPUT_OPEN_FAILED,
    ENCRYPTION_UNSUPPORTED, PLAYLIST_UNSUPPORTED, LIMIT_REACHED, BUFFERING, READY, PLAYING, PAUSED,
    VIDEO_FRAME, ENDED, PLAYER_FAILED, STOPPED,
}

// A media budget, not an OAuth/token expiry promise. No credential held here.
internal class NativePlaybackBudget private constructor(
    private val canContinue: () -> Boolean,
    private val clockMs: () -> Long,
    private val duration: Long?,
) {
    // Historical probes and tests explicitly retain their finite observation window.
    constructor(remainingRetentionMs: Long, canContinue: () -> Boolean,
        clockMs: () -> Long = { System.nanoTime() / 1_000_000 }, maximumDurationMs: Long = TUNING.budgetDefaultMs) :
        this(canContinue, clockMs, minOf(maximumDurationMs, maxOf(0L, remainingRetentionMs))) {
        require(maximumDurationMs in 1..TUNING.budgetMaxMs)
    }
    companion object {
        fun continuous(canContinue: () -> Boolean,
            clockMs: () -> Long = { System.nanoTime() / 1_000_000 }): NativePlaybackBudget =
            NativePlaybackBudget(canContinue, clockMs, null)
    }
    val isTimeBounded get() = duration != null
    private val started = clockMs()
    private val stopped = AtomicBoolean(false)
    val active: Boolean get() = !stopped.get() && canContinue() &&
        clockMs() >= started && (duration == null || clockMs() - started < duration)
    // Continuous ownership has no elapsed-time deadline. Do not add this sentinel
    // to a clock or schedule a Handler task with it; use deadlineAt/isTimeBounded.
    val remainingMs: Long get() {
        val now = clockMs()
        if (stopped.get() || !canContinue() || now < started) return 0
        return duration?.let { (it - (now - started)).coerceAtLeast(0) } ?: Long.MAX_VALUE
    }
    fun deadlineAt(nowMs: Long): Long {
        require(nowMs >= 0)
        val remaining = remainingMs
        return if (remaining > Long.MAX_VALUE - nowMs) Long.MAX_VALUE else nowMs + remaining
    }
    // Temporary request groups own their child, not the shared presentation.
    // Parent invalidation/expiry still gates it; creating a child never renews time.
    fun child(): NativePlaybackBudget = if (isTimeBounded)
        NativePlaybackBudget(remainingMs, { active }, clockMs, maximumDurationMs = TUNING.budgetMaxMs)
        else continuous({ active }, clockMs)
    fun stop() { stopped.set(true) }
    fun check() { if (!active) throw IOException("Playback budget ended") }
}

// The shared core's fixed player tuning (#1375).
internal val TUNING = nativePlayerTuning()

// Equal minimum and maximum keep loading continuously; see the core's
// NativePlayerTuning.
@androidx.media3.common.util.UnstableApi
internal fun nativeLoadControl(): androidx.media3.exoplayer.DefaultLoadControl =
    androidx.media3.exoplayer.DefaultLoadControl.Builder().setBufferDurationsMs(TUNING.bufferMinMs, TUNING.bufferMaxMs,
        TUNING.bufferForPlaybackMs, TUNING.bufferForPlaybackAfterRebufferMs).build()

// The shared core's playlist admission (#1497): a playlist starting
// #EXTM3U that asks for no key but METHOD=NONE.
internal fun unencryptedHls(text: String): Boolean = hlsPlaylistAdmission(text) == HlsPlaylistAdmission.ACCEPTED

// One playlist as received, through each step before the player may request
// what it names: admitted, shown to the provider (onPlaylist, #1658),
// rewritten, then parsed. Its text is never reported.
internal fun <T> admittedPlaylist(text: String, report: (NativeMediaEvent) -> Unit, onPlaylist: (String) -> Unit,
    rewrite: (String) -> String, parse: (String) -> T): T {
    when (hlsPlaylistAdmission(text)) {
        HlsPlaylistAdmission.ACCEPTED -> Unit
        HlsPlaylistAdmission.NOT_PLAYLIST -> {
            report(NativeMediaEvent.PLAYLIST_UNSUPPORTED)
            throw IOException()
        }
        HlsPlaylistAdmission.ENCRYPTED -> {
            report(NativeMediaEvent.ENCRYPTION_UNSUPPORTED)
            throw IOException()
        }
    }
    onPlaylist(text)
    val rewritten = rewrite(text)
    if (rewritten !== text && (rewritten.length > TUNING.playlistMaxChars || !unencryptedHls(rewritten))) {
        report(NativeMediaEvent.PLAYLIST_UNSUPPORTED)
        throw IOException()
    }
    return parse(rewritten)
}
