package net.fstab.tachiai.provider.twitch

import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLHandshakeException
import org.junit.Assert.assertEquals
import org.junit.Test

class TwitchDeviceHttpTransportTest {
    @Test fun `network classifications use type only and never exception text`() {
        val cases = mapOf(
            UnknownHostException("private diagnostic text") to DeviceNetworkFailure.DNS,
            SocketTimeoutException("private diagnostic text") to DeviceNetworkFailure.TIMEOUT,
            SSLHandshakeException("private diagnostic text") to DeviceNetworkFailure.TLS,
            ConnectException("private diagnostic text") to DeviceNetworkFailure.CONNECTION,
            InterruptedIOException("private diagnostic text") to DeviceNetworkFailure.INTERRUPTED,
            DeviceRequestPaused() to DeviceNetworkFailure.BACKGROUND,
            IOException("private diagnostic text") to DeviceNetworkFailure.IO,
        )
        cases.forEach { (error, category) -> assertEquals(category, deviceNetworkFailure(error)) }
    }
}
