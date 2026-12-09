package net.fstab.tachiai.provider.twitch

import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException
import net.fstab.tachiai.platform.network.*

// The shared core's bound on an authorization endpoint's answer (#991).
internal val DEVICE_RESPONSE_LIMIT = TWITCH_ACCOUNT_POLICY.responseLimitBytes.toInt()
internal enum class DeviceAuthEndpoint { DEVICE, TOKEN, VALIDATE }
internal enum class DeviceRequestStage { OPEN, CONFIGURE, WRITE, STATUS, READ, DECODE }
internal enum class DeviceNetworkFailure { DNS, TIMEOUT, TLS, CONNECTION, INTERRUPTED, BUDGET, BACKGROUND, IO }

internal fun deviceNetworkFailure(error: IOException): DeviceNetworkFailure = when (error) {
    is DeviceRequestPaused -> DeviceNetworkFailure.BACKGROUND
    is SocketTimeoutException -> DeviceNetworkFailure.TIMEOUT
    is UnknownHostException -> DeviceNetworkFailure.DNS
    is SSLException -> DeviceNetworkFailure.TLS
    is SocketException -> DeviceNetworkFailure.CONNECTION
    is InterruptedIOException -> DeviceNetworkFailure.INTERRUPTED
    else -> when ((error as? ProviderTransportFailureCarrier)?.transportFailure?.failure) {
        ProviderTransportFailure.DNS -> DeviceNetworkFailure.DNS
        ProviderTransportFailure.CONNECT -> DeviceNetworkFailure.CONNECTION
        ProviderTransportFailure.TIMEOUT -> DeviceNetworkFailure.TIMEOUT
        ProviderTransportFailure.TLS -> DeviceNetworkFailure.TLS
        ProviderTransportFailure.CANCELLED -> DeviceNetworkFailure.INTERRUPTED
        else -> DeviceNetworkFailure.IO
    }
}
