package net.fstab.tachiai.provider.twitch

import net.fstab.tachiai.core.TwitchCodeField
import net.fstab.tachiai.core.TwitchNumberField
import net.fstab.tachiai.core.twitchAccountPolicy

// Twitch's account schedule, device authorization pacing and the meaning of
// its answers come from the shared core (#991). Only response metadata enters
// it: numbers, status and error codes, never tokens or device codes.
internal val TWITCH_ACCOUNT_POLICY = twitchAccountPolicy()

// A numeric field as JSON decoding produced it: Int or Long are integers.
internal fun Map<String, Any?>.numberField(key: String): TwitchNumberField {
    if (!containsKey(key)) return TwitchNumberField.Omitted
    return when (val value = this[key]) {
        null -> TwitchNumberField.Null
        is Int -> TwitchNumberField.Integer(value.toLong())
        is Long -> TwitchNumberField.Integer(value)
        else -> TwitchNumberField.Other
    }
}

// A device poll's error or message field; null and non-strings are Other.
internal fun Map<String, Any?>.codeField(key: String): TwitchCodeField {
    if (!containsKey(key)) return TwitchCodeField.Omitted
    return (this[key] as? String)?.let { TwitchCodeField.Text(it) } ?: TwitchCodeField.Other
}
