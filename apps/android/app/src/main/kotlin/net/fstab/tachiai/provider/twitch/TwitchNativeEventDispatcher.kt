package net.fstab.tachiai.provider.twitch

import net.fstab.tachiai.core.MediaAttemptOutcome
import net.fstab.tachiai.platform.media.NativeMediaEvent
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.PrototypeFeedFailure
import net.fstab.tachiai.presentation.failureHttpStatus
import net.fstab.tachiai.presentation.feedReason
import net.fstab.tachiai.presentation.providerMedia

// BoundedMediaRequests already deduplicates byte events per player. They carry
// no Twitch UI work; keep the actual transfer/read-cost observers at the source.
internal class TwitchNativeEventDispatcher(
    private val log: (NativeMediaEvent, Int) -> Unit,
    private val remember: (PrototypeFeedFailure) -> Unit,
    private val post: (() -> Unit) -> Unit,
    private val current: () -> Boolean,
    private val deliver: (NativeMediaEvent, Int) -> Unit,
    private val rememberTerminal: (PrototypeFeedFailure) -> Unit = remember,
    private val rememberGaveUp: (MediaAttemptOutcome) -> Unit = {},
) {
    // The core's retry rule gave up on a media request (#1346), just before
    // the player's PLAYER_FAILED.
    fun mediaGaveUp(outcome: MediaAttemptOutcome) = rememberGaveUp(outcome)

    fun dispatch(event: NativeMediaEvent, code: Int) {
        if (event == NativeMediaEvent.MANIFEST_BYTES || event == NativeMediaEvent.MEDIA_BYTES) return
        // Media3 interrupts an old loader when a seek supersedes its request.
        // That request refuses locally; the shared session remains usable.
        if (event == NativeMediaEvent.REQUEST_FAILED && Thread.currentThread().isInterrupted) return
        log(event, code)
        // The reason is the shared core's (#991).
        val reason: PrototypeFailureReason? = event.providerMedia()?.feedReason(code)
        if (reason != null) {
            val value = PrototypeFeedFailure(reason,
                httpStatus = reason.failureHttpStatus(code),
                playerCode = if (event == NativeMediaEvent.PLAYER_FAILED) code.takeIf { it in 1000..9999 } else null)
            if (event == NativeMediaEvent.PLAYER_FAILED || event == NativeMediaEvent.LIMIT_REACHED)
                rememberTerminal(value) else remember(value)
        }
        when (event) {
            NativeMediaEvent.READY, NativeMediaEvent.VIDEO_FRAME, NativeMediaEvent.PLAYER_FAILED,
            NativeMediaEvent.LIMIT_REACHED, NativeMediaEvent.STOPPED -> post { if (current()) deliver(event, code) }
            else -> Unit
        }
    }
}
