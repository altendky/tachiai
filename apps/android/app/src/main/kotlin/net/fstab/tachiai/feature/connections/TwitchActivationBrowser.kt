package net.fstab.tachiai.feature.connections

import android.content.ActivityNotFoundException
import android.content.Intent
import androidx.core.net.toUri
import net.fstab.tachiai.provider.twitch.DeviceActivation
import net.fstab.tachiai.provider.twitch.InvalidDeviceResponse
import net.fstab.tachiai.provider.twitch.twitchActivationUri

// No package: Android decides, which may show a chooser or open the default
// browser (or an app that handles the link) directly.
internal fun createTwitchActivationBrowserIntent(activation: DeviceActivation): Intent =
    Intent(Intent.ACTION_VIEW, twitchActivationUri(activation).toString().toUri())
        .addCategory(Intent.CATEGORY_BROWSABLE)

internal fun openTwitchActivationBrowser(activation: DeviceActivation,
    launch: (Intent) -> Unit): Boolean = try {
    launch(createTwitchActivationBrowserIntent(activation))
    true
} catch (_: InvalidDeviceResponse) { false }
catch (_: ActivityNotFoundException) { false }
catch (_: SecurityException) { false }
