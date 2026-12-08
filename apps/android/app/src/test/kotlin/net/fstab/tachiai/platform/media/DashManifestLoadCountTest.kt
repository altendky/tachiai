package net.fstab.tachiai.platform.media

import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.net.URI
import java.net.URL
import java.security.cert.Certificate
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.core.MediaAttemptOutcome
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.feedReason
import net.fstab.tachiai.presentation.providerMedia
import org.junit.Assert.*
import org.junit.Test

// #1344: the native DASH player counts a manifest load once, when its
// request opens, as the browser's player does; its reads use none.
@UnstableApi
class DashManifestLoadCountTest {
    private val manifest = URI("https://vod-abematv.akamaized.net/program/episode/manifest.mpd")
    private val body = ByteArray(100_000) { (it % 251).toByte() }

    private class Connection(url: URL, val stream: InputStream) : HttpsURLConnection(url) {
        override fun connect() = Unit
        override fun disconnect() = Unit
        override fun usingProxy() = false
        override fun getCipherSuite() = "fixture"
        override fun getLocalCertificates(): Array<Certificate>? = null
        override fun getServerCertificates(): Array<Certificate> = emptyArray()
        override fun getResponseCode() = 200
        override fun getContentLengthLong() = -1L
        override fun getInputStream(): InputStream = stream
    }

    private var connections = 0
    private val failures = mutableListOf<Pair<NativeFailureStage, NativeMediaRequestFailure>>()
    private val events = mutableListOf<NativeMediaEvent>()
    // The manifest requests as BoundedNativeDashPlayer makes them.
    private fun manifests(loads: DashManifestLoads, stream: () -> InputStream = { ByteArrayInputStream(body) }) =
        BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { it == manifest }, { event, _ -> events += event },
            openConnection = { url -> connections++; Connection(url, stream()) },
            onFailure = { stage, error -> failures += stage to (error as NativeMediaRequestException).failure },
            admitOpen = loads::admit)

    // The source as Media3's manifest loader reads it, in small chunks.
    private fun BoundedMediaRequests.Source.input() = object : InputStream() {
        override fun read(): Int = throw UnsupportedOperationException()
        override fun read(buffer: ByteArray, offset: Int, length: Int): Int =
            this@input.read(buffer, offset, minOf(length, 100))
    }

    private fun load(requests: BoundedMediaRequests): ByteArray {
        val source = requests.create(C.DATA_TYPE_MANIFEST)
        try {
            source.openUri(manifest)
            return readDashManifestInput(source.input()) { true }
        } finally { source.close() }
    }

    @Test fun aReplayManifestReadInManyChunksLoadsAndCountsOneLoad() {
        val requests = manifests(DashManifestLoads(dynamic = false))
        // A thousand reads of one load.
        assertArrayEquals(body, load(requests))
        // Its other loads (retries) remain.
        repeat(DASH_MANIFEST.staticLoads - 1) { assertArrayEquals(body, load(requests)) }
        assertTrue(failures.isEmpty())
    }

    @Test fun anEighthOpenOfAReplayManifestIsRefusedAsBefore() {
        val requests = manifests(DashManifestLoads(dynamic = false))
        assertEquals(7, DASH_MANIFEST.staticLoads)
        repeat(DASH_MANIFEST.staticLoads) { load(requests) }
        val opened = connections
        events.clear()
        val refused = requests.create(C.DATA_TYPE_MANIFEST)
        assertThrows(IOException::class.java) { refused.openUri(manifest) }
        assertEquals("no connection for a refused load", opened, connections)
        assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_OPEN to NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED), failures)
        assertEquals(listOf(NativeMediaEvent.REQUEST_SETUP_FAILED, NativeMediaEvent.REQUEST_FAILED), events)
    }

    @Test fun aLiveManifestsReadsDoNotUseItsLoadsPerMinute() {
        var now = 1_000_000L
        val requests = manifests(DashManifestLoads(dynamic = true) { now })
        // Each refresh reads far more chunks than the minute's loads.
        repeat(DASH_MANIFEST.liveLoadsPerMinute) { assertArrayEquals(body, load(requests)); now += 100 }
        assertTrue(failures.isEmpty())
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(manifest) }
        assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_OPEN to NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED), failures)
        now = 1_060_000L
        assertArrayEquals(body, load(requests))
    }

    // A manifest request that fails while its body is read is that request's
    // failure, as the browser's player and the core classify it: a network
    // failure for the retry rule, not a refusal of the document
    // (UNSUPPORTED_MEDIA).
    @Test fun aFailedManifestReadIsTheRequestsFailureNotARefusedManifest() {
        val broken = object : InputStream() {
            var sent = 0
            override fun read(): Int = throw UnsupportedOperationException()
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                if (sent >= 1_000) throw IOException("Synthetic connection reset")
                sent += length
                return length
            }
        }
        val source = manifests(DashManifestLoads(dynamic = false)) { broken }.create(C.DATA_TYPE_MANIFEST)
        source.openUri(manifest)
        val failure = assertThrows(DashManifestReadFailure::class.java) { readDashManifestInput(source.input()) { true } }
        source.close()
        val error = failure.error as NativeMediaLoadException
        assertEquals(NativeMediaRequestFailure.IO, error.failure)
        assertEquals(MediaAttemptOutcome.PartialBody, mediaAttemptOutcome(error, 1_000))
        assertEquals(NativeMediaEvent.REQUEST_FAILED, events.last())
        assertEquals(PrototypeFailureReason.NETWORK_FAILED, events.last().providerMedia()!!.feedReason(0))
        assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_READ to NativeMediaRequestFailure.IO), failures)
        // The document's own bounds and a stopped run remain refusals.
        assertThrows(IllegalArgumentException::class.java) {
            readDashManifestInput(ByteArrayInputStream(ByteArray(DASH_MANIFEST.bytes + 1))) { true }
        }
        assertThrows(IllegalArgumentException::class.java) { readDashManifestInput(ByteArrayInputStream(body)) { false } }
    }
}
