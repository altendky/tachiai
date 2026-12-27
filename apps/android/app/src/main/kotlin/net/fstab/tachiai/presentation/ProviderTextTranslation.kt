package net.fstab.tachiai.presentation

import java.util.Locale
import net.fstab.tachiai.core.GlossaryText
import net.fstab.tachiai.core.TranslationAvailability
import net.fstab.tachiai.core.TranslationKey
import net.fstab.tachiai.core.TranslationSettingsLine
import net.fstab.tachiai.core.TranslatorAnswer
import net.fstab.tachiai.core.TranslatorModelStep
import net.fstab.tachiai.core.TranslatorOperation
import net.fstab.tachiai.core.TranslatorOutcome
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.frameTextRomanizes
import net.fstab.tachiai.core.providerTextGlossary
import net.fstab.tachiai.core.translationLimits
import net.fstab.tachiai.core.translationSettingsText
import net.fstab.tachiai.core.translationSource
import net.fstab.tachiai.core.translationSourceLanguageLabel
import net.fstab.tachiai.core.translationSourceLanguageValid
import net.fstab.tachiai.core.translationSourceLanguages
import net.fstab.tachiai.core.translationTargetLanguage as coreTranslationTargetLanguage
import net.fstab.tachiai.core.translationWanted
import net.fstab.tachiai.core.translatorPrepareSources
import net.fstab.tachiai.core.translatorStateApply
import net.fstab.tachiai.core.translatorStateNew
import net.fstab.tachiai.model.LanguageChoice
import net.fstab.tachiai.model.ProviderTextSettings
import net.fstab.tachiai.model.SourceLanguage
import net.fstab.tachiai.model.sourceLanguageDefault
import net.fstab.tachiai.model.sourceLanguageFromTag
import net.fstab.tachiai.model.sourceLanguageTag
import net.fstab.tachiai.model.textSettingsLanguage
import net.fstab.tachiai.model.textSettingsProblem
import net.fstab.tachiai.model.textSettingsSetFrameText
import net.fstab.tachiai.model.textSettingsSetLanguage
import net.fstab.tachiai.model.textSettingsSetProviderText
import net.fstab.tachiai.model.serviceFromToken
import net.fstab.tachiai.model.textSettingsWithoutInstance
import net.fstab.tachiai.provider.catalog.CatalogResource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow

// Display-only translation of provider-supplied text (#643). Search, matching,
// persistence and IDs always keep the original; Tachiai's own strings never
// enter this layer. The shared core decides what is translated, what an
// answer means, when a failed model is retried and what the settings say
// (#1383); ML Kit stays here.

/** A provider instance's Source language: [AUTO] detects each string, otherwise a fixed BCP-47 language. */
@JvmInline
internal value class ProviderSourceLanguage(val tag: String) {
    val auto get() = tag == AUTO_TAG
    companion object {
        const val AUTO_TAG = "auto"
        val AUTO = ProviderSourceLanguage(AUTO_TAG)
        fun valid(tag: String) = translationSourceLanguageValid(tag)
    }
}

/** The common Source language choices. Labels are Tachiai UI text, not provider text. */
internal val PROVIDER_SOURCE_LANGUAGES: List<Pair<String, String>> = translationSourceLanguages().map { it.tag to it.label }

internal fun providerSourceLanguageLabel(language: ProviderSourceLanguage): String = translationSourceLanguageLabel(language.tag)

/** The model's provider default: ABEMA text is Japanese; kanji-only strings would otherwise be detected as Chinese. */
internal fun defaultProviderSourceLanguage(service: PrototypeService): ProviderSourceLanguage =
    checkNotNull(sourceLanguageDefault(service.model()).offered())

/** The language Android offers, or null for one from a newer version that it does not. */
internal fun SourceLanguage.offered(): ProviderSourceLanguage? =
    if (this is SourceLanguage.Unsupported) null else ProviderSourceLanguage(sourceLanguageTag(this))

/**
 * Which provider supplied a string; the instance ID selects its Source language setting. The names of the
 * stream it belongs to (title, channel or source name) choose the glossary (#1771); they are never logged.
 */
internal data class ProviderTextSource(val service: PrototypeService, val instanceId: String? = null,
    val streamNames: List<String> = emptyList())

/** This source for text of the stream with these names, beside any it already has. */
internal fun ProviderTextSource.forStream(vararg names: String?): ProviderTextSource =
    copy(streamNames = (streamNames + names.filterNotNull()).distinct())

