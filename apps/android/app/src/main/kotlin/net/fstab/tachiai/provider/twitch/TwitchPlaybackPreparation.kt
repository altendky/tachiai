package net.fstab.tachiai.provider.twitch

import net.fstab.tachiai.core.TwitchPreparationStep

// Provider-owned worker preparation. Presentation receives no credentials.
// resolve/checkStored/close may perform blocking IO and belong on workers.
// The session ends admission synchronously and tracks cancellation/finally work.
internal interface TwitchPlaybackPreparation : AutoCloseable {
    val acceptanceDeadlineMs: Long
    fun canContinue(): Boolean
    fun checkStored(force: Boolean = false): Boolean
    // onStep hears each step the preparation reached and its HTTP status (0: none); a
    // null step is a saved account read that its validation decides.
    fun resolve(replay: Boolean, resource: String, onStep: (TwitchPreparationStep?, Int) -> Unit): TwitchPlaybackSource
}
