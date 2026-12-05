package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.qualityRequestText
import net.fstab.tachiai.core.qualityRequestValid
import net.fstab.tachiai.core.render

// A portable preference contains only a closed codec and bounded numeric
// properties, as the shared core validates them (#991). SDK groups, format
// identities and provider metadata stay local.
internal data class NativeQualityRequest(val track: NativeQualityTrack? = null) {
    init { track?.let { require(qualityRequestValid(it.kind.toCore(), toCore())) } }
    val title: String get() = qualityRequestText(toCore()).render()
    companion object { val auto = NativeQualityRequest() }
}

internal data class NativeQualityPreferences(
    val video: NativeQualityRequest = NativeQualityRequest.auto,
    val audio: NativeQualityRequest = NativeQualityRequest.auto,
) {
    init { require(video.track?.kind != NativeQualityKind.AUDIO && audio.track?.kind != NativeQualityKind.VIDEO) }
    fun get(kind: NativeQualityKind) = if (kind == NativeQualityKind.VIDEO) video else audio
    fun with(kind: NativeQualityKind, request: NativeQualityRequest) =
        if (kind == NativeQualityKind.VIDEO) copy(video = request) else copy(audio = request)
}

internal enum class NativeQualityOutcome { AUTO, PENDING, REQUESTED, UNAVAILABLE }
internal data class NativeQualityControl(
    val requested: NativeQualityRequest,
    val outcome: NativeQualityOutcome,
    val options: List<NativeQualityRequest>,
    val omitted: Int = 0,
)