internal fun providerTextSource(providerId: ProviderId, instanceId: String?): ProviderTextSource? =
    // The model reads the provider ID (service_from_token).
    serviceFromToken(providerId.value)?.let { service -> PrototypeService.entries.firstOrNull { it.model() == service } }
        ?.let { ProviderTextSource(it, instanceId) }

/**
 * True for Tachiai's own catalog titles: link placeholders made before provider
 * metadata, unavailable-item fallbacks and legacy built-in labels. Each check
 * uses the function that builds that title for this exact resource.
 */
internal fun tachiaiCatalogTitle(resource: CatalogResource, title: String): Boolean =
    net.fstab.tachiai.core.catalogTitleIsTachiai(resource.coreKey(), title,
        net.fstab.tachiai.provider.abema.abemaPublicResourceTitle(resource))

/**
 * The source for a catalog title, with the resource's identity among its stream's names (for example a Twitch
 * channel login), or null when Tachiai made the title (never translated).
 */
internal fun catalogTitleSource(resource: CatalogResource, title: String, source: ProviderTextSource?): ProviderTextSource? =
    source.takeUnless { tachiaiCatalogTitle(resource, title) }?.forStream(resource.identity)

/** Null when the shown title is Tachiai's own label rather than provider text. */
internal fun configuredSourceTextSource(source: ConfiguredSource): ProviderTextSource? =
    catalogTitleSource(source.entry.resource, configuredSourceDisplayTitle(source),
        providerTextSource(source.entry.resource.providerId, source.instanceId)?.forStream(source.entry.title))

/** The source for text within a configured stream, such as its episodes and tabs, with the stream's names. */
internal fun ProviderTextSource.forConfigured(source: ConfiguredSource): ProviderTextSource =
    forStream(source.entry.title, source.entry.resource.identity)

/**
 * Android's view of the shared model's text settings document (#991): the
 * model's rules check it and make each change; a language from a newer
 * version is left out of this view (the store keeps it in the document).
 */
internal data class ProviderTextTranslationSettings(
    // Explicit per-instance choices only; an absent entry uses the provider default.
    val sourceLanguages: Map<String, ProviderSourceLanguage> = emptyMap(),
    // Instances whose Translate text in video default is on (#664); absent means off.
    val frameTextInstances: Set<String> = emptySet(),
    // Instances whose Translate provider text is on (#765); absent means off.
    val providerTextInstances: Set<String> = emptySet(),
) {
    init {
        require(sourceLanguages.values.all { ProviderSourceLanguage.valid(it.tag) })
        require(textSettingsProblem(document()) == null)
    }

    /** This view as the model's document, in its canonical order. */
    fun document(): ProviderTextSettings = ProviderTextSettings(
        sourceLanguages.map { (instance, language) -> LanguageChoice(instance, checkNotNull(sourceLanguageFromTag(language.tag))) }
            .sortedBy { it.instance },
        frameTextInstances.sorted(), providerTextInstances.sorted(), 0u, emptyList())

    /** Whether this instance's provider-supplied text is translated (#765); off unless chosen. */
    fun providerText(instanceId: String?): Boolean = instanceId != null && instanceId in providerTextInstances

    fun withProviderText(instance: ProviderInstance, on: Boolean, existingIds: Set<String>) =
        textSettingsSetProviderText(document(), instance.id, on, existingIds.toList()).android()

    /** The provider default for translating text in the video picture (#664); off unless chosen. */
    fun frameText(instanceId: String?): Boolean = instanceId != null && instanceId in frameTextInstances

    fun withFrameText(instance: ProviderInstance, on: Boolean, existingIds: Set<String>) =
        textSettingsSetFrameText(document(), instance.id, on, existingIds.toList()).android()

    /** Settings without any choice for a removed instance. */
    fun withoutInstance(id: String) = textSettingsWithoutInstance(document(), id).android()

    fun sourceLanguage(source: ProviderTextSource): ProviderSourceLanguage =
        source.instanceId?.let { textSettingsLanguage(document(), it, source.service.model()).offered() }
            ?: defaultProviderSourceLanguage(source.service)

    fun withSourceLanguage(instance: ProviderInstance, language: ProviderSourceLanguage, existingIds: Set<String>) =
        textSettingsSetLanguage(document(), instance.id, instance.service.model(), checkNotNull(sourceLanguageFromTag(language.tag)),
            existingIds.toList()).android()

    /**
     * Null means show the original without consulting an engine, including when this provider's switch is off.
     * On a sumo programme the glossary applies first (#1771).
     */
    fun request(text: String, source: ProviderTextSource, target: String?): TranslationRequest? =
        if (!providerText(source.instanceId)) null else languageRequest(text, source, target)?.glossed(source.streamNames)

    /**
     * The same language rules without the Translate provider text switch. Text
     * recognized in the video (#664) has its own per-provider switch and
     * in-stream override, and uses this provider's Source language.
     */
    fun languageRequest(text: String, source: ProviderTextSource, target: String?): TranslationRequest? {
        if (target == null) return null
        val language = sourceLanguage(source)
        return if (translationWanted(text, language.tag, target)) TranslationRequest(text, language, target) else null
    }
}

