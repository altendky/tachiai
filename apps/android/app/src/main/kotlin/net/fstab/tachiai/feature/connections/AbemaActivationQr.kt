package net.fstab.tachiai.feature.connections

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.google.zxing.common.BitMatrix
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.provider.abema.account.AbemaDeviceActivation
import net.fstab.tachiai.provider.abema.account.validAbemaVerificationUri

// Transient local modules only: never saved, logged, or sent to an image service.
internal class AbemaActivationQrCode(modules: BitMatrix) : DeviceActivationQrCode(modules) {
    override fun toString() = "AbemaActivationQrCode(redacted)"
}

// ABEMA's complete verification link for a TV sign-in (#1989), only when the
// shared core accepts it as ABEMA's device-authorization page.
internal fun createAbemaActivationQrCode(activation: AbemaDeviceActivation): AbemaActivationQrCode {
    require(validAbemaVerificationUri(activation.verificationUri))
    return AbemaActivationQrCode(deviceActivationQrModules(activation.verificationUri))
}

// The QR code with how to use it above, as Twitch's; the screen shows the
// code below it.
@Composable
internal fun AbemaActivationQr(activation: AbemaDeviceActivation, maxSize: Dp = 320.dp, modifier: Modifier = Modifier,
    encode: (AbemaDeviceActivation) -> AbemaActivationQrCode = ::createAbemaActivationQrCode) =
    DeviceActivationQr(activation, SettingsLine.AbemaActivationQr.render(), SettingsLine.AbemaActivationQrUnavailable.render(),
        SettingsLine.AbemaActivationQrHelp.render(), maxSize, modifier, encode)
