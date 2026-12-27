package net.fstab.tachiai.feature.connections

import com.google.zxing.common.BitMatrix
import net.fstab.tachiai.provider.twitch.DeviceActivation
import net.fstab.tachiai.provider.twitch.twitchActivationUri

// Transient local modules only: never saved, logged, or sent to an image service.
internal class TwitchActivationQrCode(modules: BitMatrix) : DeviceActivationQrCode(modules) {
    override fun toString() = "TwitchActivationQrCode(redacted)"
}

internal fun createTwitchActivationQrCode(activation: DeviceActivation): TwitchActivationQrCode {
    // The provider adapter validates the first-party/code binding and supplies
    // a prefilled destination while preserving any existing matching URL.
    val uri = twitchActivationUri(activation)
    // The shared core's quiet zone and error correction (#1491).
    return TwitchActivationQrCode(deviceActivationQrModules(uri.toString()))
}
