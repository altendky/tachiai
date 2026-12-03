package net.fstab.tachiai.provider.twitch

import net.fstab.tachiai.core.twitchLifetimeShape

internal const val SMART_TV_LIFETIME_INSPECTION_MS = 30_000L
internal const val SMART_TV_LOCAL_RETENTION_MS = 7L * 24 * 60 * 60 * 1_000
internal enum class DeviceLifetimeShape { OMITTED, NULL, ZERO, POSITIVE, NEGATIVE, OUT_OF_RANGE, OTHER }

// Shape/sign only, never raw provider fields or token values. Zero is not
// labelled permanent validity; current provider lifetime semantics are unknown.
internal fun deviceLifetimeShape(fields: Map<String, Any?>): DeviceLifetimeShape =
    DeviceLifetimeShape.valueOf(twitchLifetimeShape(fields.numberField("expires_in")).name)
