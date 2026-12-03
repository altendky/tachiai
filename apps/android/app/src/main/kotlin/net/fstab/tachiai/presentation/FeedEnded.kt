package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.FeedPlaybackKind
import net.fstab.tachiai.core.feedEndedReason
import net.fstab.tachiai.platform.media.NativeTimingSnapshot

// A prepared feed has ended when its own player reports the end of its media
// (#553): a replay's last segment, or a live stream the provider closed. It is
// a player fact, never elapsed time. Advertisements are never a feed's end.
internal fun endedFeedFailure(snapshot: NativeTimingSnapshot?, kind: PrototypePlaybackKind?): PrototypeFeedFailure? =
    feedEndedReason(snapshot?.state == 4 /* Player.STATE_ENDED */, snapshot?.playingAd == true,
        kind?.let { if (it == PrototypePlaybackKind.LIVE) FeedPlaybackKind.LIVE else FeedPlaybackKind.REPLAY })
        ?.let { PrototypeFeedFailure(it.toPrototype()) }
