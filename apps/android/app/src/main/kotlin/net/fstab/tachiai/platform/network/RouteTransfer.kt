package net.fstab.tachiai.platform.network

import java.io.Closeable
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.core.RouteTransferException
import net.fstab.tachiai.core.RouteTransferFrameScan
import net.fstab.tachiai.core.RouteTransferLimits
import net.fstab.tachiai.core.RouteTransferProgress
import net.fstab.tachiai.core.RouteTransferReceive
import net.fstab.tachiai.core.RouteTransferReceivePhase
import net.fstab.tachiai.core.RouteTransferReceiveState
import net.fstab.tachiai.core.RouteTransferSession
import net.fstab.tachiai.core.revealRouteTransferCode
import net.fstab.tachiai.core.revealRouteTransferConfiguration
import net.fstab.tachiai.core.routeTransferFrame
import net.fstab.tachiai.core.routeTransferFrameScan
import net.fstab.tachiai.core.routeTransferLimits
import net.fstab.tachiai.core.routeTransferReceiveAccepts
import net.fstab.tachiai.core.routeTransferReceiveClose
import net.fstab.tachiai.core.routeTransferReceiveEnd
import net.fstab.tachiai.core.routeTransferReceiveRenewCode
import net.fstab.tachiai.core.routeTransferReceiveSession
import net.fstab.tachiai.core.routeTransferReceiveStart
import net.fstab.tachiai.core.routeTransferReceiveState
import net.fstab.tachiai.core.routeTransferSenderStart
import net.fstab.tachiai.core.routeTransferSessionClose
import net.fstab.tachiai.core.routeTransferSessionNext
import net.fstab.tachiai.core.routeTransferSessionReceive
import net.fstab.tachiai.core.routeTransferSessionState

// Sending a route to another device (#2041, route-transfer.md): the sockets
// and timers around the shared core, which defines every message, check and
// count. The code, the configuration, the QR text and the bytes on the wire
// are never logged; nothing here keeps them after an attempt.

// One connection's frames: the core frames and scans them; each read has the
// step timeout as its deadline, however slowly its bytes arrive.
internal class RouteTransferChannel(private val socket: Socket, private val stepTimeoutMs: Long) {
    private val input = socket.getInputStream()
    private val output = socket.getOutputStream()

    fun write(message: ByteArray) {
        output.write(routeTransferFrame(message))
        output.flush()
    }

    fun read(): ByteArray {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(stepTimeoutMs)
        var buffer = ByteArray(0)
        while (true) {
            when (val scan = routeTransferFrameScan(buffer)) {
                is RouteTransferFrameScan.Complete -> return buffer.copyOfRange(FRAME_PREFIX, FRAME_PREFIX + scan.length)
                is RouteTransferFrameScan.Oversized -> throw IOException("Oversized route transfer frame")
                is RouteTransferFrameScan.Incomplete -> {
                    // Read at most what the frame still needs, so nothing of
                    // a following frame is taken.
                    val chunk = ByteArray(scan.needed)
                    val remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
                    if (remaining <= 0) throw SocketTimeoutException("Route transfer step timed out")
                    socket.soTimeout = remaining.toInt().coerceAtLeast(1)
                    val count = input.read(chunk)
                    if (count < 0) throw IOException("Route transfer connection closed")
                    buffer += chunk.copyOf(count)
                }
            }
        }
    }

    private companion object { const val FRAME_PREFIX = 4 }
}

// Runs one session over a channel until it ends: each side sends its waiting
// message, then reads the other's. Null when the connection or the session
// failed (a refused or unexpected message, a timeout, the connection lost).
internal fun runRouteTransferSession(session: RouteTransferSession, channel: RouteTransferChannel): RouteTransferProgress? =
    try {
        var result: RouteTransferProgress? = null
        while (result == null) {
            if (routeTransferSessionState(session).outgoing) channel.write(routeTransferSessionNext(session))
            when (val progress = routeTransferSessionReceive(session, channel.read())) {
                RouteTransferProgress.REPLY, RouteTransferProgress.WAIT -> Unit
                RouteTransferProgress.RECEIVED -> {
                    // The acknowledgement; the configuration arrived either way.
                    try { channel.write(routeTransferSessionNext(session)) } catch (_: IOException) {}
                    result = progress
                }
                RouteTransferProgress.CODE_MISMATCH, RouteTransferProgress.SENT -> result = progress
            }
        }
        result
    } catch (_: IOException) {
        null
    } catch (_: RouteTransferException) {
        null
    }

