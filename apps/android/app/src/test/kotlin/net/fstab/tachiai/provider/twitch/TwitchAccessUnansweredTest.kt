package net.fstab.tachiai.provider.twitch

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.net.URL
import java.security.cert.Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLHandshakeException
import net.fstab.tachiai.core.TwitchPreparationStep
import net.fstab.tachiai.core.twitchPreparationFailureReason
import net.fstab.tachiai.platform.net.AccessProbeHttp
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.toPrototype
import org.junit.Assert.*
import org.junit.Test

// #1238: playback access that Twitch never answered is a network failure, as
// on the web, whatever route evidence it has.
class TwitchAccessUnansweredTest {
    private class Connection(url: URL, val failure: IOException? = null, val status: Int = 200) : HttpsURLConnection(url) {
        override fun connect() = Unit
        override fun disconnect() = Unit
        override fun usingProxy() = false
        override fun getCipherSuite() = "fixture"
        override fun getLocalCertificates(): Array<Certificate>? = null
        override fun getServerCertificates(): Array<Certificate> = emptyArray()
        override fun getResponseCode(): Int { failure?.let { throw it }; return status }
        override fun getInputStream() = ByteArrayInputStream("{}".toByteArray())
        override fun getErrorStream() = inputStream
        override fun getOutputStream() = ByteArrayOutputStream()
    }

    private fun resolve(connection: Connection, statuses: MutableList<Int> = mutableListOf()): Throwable =
        assertThrows(IOException::class.java) {
            resolveTwitchPlayback(AccessProbeHttp(open = { connection }), TwitchAccessCase.LIVE, "relaxbeats", "transient") { statuses += it }
        }

    @Test fun accessThatWasNeverAnsweredIsMarked() {
        for (failure in listOf(SSLHandshakeException("tls"), SocketTimeoutException(), IOException("reset"))) {
            val error = resolve(Connection(URL("https://gql.twitch.tv/gql"), failure))
            assertTrue(failure.toString(), error is TwitchAccessUnanswered)
            assertTrue(twitchAccessUnanswered(IllegalStateException("wrapped", error)))
        }
    }

    @Test fun anAnswerOrALocalCancellationIsNotMarked() {
        val statuses = mutableListOf<Int>()
        val refused = resolve(Connection(URL("https://gql.twitch.tv/gql"), status = 503), statuses)
        assertFalse(refused is TwitchAccessUnanswered); assertEquals(listOf(503), statuses)
        val cancelled = resolve(Connection(URL("https://gql.twitch.tv/gql"), InterruptedIOException()))
        assertFalse(cancelled is TwitchAccessUnanswered)
        assertFalse(twitchAccessUnanswered(IOException("Playback connection ended")))
    }

    @Test fun theCoreNamesItANetworkFailure() {
        assertEquals(PrototypeFailureReason.NETWORK_FAILED,
            twitchPreparationFailureReason(TwitchPreparationStep.NETWORK_FAILED, null, false)?.toPrototype())
    }
}
