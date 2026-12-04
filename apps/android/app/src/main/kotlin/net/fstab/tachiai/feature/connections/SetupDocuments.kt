package net.fstab.tachiai.feature.connections

import net.fstab.tachiai.model.AudioCodec
import net.fstab.tachiai.model.AudioRequest
import net.fstab.tachiai.model.Availability
import net.fstab.tachiai.model.ConfiguredStream
import net.fstab.tachiai.model.EpisodeChoice
import net.fstab.tachiai.model.ExtraField
import net.fstab.tachiai.model.FeedChoice
import net.fstab.tachiai.model.LanguageChoice
import net.fstab.tachiai.model.ProviderTextSettings
import net.fstab.tachiai.model.QualityPreference
import net.fstab.tachiai.model.RouteRef
import net.fstab.tachiai.model.Service
import net.fstab.tachiai.model.SourceLanguage
import net.fstab.tachiai.model.VideoCodec
import net.fstab.tachiai.model.VideoRequest
import net.fstab.tachiai.model.ViewerSelection
import net.fstab.tachiai.model.sourceLanguageFromTag
import net.fstab.tachiai.platform.media.NativeQualityCodec
import net.fstab.tachiai.platform.media.NativeQualityKind
import net.fstab.tachiai.platform.media.NativeQualityPreferences
import net.fstab.tachiai.platform.media.NativeQualityRequest
import net.fstab.tachiai.platform.media.NativeQualityTrack
import net.fstab.tachiai.presentation.ConfiguredEpisodeChoice
import net.fstab.tachiai.presentation.ConfiguredFeedAssignments
import net.fstab.tachiai.presentation.ConfiguredFeedChoice
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.ProviderInstance
import net.fstab.tachiai.presentation.ProviderSetup
import net.fstab.tachiai.presentation.ProviderSourceLanguage
import net.fstab.tachiai.presentation.ProviderTextTranslationSettings
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.SourceRouteChoice
import net.fstab.tachiai.presentation.SourceRouteMode
import net.fstab.tachiai.presentation.catalog
import net.fstab.tachiai.presentation.model
import net.fstab.tachiai.provider.catalog.CatalogAvailability
import net.fstab.tachiai.provider.catalog.CatalogEntry
import net.fstab.tachiai.provider.catalog.CatalogResource

// Android's setup records as the shared model's documents (#991,
// core-data-model.md). The stores keep the model document they read and apply
// Android's changes to it, so a value Android cannot show (an unsupported
// service, intent, codec or language from a newer version) and unknown fields
// are kept and written back rather than dropped. These functions only convert.

internal fun PrototypeService.model(): Service = when (this) {
    PrototypeService.ABEMA -> Service.Abema
    PrototypeService.TWITCH -> Service.Twitch
}

internal fun Service.prototype(): PrototypeService? = when (this) {
    Service.Abema -> PrototypeService.ABEMA
    Service.Twitch -> PrototypeService.TWITCH
    is Service.Unsupported -> null
}

internal fun Service.providerId(): ProviderId = ProviderId(when (this) {
    Service.Abema -> "abema"
    Service.Twitch -> "twitch"
    is Service.Unsupported -> token
})

// Document-level unknown fields; entity fields travel with their entity.
internal fun List<ExtraField>.documentLevel() = filter { it.path.isEmpty() }

// --- Provider instances -----------------------------------------------------

internal fun SourceRouteChoice.model(): RouteRef = when (mode) {
    SourceRouteMode.SYSTEM -> RouteRef.System
    SourceRouteMode.SAVED_CONNECTION -> RouteRef.Saved(checkNotNull(connectionId), connectionName)
    SourceRouteMode.SOURCE_DEFAULT -> error("A source default is never part of a provider's routes")
}

// Android keeps a name with every saved route reference, as it always wrote one.
internal fun RouteRef.android(): SourceRouteChoice = when (this) {
    RouteRef.System -> SourceRouteChoice.system
    is RouteRef.Saved -> SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, route, checkNotNull(nameSnapshot))
}

// Null for an instance of a service this version does not offer.
internal fun net.fstab.tachiai.model.ProviderInstance.android(): ProviderInstance? {
    val service = service.prototype() ?: return null
    val pool = routes.map { it.android() }
    return ProviderInstance(id, service, defaultName, customName,
        ProviderSetup(pool.firstOrNull(), previousRoutes.map { it.android() }, pool.drop(1)))
}

internal fun ProviderInstance.model(extra: List<ExtraField> = emptyList()) = net.fstab.tachiai.model.ProviderInstance(
    id, service.model(), defaultName, customName, setup.routes.map { it.model() }, setup.previousRoutes.map { it.model() }, extra,
)