internal enum class RouteTransferSendResult { SENT, CODE_MISMATCH, FAILED }

internal fun routeTransferSeed(random: SecureRandom, limits: RouteTransferLimits = routeTransferLimits()): ByteArray =
    ByteArray(limits.seedBytes).also(random::nextBytes)

// One sender attempt with one receiver. The socket is published through
// onSocket so a cancel can close it from another thread.
internal fun sendRouteTransfer(address: InetSocketAddress, code: String, configuration: String, random: SecureRandom,
    limits: RouteTransferLimits = routeTransferLimits(), onSocket: (Socket) -> Unit = {}): RouteTransferSendResult {
    val session = try {
        routeTransferSenderStart(code, configuration, routeTransferSeed(random, limits))
    } catch (_: RouteTransferException) {
        return RouteTransferSendResult.FAILED
    }
    try {
        Socket().use { socket ->
            onSocket(socket)
            socket.tcpNoDelay = true
            socket.connect(address, limits.stepTimeoutMs.toInt())
            return when (runRouteTransferSession(session, RouteTransferChannel(socket, limits.stepTimeoutMs))) {
                RouteTransferProgress.SENT -> RouteTransferSendResult.SENT
                RouteTransferProgress.CODE_MISMATCH -> RouteTransferSendResult.CODE_MISMATCH
                else -> RouteTransferSendResult.FAILED
            }
        }
    } catch (_: IOException) {
        return RouteTransferSendResult.FAILED
    } finally {
        routeTransferSessionClose(session)
    }
}

internal enum class RouteTransferOutcome { SENT, CODE_MISMATCH, NOT_FOUND }

// The receivers a sender tries, in turn: a scanned QR code's one address, or
// those network service discovery finds. next waits until the deadline for
// another and returns null when there is none.
internal fun interface RouteTransferCandidates {
    fun next(deadlineNanos: Long): InetSocketAddress?
}

// Tries at most maxReceivers receivers. A receiver that finds the code wrong
// ends that receiver's attempt, so it only counts as a mismatch when no other
// receiver took the route.
internal fun sendRouteTransferToFirst(candidates: RouteTransferCandidates, discoveryMs: Long, maxReceivers: Int,
    attempt: (InetSocketAddress) -> RouteTransferSendResult, cancelled: () -> Boolean = { false }): RouteTransferOutcome {
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(discoveryMs)
    var mismatch = false
    repeat(maxReceivers) {
        if (cancelled()) return RouteTransferOutcome.NOT_FOUND
        val address = candidates.next(deadline) ?: return if (mismatch) RouteTransferOutcome.CODE_MISMATCH else RouteTransferOutcome.NOT_FOUND
        when (attempt(address)) {
            RouteTransferSendResult.SENT -> return RouteTransferOutcome.SENT
            RouteTransferSendResult.CODE_MISMATCH -> mismatch = true
            RouteTransferSendResult.FAILED -> Unit
        }
    }
    return if (mismatch) RouteTransferOutcome.CODE_MISMATCH else RouteTransferOutcome.NOT_FOUND
}

// What the Receive screen shows. Holds the code to display, so it prints no
// fields.
internal class RouteTransferReceiveView(val code: String?, val state: RouteTransferReceiveState) {
    override fun toString() = "RouteTransferReceiveView(${state.phase}, code hidden)"
}

