package net.fstab.tachiai.presentation

internal enum class PrototypeService {
    ABEMA, TWITCH;

    // The model's service title (#1496).
    val title: String get() = checkNotNull(net.fstab.tachiai.model.serviceTitle(model()))
}
internal enum class PrototypePlaybackKind { LIVE, REPLAY }

// A small initial catalogue, not a restriction that a service has one channel.
// Public identities only; provider adapters own resolution and authenticated data.
internal enum class PrototypeSource(
    val service: PrototypeService,
    val kind: PrototypePlaybackKind,
    val title: String,
    val resourceId: String? = null,
) {
    ABEMA_LIVE(PrototypeService.ABEMA, PrototypePlaybackKind.LIVE, "ABEMA · News · Live"),
    ABEMA_REPLAY(PrototypeService.ABEMA, PrototypePlaybackKind.REPLAY, "ABEMA · Sumo · Replay"),
    TWITCH_LIVE(PrototypeService.TWITCH, PrototypePlaybackKind.LIVE, "Twitch · Izgonnabemei · Live", "izgonnabemei"),
    TWITCH_CHILLHOP_LIVE(PrototypeService.TWITCH, PrototypePlaybackKind.LIVE, "Twitch · Chillhop Radio · Live", "chillhopradio"),
    TWITCH_VIRTUAL_JAPAN_LIVE(PrototypeService.TWITCH, PrototypePlaybackKind.LIVE, "Twitch · Virtual Japan · Live", "virtualjapan"),
    TWITCH_REPLAY(PrototypeService.TWITCH, PrototypePlaybackKind.REPLAY, "Twitch · Rocket League · Replay", "2080217716")
}

internal enum class PrototypeSlot { A, B }