// --- Configured streams -----------------------------------------------------

private fun Availability.android(): CatalogAvailability = when (this) {
    Availability.UNKNOWN -> CatalogAvailability.UNKNOWN
    Availability.UPCOMING -> CatalogAvailability.UPCOMING
    Availability.LIVE -> CatalogAvailability.LIVE
    Availability.OFFLINE -> CatalogAvailability.OFFLINE
    Availability.AVAILABLE -> CatalogAvailability.AVAILABLE
    Availability.EXPIRED -> CatalogAvailability.EXPIRED
    Availability.UNAVAILABLE -> CatalogAvailability.UNAVAILABLE
}

internal fun CatalogAvailability.model(): Availability = when (this) {
    CatalogAvailability.UNKNOWN -> Availability.UNKNOWN
    CatalogAvailability.UPCOMING -> Availability.UPCOMING
    CatalogAvailability.LIVE -> Availability.LIVE
    CatalogAvailability.OFFLINE -> Availability.OFFLINE
    CatalogAvailability.AVAILABLE -> Availability.AVAILABLE
    CatalogAvailability.EXPIRED -> Availability.EXPIRED
    CatalogAvailability.UNAVAILABLE -> Availability.UNAVAILABLE
}

private fun VideoCodec.android(): NativeQualityCodec? = when (this) {
    VideoCodec.Avc -> NativeQualityCodec.AVC
    VideoCodec.Hevc -> NativeQualityCodec.HEVC
    VideoCodec.Av1 -> NativeQualityCodec.AV1
    VideoCodec.Vp8 -> NativeQualityCodec.VP8
    VideoCodec.Vp9 -> NativeQualityCodec.VP9
    is VideoCodec.Unsupported -> null
}

private fun AudioCodec.android(): NativeQualityCodec? = when (this) {
    AudioCodec.Aac -> NativeQualityCodec.AAC
    AudioCodec.Opus -> NativeQualityCodec.OPUS
    AudioCodec.Vorbis -> NativeQualityCodec.VORBIS
    AudioCodec.Ac3 -> NativeQualityCodec.AC3
    AudioCodec.Eac3 -> NativeQualityCodec.EAC3
    AudioCodec.Mp3 -> NativeQualityCodec.MP3
    is AudioCodec.Unsupported -> null
}

private fun NativeQualityCodec.video(): VideoCodec = when (this) {
    NativeQualityCodec.AVC -> VideoCodec.Avc
    NativeQualityCodec.HEVC -> VideoCodec.Hevc
    NativeQualityCodec.AV1 -> VideoCodec.Av1
    NativeQualityCodec.VP8 -> VideoCodec.Vp8
    NativeQualityCodec.VP9 -> VideoCodec.Vp9
    else -> error("Not a video codec")
}

private fun NativeQualityCodec.audio(): AudioCodec = when (this) {
    NativeQualityCodec.AAC -> AudioCodec.Aac
    NativeQualityCodec.OPUS -> AudioCodec.Opus
    NativeQualityCodec.VORBIS -> AudioCodec.Vorbis
    NativeQualityCodec.AC3 -> AudioCodec.Ac3
    NativeQualityCodec.EAC3 -> AudioCodec.Eac3
    NativeQualityCodec.MP3 -> AudioCodec.Mp3
    else -> error("Not an audio codec")
}

// Null when a requested codec is one this version does not know.
internal fun QualityPreference.android(): NativeQualityPreferences? {
    val video = video?.let { request ->
        val codec = request.codec.android() ?: return null
        NativeQualityRequest(NativeQualityTrack(NativeQualityKind.VIDEO, codec, request.bitrateBps?.let(Math::toIntExact),
            Math.toIntExact(request.width), Math.toIntExact(request.height)))
    } ?: NativeQualityRequest.auto
    val audio = audio?.let { request ->
        val codec = request.codec.android() ?: return null
        NativeQualityRequest(NativeQualityTrack(NativeQualityKind.AUDIO, codec, request.bitrateBps?.let(Math::toIntExact),
            channelCount = Math.toIntExact(request.channelCount), sampleRateHz = Math.toIntExact(request.sampleRateHz)))
    } ?: NativeQualityRequest.auto
    return NativeQualityPreferences(video, audio)
}

internal fun NativeQualityPreferences.model(): QualityPreference = QualityPreference(
    video.track?.let { VideoRequest(it.codec.video(), it.bitrateBps?.toLong(), checkNotNull(it.width).toLong(),
        checkNotNull(it.height).toLong()) },
    audio.track?.let { AudioRequest(it.codec.audio(), it.bitrateBps?.toLong(), checkNotNull(it.channelCount).toLong(),
        checkNotNull(it.sampleRateHz).toLong()) },
)

