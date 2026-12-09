package net.fstab.tachiai.provider.twitch

import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.twitchLiveTargetOffsetMs
import net.fstab.tachiai.core.twitchLowLatencyPlaylist as coreLowLatencyPlaylist

// Twitch live low latency, approved by the user on 2026-11-22. The shared
// core holds the rule (#1372): trailing `#EXT-X-TWITCH-PREFETCH` hints become
// ordinary segments with the last segment's duration, so Media3 plays them.

// The player holds itself this far behind the live edge, instead of Media3's
// default of three target durations (18 s for Twitch's 6 s target).
internal val TWITCH_LIVE_TARGET_OFFSET_MS: Long = twitchLiveTargetOffsetMs()

// Unexpected shapes, and text the core cannot read (an unpaired surrogate),
// leave the playlist unchanged rather than guessing.
internal fun twitchLowLatencyPlaylist(text: String): String =
    try { coreLowLatencyPlaylist(text) } catch (_: CharacterCodingException) { text }