private val LIMITS = translationLimits()

internal val MAX_TRANSLATED_TEXT = LIMITS.maxTextUnits

/** Device language as the translation target, or null when it is not a plain language. */
internal fun translationTargetLanguage(locale: Locale): String? = coreTranslationTargetLanguage(locale.toLanguageTag())

/**
 * What is sent to the translator, and its cache key. With [glossary] the text has the glossary's English forms in
 * place (#1771), so a translation made without them is never reused; a [literal] text is shown as it is, without
 * the engine.
 */
internal data class TranslationRequest(val text: String, val source: ProviderSourceLanguage, val target: String,
    val glossary: Boolean = false, val literal: Boolean = false)

/**
 * The glossary applied to provider text, display only: the shared core keeps the batches that apply to the text or
 * its stream's [streamNames] (a sumo programme, user decision 2026-12-16) and replaces their sources (#1771).
 */
private fun TranslationRequest.glossed(streamNames: List<String>): TranslationRequest =
    when (val glossed = providerTextGlossary(recognizedTextGlossary, text, streamNames, frameTextRomanizes(target))) {
        GlossaryText.Unchanged -> this
        is GlossaryText.Translate -> copy(text = glossed.text, glossary = true)
        is GlossaryText.Literal -> copy(text = glossed.text, glossary = true, literal = true)
    }

/** Engine boundary: ML Kit on Android; fakes in tests. */
internal interface TextTranslationEngine {
    fun supports(language: String): Boolean
    /** Detected BCP-47 language, or null when detection is unsure. */
    suspend fun identify(text: String): String?
    /** Ensures the on-device model for this pair; throws when unavailable. */
    suspend fun prepare(source: String, target: String)
    suspend fun translate(text: String, source: String, target: String): String
}

internal fun translationAvailabilityText(enabled: Boolean, availability: TranslationAvailability): String =
    translationSettingsText(TranslationSettingsLine.ProviderTextStatus(enabled, true, availability)).render()

/** Android's view of a model text settings document; a language Android does not offer is left out. */
internal fun ProviderTextSettings.android() = ProviderTextTranslationSettings(
    languages.mapNotNull { choice -> choice.language.offered()?.let { choice.instance to it } }.toMap(),
    frameText.toSet(), providerText.toSet(),
)

/**
 * Lazily translates provider text. The original is always available first;
 * a translation replaces it only when ready. Detection that is unsure, text
 * already in the target language and unsupported languages keep the original.
 * Model or engine failures also keep the original, without caching that result.
 * The shared core's translator state decides what is cached, asked and
 * downloaded (#991); this class runs ML Kit and keeps the work it started.
 */
