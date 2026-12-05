package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.QualityCodec
import net.fstab.tachiai.core.QualityControl
import net.fstab.tachiai.core.QualityKind
import net.fstab.tachiai.core.QualityOutcome
import net.fstab.tachiai.core.QualityRequest
import net.fstab.tachiai.core.QualityTrack

// The shared core's quality records (#991), which decide and word a feed's
// quality; these types stay the player's and the store's.
internal fun NativeQualityKind.toCore() = when (this) {
    NativeQualityKind.VIDEO -> QualityKind.VIDEO
    NativeQualityKind.AUDIO -> QualityKind.AUDIO
}

private fun NativeQualityCodec.toCore() = when (this) {
    NativeQualityCodec.AVC -> QualityCodec.AVC
    NativeQualityCodec.HEVC -> QualityCodec.HEVC
    NativeQualityCodec.AV1 -> QualityCodec.AV1
    NativeQualityCodec.VP8 -> QualityCodec.VP8
    NativeQualityCodec.VP9 -> QualityCodec.VP9
    NativeQualityCodec.AAC -> QualityCodec.AAC
    NativeQualityCodec.OPUS -> QualityCodec.OPUS
    NativeQualityCodec.VORBIS -> QualityCodec.VORBIS
    NativeQualityCodec.AC3 -> QualityCodec.AC3
    NativeQualityCodec.EAC3 -> QualityCodec.EAC3
    NativeQualityCodec.MP3 -> QualityCodec.MP3
    NativeQualityCodec.OTHER -> QualityCodec.OTHER
}

private fun QualityCodec.toNative() = when (this) {
    QualityCodec.AVC -> NativeQualityCodec.AVC
    QualityCodec.HEVC -> NativeQualityCodec.HEVC
    QualityCodec.AV1 -> NativeQualityCodec.AV1
    QualityCodec.VP8 -> NativeQualityCodec.VP8
    QualityCodec.VP9 -> NativeQualityCodec.VP9
    QualityCodec.AAC -> NativeQualityCodec.AAC
    QualityCodec.OPUS -> NativeQualityCodec.OPUS
    QualityCodec.VORBIS -> NativeQualityCodec.VORBIS
    QualityCodec.AC3 -> NativeQualityCodec.AC3
    QualityCodec.EAC3 -> NativeQualityCodec.EAC3
    QualityCodec.MP3 -> NativeQualityCodec.MP3
    QualityCodec.OTHER -> NativeQualityCodec.OTHER
}

internal fun NativeQualityTrack.toCore() = QualityTrack(kind.toCore(), codec.toCore(), bitrateBps?.toLong(),
    width?.toLong(), height?.toLong(), channelCount?.toLong(), sampleRateHz?.toLong())

internal fun QualityTrack.toNative() = NativeQualityTrack(
    if (kind == QualityKind.VIDEO) NativeQualityKind.VIDEO else NativeQualityKind.AUDIO, codec.toNative(),
    bitrateBps?.toInt(), width?.toInt(), height?.toInt(), channelCount?.toInt(), sampleRateHz?.toInt())

internal fun NativeQualityRequest.toCore() = QualityRequest(track?.toCore())

internal fun NativeQualityOutcome.toCore() = when (this) {
    NativeQualityOutcome.AUTO -> QualityOutcome.AUTO
    NativeQualityOutcome.PENDING -> QualityOutcome.PENDING
    NativeQualityOutcome.REQUESTED -> QualityOutcome.REQUESTED
    NativeQualityOutcome.UNAVAILABLE -> QualityOutcome.UNAVAILABLE
}

internal fun QualityOutcome.toNative() = when (this) {
    QualityOutcome.AUTO -> NativeQualityOutcome.AUTO
    QualityOutcome.PENDING -> NativeQualityOutcome.PENDING
    QualityOutcome.REQUESTED -> NativeQualityOutcome.REQUESTED
    QualityOutcome.UNAVAILABLE -> NativeQualityOutcome.UNAVAILABLE
}

internal fun NativeQualityControl.toCore(kind: NativeQualityKind) = QualityControl(kind.toCore(), requested.toCore(),
    outcome.toCore(), options.mapNotNull { it.track?.toCore() }, omitted)
