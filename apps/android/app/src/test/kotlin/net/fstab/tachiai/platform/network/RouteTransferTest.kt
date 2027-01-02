package net.fstab.tachiai.platform.network

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.SecureRandom
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.core.RouteTransferReceivePhase
import net.fstab.tachiai.core.routeTransferLimits
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

// The Kotlin driver around the real core (#2041): a sender and a Receive
// over loopback sockets.
class RouteTransferTest {
    private val configuration = "[Interface]\nPrivateKey = CANARY-key=\nAddress = 10.0.0.2/32\n\n" +
        "[Peer]\nPublicKey = peer=\nEndpoint = 203.0.113.7:51820\nAllowedIPs = 0.0.0.0/0\n"
    private val random = SecureRandom()
    private val loopback = InetAddress.getLoopbackAddress()
    private val views = LinkedBlockingQueue<RouteTransferReceiveView>()
    private val received = LinkedBlockingQueue<String>()
    private var receiver: RouteTransferReceiver? = null

    @After fun close() { receiver?.close() }

    private fun receive(limits: net.fstab.tachiai.core.RouteTransferLimits = routeTransferLimits()): RouteTransferReceiver =
        RouteTransferReceiver(ServerSocket(0, 4, loopback), random, limits, views::put, received::put).also {
            receiver = it
            it.start()
        }

    private fun RouteTransferReceiver.address() = InetSocketAddress(loopback, port)

    // The next view after the current state settles on one matching check.
    private fun awaitView(check: (RouteTransferReceiveView) -> Boolean): RouteTransferReceiveView {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (System.nanoTime() < deadline) {
            val view = views.poll(100, TimeUnit.MILLISECONDS) ?: continue
            if (check(view)) return view
        }
        fail("No matching Receive view")
        throw AssertionError()
    }

    private fun send(receiver: RouteTransferReceiver, code: String, limits: net.fstab.tachiai.core.RouteTransferLimits = routeTransferLimits()) =
        sendRouteTransfer(receiver.address(), code, configuration, random, limits)

    private fun wrongCode(code: String): String = listOf("2222", "3333").first { it != code }

    @Test fun theShownCodeSendsTheConfigurationExactlyAsGiven() {
        val receiver = receive()
        val code = checkNotNull(awaitView { it.code != null }.code)
        assertEquals(code.uppercase(), code)
        assertEquals(RouteTransferSendResult.SENT, send(receiver, code.lowercase()))
        assertEquals(configuration, received.poll(10, TimeUnit.SECONDS))
        val done = awaitView { it.state.phase == RouteTransferReceivePhase.DONE }
        assertNull(done.code)
        // It stopped listening.
        assertEquals(RouteTransferSendResult.FAILED, send(receiver, code))
        assertFalse(receiver.view().toString().contains(code))
    }

    @Test fun aWrongCodeShowsANewCodeAndTheSenderMayTryAgainAtOnce() {
        val receiver = receive()
        val first = checkNotNull(awaitView { it.code != null }.code)
        assertEquals(RouteTransferSendResult.CODE_MISMATCH, send(receiver, wrongCode(first)))
        val mismatched = awaitView { it.state.codeMismatched && !it.state.checking }
        assertEquals(1, mismatched.state.wrongCodes)
        val second = checkNotNull(mismatched.code)
        assertNotEquals(first, second)
        assertEquals(RouteTransferSendResult.SENT, send(receiver, second))
        assertEquals(configuration, received.poll(10, TimeUnit.SECONDS))
    }

    @Test fun fiveWrongCodesStopTheReceive() {
        val receiver = receive()
        var code = checkNotNull(awaitView { it.code != null }.code)
        repeat(routeTransferLimits().maxWrongCodes - 1) { index ->
            assertEquals(RouteTransferSendResult.CODE_MISMATCH, send(receiver, wrongCode(code)))
            code = checkNotNull(awaitView { it.state.wrongCodes == index + 1 && !it.state.checking }.code)
        }
        assertEquals(RouteTransferSendResult.CODE_MISMATCH, send(receiver, wrongCode(code)))
        val exhausted = awaitView { it.state.phase == RouteTransferReceivePhase.EXHAUSTED }
        assertNull(exhausted.code)
        assertEquals(routeTransferLimits().maxWrongCodes, exhausted.state.wrongCodes)
        // Not even the last code works: it no longer listens.
        assertEquals(RouteTransferSendResult.FAILED, send(receiver, code))
        assertNull(received.poll(200, TimeUnit.MILLISECONDS))
    }