internal class ProviderTextTranslator(
    private val engine: TextTranslationEngine,
    private val scope: CoroutineScope,
    private val cacheEntries: Int = LIMITS.cacheEntries,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private data class Pair(val source: String, val target: String)

    private val lock = Any()
    // The cache, texts in flight and models; keys hold no provider identity.
    private val state = translatorStateNew(cacheEntries)
    private val pending = mutableMapOf<TranslationRequest, Deferred<String?>>()
    private val downloads = mutableMapOf<Pair, Deferred<Boolean>>()
    private val mutableAvailability = MutableStateFlow<TranslationAvailability>(TranslationAvailability.Idle)
    val availability: StateFlow<TranslationAvailability> = mutableAvailability

    /** The cached display text, or null when the original should be shown for now. A literal is its own text. */
    fun cached(request: TranslationRequest): String? = synchronized(lock) {
        (step(TranslatorOperation.Cached(request.key())) as TranslatorOutcome.Shown).translation
    }

    /** Emits the original (or a cached translation) first, then a translation when it becomes available. */
    fun display(request: TranslationRequest): Flow<String> = flow {
        val cached = cached(request)
        emit(cached ?: request.text)
        if (cached == null) translate(request)?.let { emit(it) }
    }

    /** The translation, or null to keep showing the original. Never throws for engine failures. */
    suspend fun translate(request: TranslationRequest): String? {
        val work = synchronized(lock) {
            when (val outcome = step(TranslatorOperation.Ask(request.key()))) {
                is TranslatorOutcome.Shown -> return outcome.translation
                TranslatorOutcome.Wait -> pending.getValue(request)
                else -> scope.async { resolve(request) }.also { deferred ->
                    pending[request] = deferred
                    deferred.invokeOnCompletion { cause ->
                        synchronized(lock) {
                            // Stopped work is asked again next time.
                            if (cause != null) step(TranslatorOperation.Answer(request.key(), TranslatorAnswer.Unavailable))
                            if (pending[request] === deferred) pending.remove(request)
                        }
                    }
                }
            }
        }
        return work.await()
    }

    /** Starts model downloads for fixed source languages once translation is enabled. */
    fun prepare(sources: Collection<String>, target: String) {
        if (!checkTarget(target)) return
        translatorPrepareSources(sources.toList(), target).filter { engine.supports(it) }.forEach { model(Pair(it, target)) }
    }

    private suspend fun resolve(request: TranslationRequest): String? {
        val answer = try {
            if (!checkTarget(request.target)) TranslatorAnswer.Unavailable else {
                val detected = if (request.source.auto) engine.identify(request.text) else null
                val source = translationSource(request.source.tag, detected, request.target)
                when {
                    source == null || !engine.supports(source) -> TranslatorAnswer.KeepOriginal
                    !model(Pair(source, request.target)).await() -> TranslatorAnswer.Unavailable
                    else -> TranslatorAnswer.Translation(engine.translate(request.text, source, request.target))
                }
            }
        } catch (error: CancellationException) { throw error }
        catch (_: Exception) { TranslatorAnswer.Unavailable }
        return synchronized(lock) { (step(TranslatorOperation.Answer(request.key(), answer)) as TranslatorOutcome.Shown).translation }
    }

    private fun checkTarget(target: String): Boolean {
        val supported = engine.supports(target)
        synchronized(lock) { step(TranslatorOperation.Target(target, supported)) }
        return supported
    }

    private fun model(pair: Pair): Deferred<Boolean> = synchronized(lock) {
        val outcome = step(TranslatorOperation.Model(pair.source, pair.target, clock())) as TranslatorOutcome.Model
        when (outcome.step) {
            TranslatorModelStep.READY -> return CompletedTrue
            TranslatorModelStep.WAIT -> return downloads.getValue(pair)
            TranslatorModelStep.UNAVAILABLE -> return CompletedFalse
            TranslatorModelStep.DOWNLOAD -> Unit
        }
        val work = scope.async(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            val ready = try { engine.prepare(pair.source, pair.target); true }
                catch (error: CancellationException) { throw error }
                catch (_: Exception) { false }
            synchronized(lock) {
                downloads.remove(pair)
                step(TranslatorOperation.ModelDone(pair.source, pair.target, ready, clock()))
            }
            ready
        }
        downloads[pair] = work
        work.start()
        work
    }

    /** Applies one operation under [lock] and shows the availability it reports. */
    private fun step(operation: TranslatorOperation): TranslatorOutcome =
        translatorStateApply(state, listOf(operation)).single().also { outcome ->
            when (outcome) {
                is TranslatorOutcome.Model -> mutableAvailability.value = outcome.availability
                is TranslatorOutcome.Availability -> mutableAvailability.value = outcome.availability
                else -> Unit
            }
        }

    private companion object {
        val CompletedTrue: Deferred<Boolean> = kotlinx.coroutines.CompletableDeferred(true)
        val CompletedFalse: Deferred<Boolean> = kotlinx.coroutines.CompletableDeferred(false)
    }
}

/** The core's cache key: ML Kit translates into the device language itself. */
private fun TranslationRequest.key() = TranslationKey(text, source.tag, target, target, glossary, literal)
