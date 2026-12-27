package net.fstab.tachiai.feature.connections

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import net.fstab.tachiai.provider.twitch.DeviceActivation
import net.fstab.tachiai.core.SettingsLine

@Composable
internal fun TwitchActivationQr(activation: DeviceActivation, maxSize: Dp = 320.dp, modifier: Modifier = Modifier,
    encode: (DeviceActivation) -> TwitchActivationQrCode = ::createTwitchActivationQrCode) =
    DeviceActivationQr(activation, SettingsLine.TwitchActivationQr.render(), SettingsLine.TwitchActivationQrUnavailable.render(),
        SettingsLine.TwitchActivationQrHelp.render(), maxSize, modifier, encode)
