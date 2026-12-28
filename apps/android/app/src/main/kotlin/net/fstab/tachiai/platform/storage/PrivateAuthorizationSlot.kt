package net.fstab.tachiai.platform.storage

// Fixed slots preserve original file/key/AAD identities. Additional Twitch
// instance bindings accept only canonical, non-reserved UUIDs below.
internal enum class PrivateAuthorizationSlot(val bindingName: String, val limit: Int = PRIVATE_SECRET_LIMIT) {
    TWITCH_PROVIDER_PLAYBACK("twitch-provider-playback-authorization"),
    TWITCH_PROVIDER_SMART_TV("twitch-provider-smart-tv-authorization"),
    TWITCH_PROVIDER_SMART_TV_LOCAL("twitch-provider-smart-tv-local-authorization"),
    // Separate import-only network profile record, never a provider authorization grant.
    CONNECTION_PROFILES("connection-profiles"),
    SOURCE_SETUP("source-setup"),
    PROVIDER_SETUP("provider-setup"),
    STREAM_QUALITY("stream-quality"),
    PAIR_OFFSETS("pair-offsets"),
    VIEWER_SELECTION("viewer-selection"),
    PROVIDER_INSTANCES("provider-instances"),
    REPLAY_POSITIONS("replay-positions"),
    // Display-only translation preferences (#643); no provider text or translations.
    PROVIDER_TEXT_TRANSLATION("provider-text-translation"),
    // Shared-model documents (#991, core-data-model.md "Canonical
    // serialization") replacing the binary records above once migrated.
    // Each is bounded by its own document's limit.
    MODEL_PAIR_OFFSETS("model-pair-offsets", MODEL_DOCUMENT_LIMITS.pairOffsets.toInt()),
    MODEL_REPLAY_POSITIONS("model-replay-positions", MODEL_DOCUMENT_LIMITS.replayPositions.toInt()),
    MODEL_PROVIDER_REGISTRY("model-provider-registry", MODEL_DOCUMENT_LIMITS.providerRegistry.toInt()),
    MODEL_VIEWER_SELECTION("model-viewer-selection", MODEL_DOCUMENT_LIMITS.viewerSelection.toInt()),
    MODEL_TEXT_SETTINGS("model-text-settings", MODEL_DOCUMENT_LIMITS.textSettings.toInt()),
    // The saved route profiles, replacing connection-profiles: import-only network
    // profiles, never a provider authorization grant.
    MODEL_ROUTE_INVENTORY("model-route-inventory", MODEL_DOCUMENT_LIMITS.routeInventory.toInt()),
    // The sign-in header's Translate checkbox (#1936); no page text or translations.
    MODEL_SIGN_IN_SETTINGS("model-sign-in-settings", MODEL_DOCUMENT_LIMITS.signInSettings.toInt()),
    // What Tachiai last read from providers, with read times (#1995): a cache
    // of provider titles, availability and lengths; no credentials.
    MODEL_PROVIDER_DATA("model-provider-data", MODEL_DOCUMENT_LIMITS.providerData.toInt()),
}

internal fun twitchProviderInstanceBindingName(id: String): String {
    require(net.fstab.tachiai.presentation.validProviderInstanceId(id))
    require(net.fstab.tachiai.presentation.PrototypeService.entries.none {
        id == net.fstab.tachiai.presentation.defaultProviderInstanceId(it)
    })
    return "twitch-provider-instance-$id-local-authorization"
}

internal fun configuredProviderInstanceBindingName(id: String): String {
    require(net.fstab.tachiai.presentation.validProviderInstanceId(id))
    return "configured-provider-instance-$id"
}

// One instance's shared-model stream list, replacing configured-provider-instance-<id>.
internal fun modelStreamListBindingName(id: String): String {
    require(net.fstab.tachiai.presentation.validProviderInstanceId(id))
    return "model-stream-list-$id"
}

// Catalog grants have their own scoped credential binding, including the default
// instance. They never alias the historical playback authorization slots.
internal fun twitchCatalogInstanceBindingName(id: String): String {
    require(net.fstab.tachiai.presentation.validProviderInstanceId(id))
    return "twitch-catalog-instance-$id-authorization"
}

// One Twitch catalog instance's shared-model grant, replacing
// twitch-catalog-instance-<id>-authorization once migrated (#991).
internal fun modelTwitchGrantBindingName(id: String): String {
    require(net.fstab.tachiai.presentation.validProviderInstanceId(id))
    return "model-twitch-grant-$id"
}

// One ABEMA account instance's shared-model grant, replacing
// abema-account-<id> once migrated (#991).
internal fun modelAbemaGrantBindingName(id: String): String {
    require(net.fstab.tachiai.presentation.validProviderInstanceId(id))
    return "model-abema-grant-$id"
}