// One open Receive screen's listener: accepts one connection at a time on
// server, runs its attempt against the core's Receive, renews the code when
// its life ends and stops when a configuration arrives, the wrong codes run
// out or close is called. Callbacks come from its own threads; onReceived
// gets the configuration exactly as sent, once, for the import preview.
internal class RouteTransferReceiver(
    private val server: ServerSocket,
    random: SecureRandom,
    private val limits: RouteTransferLimits = routeTransferLimits(),
    private val onView: (RouteTransferReceiveView) -> Unit,
    private val onReceived: (String) -> Unit,
) : Closeable {
    private val lock = Any()
    private val receive: RouteTransferReceive = routeTransferReceiveStart(routeTransferSeed(random, limits))
    // Attempts and code renewals run here in turn, so a renewal never meets
    // an attempt in progress except one accepted but not yet started.
    private val worker = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "route-transfer-receive").apply { isDaemon = true }
    }
    private val acceptor = Thread(::acceptLoop, "route-transfer-accept").apply { isDaemon = true }
    private var closed = false
    private var attemptSocket: Socket? = null
    private var renewal: ScheduledFuture<*>? = null
    private var codeShownAt = 0L

    val port: Int get() = server.localPort

    fun start() {
        synchronized(lock) { codeShown() }
        publish()
        acceptor.start()
    }

    fun view(): RouteTransferReceiveView = synchronized(lock) {
        RouteTransferReceiveView(runCatching { revealRouteTransferCode(receive) }.getOrNull(), routeTransferReceiveState(receive))
    }

    private fun publish() { val view = view(); if (!isClosed()) onView(view) }

    private fun isClosed() = synchronized(lock) { closed }

    private fun acceptLoop() {
        while (!isClosed()) {
            val socket = try { server.accept() } catch (_: IOException) { break }
            val session = synchronized(lock) {
                if (closed || !routeTransferReceiveAccepts(receive)) null
                else try { routeTransferReceiveSession(receive) } catch (_: RouteTransferException) { null }
                    ?.also { attemptSocket = socket }
            }
            if (session == null) { closeQuietly(socket); continue }
            publish()
            try { worker.execute { attempt(socket, session) } } catch (_: Exception) { closeQuietly(socket) }
        }
    }

    private fun attempt(socket: Socket, session: RouteTransferSession) {
        try {
            socket.tcpNoDelay = true
            runRouteTransferSession(session, RouteTransferChannel(socket, limits.stepTimeoutMs))
        } catch (_: IOException) {
        } finally {
            closeQuietly(socket)
        }
        val ended = synchronized(lock) {
            attemptSocket = null
            if (closed) null else try { routeTransferReceiveEnd(receive, session) } catch (_: RouteTransferException) { null }
        }
        if (ended == null) { routeTransferSessionClose(session); return }
        when (ended.phase) {
            RouteTransferReceivePhase.DONE -> {
                val configuration = runCatching { revealRouteTransferConfiguration(session) }.getOrNull()
                routeTransferSessionClose(session)
                stopListening()
                publish()
                if (configuration != null) onReceived(configuration)
            }
            RouteTransferReceivePhase.EXHAUSTED -> { stopListening(); publish() }
            RouteTransferReceivePhase.LISTENING -> {
                synchronized(lock) {
                    if (ended.codeMismatched) codeShown()
                    else if (codeExpired()) renew()
                }
                publish()
            }
            RouteTransferReceivePhase.CLOSED -> Unit
        }
    }

    // Under lock: a new code is showing; renew it when its life ends.
    private fun codeShown() {
        codeShownAt = System.nanoTime()
        renewal?.cancel(false)
        renewal = try {
            worker.schedule({ renewWhenDue() }, limits.codeLifeMs, TimeUnit.MILLISECONDS)
        } catch (_: Exception) { null }
    }

    private fun renewWhenDue() {
        val renewed = synchronized(lock) { !closed && codeExpired() && renew() }
        if (renewed) publish()
    }

    // Under lock.
    private fun codeExpired() = System.nanoTime() - codeShownAt >= TimeUnit.MILLISECONDS.toNanos(limits.codeLifeMs)

    // Under lock. An attempt accepted but not yet ended keeps the code; its
    // end renews it when due.
    private fun renew(): Boolean = try {
        routeTransferReceiveRenewCode(receive)
        codeShown()
        true
    } catch (_: RouteTransferException) {
        false
    }

    private fun stopListening() {
        closeQuietly(server)
        synchronized(lock) { renewal?.cancel(false); renewal = null }
    }

    override fun close() {
        val socket = synchronized(lock) {
            if (closed) return
            closed = true
            renewal?.cancel(false)
            renewal = null
            routeTransferReceiveClose(receive)
            attemptSocket.also { attemptSocket = null }
        }
        closeQuietly(server)
        socket?.let(::closeQuietly)
        worker.shutdownNow()
    }
}

private fun closeQuietly(closeable: Closeable) { try { closeable.close() } catch (_: IOException) {} }
