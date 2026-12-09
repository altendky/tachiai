package net.fstab.tachiai.presentation

import net.fstab.tachiai.model.Intent
import net.fstab.tachiai.model.Resource
import net.fstab.tachiai.model.Service
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.CatalogResource

// Adapters between Android's types and the shared data model's (#991,
// core-data-model.md). The rules are the model's; these only convert.

// Kotlin strings may hold lone surrogates, which the binding's UTF-8 encoding
// would silently replace. The model refuses such text, so callers refuse it
// here before converting (core-data-model.md "Text").
internal fun wellFormedUtf16(value: String): Boolean {
    var index = 0
    while (index < value.length) {
        val character = value[index]
        if (Character.isHighSurrogate(character)) {
            if (index + 1 == value.length || !Character.isLowSurrogate(value[index + 1])) return false
            index += 2
        } else {
            if (Character.isLowSurrogate(character)) return false
            index++
        }
    }
    return true
}

internal fun PrototypeService.model(): Service = when (this) {
    PrototypeService.ABEMA -> Service.Abema
    PrototypeService.TWITCH -> Service.Twitch
}

internal fun CatalogIntent.model(): Intent = when (this) {
    CatalogIntent.CHANNEL -> Intent.Channel
    CatalogIntent.BROADCAST -> Intent.Broadcast
    CatalogIntent.VIDEO -> Intent.Video
    CatalogIntent.COLLECTION -> Intent.Collection
}

// Null for an intent this version of Android does not know.
internal fun Intent.catalog(): CatalogIntent? = when (this) {
    Intent.Channel -> CatalogIntent.CHANNEL
    Intent.Broadcast -> CatalogIntent.BROADCAST
    Intent.Video -> CatalogIntent.VIDEO
    Intent.Collection -> CatalogIntent.COLLECTION
    is Intent.Unsupported -> null
}

internal fun CatalogResource.model(): Resource = Resource(kind, identity, intent.model())

internal fun Resource.catalog(provider: ProviderId): CatalogResource? =
    intent.catalog()?.let { CatalogResource(provider, kind, identity, it) }
