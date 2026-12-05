package net.fstab.tachiai.provider.twitch

import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot

// Public provider web client identifier observed in independent clients.
// Not Tachiai's registration, a secret, or a supported integration contract.
internal const val PROVIDER_TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko" // gitleaks:allow public client identifier, not a token
// The shared core's client for every Twitch connection (#991).
internal val SMART_TV_TWITCH_CLIENT_ID: String = TWITCH_ACCOUNT_POLICY.clientId

internal enum class TwitchAuthorizationProfile(val clientId: String, val storageSlot: PrivateAuthorizationSlot) {
    PROVIDER_PLAYBACK(PROVIDER_TWITCH_CLIENT_ID, PrivateAuthorizationSlot.TWITCH_PROVIDER_PLAYBACK),
    PROVIDER_SMART_TV(SMART_TV_TWITCH_CLIENT_ID, PrivateAuthorizationSlot.TWITCH_PROVIDER_SMART_TV),
    PROVIDER_SMART_TV_LOCAL(SMART_TV_TWITCH_CLIENT_ID, PrivateAuthorizationSlot.TWITCH_PROVIDER_SMART_TV_LOCAL),
}