// Null for a stream this version cannot show (an unsupported intent or codec).
internal fun ConfiguredStream.android(instanceId: String, provider: ProviderId): ConfiguredSource? {
    val resource = resource.catalog(provider) ?: return null
    val quality = quality.android() ?: return null
    return ConfiguredSource(id, instanceId, CatalogEntry(resource, title, availability.android(), scheduledStartMs,
        durationSeconds), quality, replayLengthSeconds)
}

// A new or refreshed stream; unknown fields are the caller's to carry over.
internal fun configuredStream(id: String, entry: CatalogEntry, quality: NativeQualityPreferences,
    replayLengthSeconds: Long?, extra: List<ExtraField> = emptyList()) = ConfiguredStream(
    id, entry.resource.model(), entry.title, entry.availability.model(), entry.scheduledStartEpochMs, entry.durationSeconds,
    replayLengthSeconds, quality.model(), extra,
)

internal fun ConfiguredSource.model(extra: List<ExtraField> = emptyList()) =
    configuredStream(id, entry, quality, replayLengthSeconds, extra)

// --- Viewer selection -------------------------------------------------------

private fun EpisodeChoice.android(): ConfiguredEpisodeChoice? {
    val provider = ProviderId(provider)
    return ConfiguredEpisodeChoice(collection.catalog(provider) ?: return null, episode.catalog(provider) ?: return null, title)
}

private fun ConfiguredEpisodeChoice.model() = EpisodeChoice(collection.providerId.value, collection.model(), episode.model(), title)

internal fun ViewerSelection.android(): ConfiguredFeedAssignments {
    fun choice(value: FeedChoice?) = value?.let { ConfiguredFeedChoice(it.stream, it.instance) }
    return ConfiguredFeedAssignments(choice(a), choice(b), a?.episode?.android(), b?.episode?.android())
}

// The assignments as a document, keeping the previous document's unknown
// fields and minor version, and a slot's own unknown fields while that slot
// still holds the same choice.
internal fun ConfiguredFeedAssignments.model(previous: ViewerSelection?): ViewerSelection {
    fun choice(value: ConfiguredFeedChoice?, episode: ConfiguredEpisodeChoice?) =
        value?.let { FeedChoice(it.itemId, it.instanceId, episode?.model()) }
    val a = choice(a, aEpisode)
    val b = choice(b, bEpisode)
    val kept = previous?.extra.orEmpty().filter { field ->
        val slot = field.path.substringBefore('.')
        when (slot) {
            "" -> true
            "a" -> previous?.a == a
            "b" -> previous?.b == b
            else -> false
        }
    }
    return ViewerSelection(a, b, previous?.schemaMinor ?: 0u, kept)
}

// --- Provider text settings -------------------------------------------------

private fun SourceLanguage.tag(): String? = when (this) {
    SourceLanguage.Auto -> "auto"
    SourceLanguage.Ja -> "ja"
    SourceLanguage.En -> "en"
    SourceLanguage.Ko -> "ko"
    SourceLanguage.Zh -> "zh"
    SourceLanguage.Es -> "es"
    SourceLanguage.Pt -> "pt"
    SourceLanguage.Fr -> "fr"
    SourceLanguage.De -> "de"
    SourceLanguage.It -> "it"
    SourceLanguage.Ru -> "ru"
    SourceLanguage.Th -> "th"
    SourceLanguage.Vi -> "vi"
    SourceLanguage.Id -> "id"
    is SourceLanguage.Unsupported -> null
}

// A language from a newer version is left out of Android's view and kept in the document.
internal fun ProviderTextSettings.android() = ProviderTextTranslationSettings(
    languages.mapNotNull { choice -> choice.language.tag()?.let { choice.instance to ProviderSourceLanguage(it) } }.toMap(),
    frameText.toSet(), providerText.toSet(),
)

internal fun ProviderTextTranslationSettings.model(previous: ProviderTextSettings?): ProviderTextSettings {
    val chosen = sourceLanguages.map { (instance, language) ->
        LanguageChoice(instance, checkNotNull(sourceLanguageFromTag(language.tag)))
    }
    // An unsupported choice stays until its instance gets a choice Android can show.
    val unsupported = previous?.languages.orEmpty().filter { choice ->
        choice.language is SourceLanguage.Unsupported && choice.instance !in sourceLanguages
    }
    return ProviderTextSettings((chosen + unsupported).sortedBy { it.instance }, frameTextInstances.sorted(),
        providerTextInstances.sorted(), previous?.schemaMinor ?: 0u, previous?.extra.orEmpty())
}