    @Test fun aSilentConnectionTimesOutAndKeepsTheCode() {
        val limits = routeTransferLimits().copy(stepTimeoutMs = 1_000)
        val receiver = receive(limits)
        val code = checkNotNull(awaitView { it.code != null }.code)
        Socket(loopback, receiver.port).use { silent ->
            awaitView { it.state.checking }
            // A second connection while one is checked closes at once.
            Socket(loopback, receiver.port).use { other ->
                other.soTimeout = 5_000
                assertEquals(-1, other.getInputStream().read())
            }
            val settled = awaitView { !it.state.checking }
            assertEquals(code, settled.code)
            assertEquals(0, settled.state.wrongCodes)
            assertFalse(settled.state.codeMismatched)
            silent.soTimeout = 5_000
            // The receiver sent its first message, then closed.
            assertTrue(silent.getInputStream().readBytes().isNotEmpty())
        }
        assertEquals(RouteTransferSendResult.SENT, send(receiver, code, limits))
        assertEquals(configuration, received.poll(10, TimeUnit.SECONDS))
    }

    @Test fun aSenderTimesOutOnASilentReceiver() {
        ServerSocket(0, 1, loopback).use { server ->
            val limits = routeTransferLimits().copy(stepTimeoutMs = 300)
            val started = System.nanoTime()
            assertEquals(RouteTransferSendResult.FAILED,
                sendRouteTransfer(InetSocketAddress(loopback, server.localPort), "AB3X", configuration, random, limits))
            assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 5_000)
        }
    }

    @Test fun theCodeIsRenewedWhenItsLifeEnds() {
        val receiver = receive(routeTransferLimits().copy(codeLifeMs = 300))
        val first = checkNotNull(awaitView { it.code != null }.code)
        val renewed = awaitView { it.code != null && it.code != first }
        assertFalse(renewed.state.codeMismatched)
        assertEquals(0, renewed.state.wrongCodes)
        assertEquals(RouteTransferSendResult.SENT, send(receiver, checkNotNull(renewed.code)))
    }

    @Test fun closingStopsListening() {
        val receiver = receive()
        val code = checkNotNull(awaitView { it.code != null }.code)
        receiver.close()
        assertEquals(RouteTransferSendResult.FAILED, send(receiver, code))
        assertNull(receiver.view().code)
    }

    @Test fun aFrameLongerThanTheLimitIsRefused() {
        ServerSocket(0, 1, loopback).use { server ->
            Socket(loopback, server.localPort).use { client ->
                server.accept().use { peer ->
                    peer.getOutputStream().write(byteArrayOf(0, 1, 0, 1))
                    try {
                        RouteTransferChannel(client, 2_000).read()
                        fail("An oversized frame was read")
                    } catch (_: IOException) {}
                }
            }
        }
    }

    @Test fun aStepHasOneDeadlineHoweverSlowlyItsBytesArrive() {
        ServerSocket(0, 1, loopback).use { server ->
            Socket(loopback, server.localPort).use { client ->
                server.accept().use { peer ->
                    // A 20-byte message, one byte every 100 ms.
                    peer.getOutputStream().write(byteArrayOf(0, 0, 0, 20))
                    val drip = Thread {
                        try { repeat(20) { peer.getOutputStream().write(byteArrayOf(1)); Thread.sleep(100) } }
                        catch (_: Exception) {}
                    }.apply { start() }
                    val started = System.nanoTime()
                    try {
                        RouteTransferChannel(client, 400).read()
                        fail("A dripping frame was read")
                    } catch (_: SocketTimeoutException) {}
                    assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 1_500)
                    drip.interrupt()
                }
            }
        }
    }

    @Test fun framesArriveWhole() {
        ServerSocket(0, 1, loopback).use { server ->
            Socket(loopback, server.localPort).use { client ->
                server.accept().use { peer ->
                    val writer = RouteTransferChannel(peer, 2_000)
                    writer.write(byteArrayOf(1, 2, 3))
                    writer.write(ByteArray(0))
                    writer.write(ByteArray(70_000 - 6_000) { 7 })
                    val reader = RouteTransferChannel(client, 2_000)
                    assertEquals(listOf<Byte>(1, 2, 3), reader.read().toList())
                    assertEquals(0, reader.read().size)
                    assertEquals(64_000, reader.read().size)
                }
            }
        }
    }

    private fun candidates(vararg addresses: InetSocketAddress): RouteTransferCandidates {
        val remaining = ArrayDeque(addresses.toList())
        return RouteTransferCandidates { remaining.removeFirstOrNull() }
    }

    private val a = InetSocketAddress(loopback, 1)
    private val b = InetSocketAddress(loopback, 2)
    private val c = InetSocketAddress(loopback, 3)
    private val d = InetSocketAddress(loopback, 4)

    @Test fun aTypedCodeTriesReceiversInTurn() {
        val tried = mutableListOf<InetSocketAddress>()
        fun results(vararg results: RouteTransferSendResult): (InetSocketAddress) -> RouteTransferSendResult {
            val queue = ArrayDeque(results.toList())
            return { address -> tried += address; queue.removeFirst() }
        }
        assertEquals(RouteTransferOutcome.SENT, sendRouteTransferToFirst(candidates(a, b, c), 1_000, 3,
            results(RouteTransferSendResult.FAILED, RouteTransferSendResult.CODE_MISMATCH, RouteTransferSendResult.SENT)))
        assertEquals(listOf(a, b, c), tried)
        tried.clear()
        assertEquals(RouteTransferOutcome.CODE_MISMATCH, sendRouteTransferToFirst(candidates(a, b), 1_000, 3,
            results(RouteTransferSendResult.CODE_MISMATCH, RouteTransferSendResult.FAILED)))
        assertEquals(RouteTransferOutcome.NOT_FOUND, sendRouteTransferToFirst(candidates(), 1_000, 3, results()))
        tried.clear()
        // At most a few receivers.
        assertEquals(RouteTransferOutcome.NOT_FOUND, sendRouteTransferToFirst(candidates(a, b, c, d), 1_000, 3,
            results(RouteTransferSendResult.FAILED, RouteTransferSendResult.FAILED, RouteTransferSendResult.FAILED)))
        assertEquals(listOf(a, b, c), tried)
        tried.clear()
        assertEquals(RouteTransferOutcome.NOT_FOUND, sendRouteTransferToFirst(candidates(a), 1_000, 3,
            results(RouteTransferSendResult.SENT), cancelled = { true }))
        assertTrue(tried.isEmpty())
    }

    @Test fun aTypedCodeReachesTheRightReceiverAfterAnotherOne() {
        val other = RouteTransferReceiver(ServerSocket(0, 4, loopback), random, onView = {}, onReceived = {}).also { it.start() }
        try {
            val receiver = receive()
            val code = checkNotNull(awaitView { it.code != null }.code)
            val outcome = sendRouteTransferToFirst(candidates(InetSocketAddress(loopback, other.port), receiver.address()),
                1_000, 3, { address -> sendRouteTransfer(address, code, configuration, random) })
            assertEquals(RouteTransferOutcome.SENT, outcome)
            assertEquals(configuration, received.poll(10, TimeUnit.SECONDS))
            assertNotNull(other.view().code)
        } finally {
            other.close()
        }
    }

    @Test fun aViewPrintsNoCode() {
        val receiver = receive()
        val view = awaitView { it.code != null }
        assertFalse(view.toString().contains(checkNotNull(view.code)))
        assertFalse(receiver.view().toString().contains(checkNotNull(view.code)))
    }
}
