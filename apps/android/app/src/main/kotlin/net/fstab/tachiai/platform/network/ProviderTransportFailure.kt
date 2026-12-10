package net.fstab.tachiai.platform.network

import java.io.IOException
import java.io.InterruptedIOException
import java.io.EOFException
import java.net.ConnectException
import java.net.ProtocolException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.nio.channels.ClosedChannelException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import net.fstab.tachiai.core.TransportExceptionKind
import net.fstab.tachiai.core.TransportFailure
import net.fstab.tachiai.core.TransportOperation
import net.fstab.tachiai.core.TransportPhase
import net.fstab.tachiai.core.TransportRecord
import net.fstab.tachiai.core.routeTransportRetryable
import net.fstab.tachiai.core.transportErrorRecord

// The shared core's transport vocabulary. The exception kind and operation
// are diagnostic-only detail: they never participate in retry/admission
// decisions and cannot distinguish socket reset/closure from private messages.
// ROUTE_REFUSED: our own loopback route refused the CONNECT; the bridge logs the reason.
internal typealias ProviderTransportFailure = TransportFailure
internal typealias ProviderTransportPhase = TransportPhase
internal typealias ProviderTransportExceptionKind = TransportExceptionKind
internal typealias ProviderTransportOperation = TransportOperation

// Request-local evidence only. A timeout without a known pre-TLS phase is not
// proof of route availability failure. HTTP/provider outcomes are separate.
internal data class ProviderTransportEvidence(
    val failure: ProviderTransportFailure,
    val phase: ProviderTransportPhase = ProviderTransportPhase.UNKNOWN,
    val localCancellationRequested: Boolean = false,
    val exceptionKind: ProviderTransportExceptionKind = ProviderTransportExceptionKind.UNKNOWN,
    val operation: ProviderTransportOperation = ProviderTransportOperation.UNKNOWN,
    val phaseAvailable: Boolean = false,
    val proxyPresent: Boolean = false,
) {
    // The shared core's classification (R3); diagnostic details never take part.
    val retryableAvailability: Boolean get() = routeTransportRetryable(toRouteCore())
}

internal interface ProviderTransportFailureCarrier {
    val transportFailure: ProviderTransportEvidence?
}

// No original exception, URL, response, headers or private message is retained.
internal class ProviderTransportException(val evidence: ProviderTransportEvidence) :
    IOException(if (evidence.exceptionKind == ProviderTransportExceptionKind.ROUTE_REFUSED) "Route refused connection"
        else "Routed HTTPS request failed"), ProviderTransportFailureCarrier {
    override val transportFailure get() = evidence
}

// The record as the shared core sees it, and back.
internal fun ProviderTransportEvidence.toCore() = TransportRecord(failure, phase, localCancellationRequested,
    exceptionKind, operation, phaseAvailable, proxyPresent)
internal fun TransportRecord.toEvidence() = ProviderTransportEvidence(failure, phase, localCancellation,
    exceptionKind, operation, phaseAvailable, proxyPresent)

// The platform's error classes as the shared core's neutral kinds, in this
// order of precedence: subclasses before the classes they extend.
internal fun providerTransportExceptionKind(error: Throwable): ProviderTransportExceptionKind = when (error) {
    is SSLHandshakeException -> ProviderTransportExceptionKind.TLS_HANDSHAKE
    is SSLPeerUnverifiedException -> ProviderTransportExceptionKind.TLS_PEER
    is SSLException -> ProviderTransportExceptionKind.TLS_OTHER
    is UnknownHostException -> ProviderTransportExceptionKind.DNS
    is ConnectException -> ProviderTransportExceptionKind.CONNECT
    is SocketTimeoutException -> ProviderTransportExceptionKind.SOCKET_TIMEOUT
    is ProtocolException -> ProviderTransportExceptionKind.PROTOCOL
    is EOFException -> ProviderTransportExceptionKind.EOF
    is SocketException -> ProviderTransportExceptionKind.SOCKET
    is ClosedChannelException -> ProviderTransportExceptionKind.CHANNEL_CLOSED
    is InterruptedIOException -> ProviderTransportExceptionKind.INTERRUPTED_IO
    is IOException -> ProviderTransportExceptionKind.IO
    else -> ProviderTransportExceptionKind.OTHER
}

// The evidence an error carries, or its kind's by the shared core's rule
// (transport_error_record).
internal fun providerTransportEvidence(error: Throwable): ProviderTransportEvidence =
    (error as? ProviderTransportFailureCarrier)?.transportFailure ?: transportErrorRecord(
        providerTransportExceptionKind(error)).toEvidence()

// OkHttp's only report of the status our own loopback route answered a
// CONNECT with: exactly a plain IOException with this message. The shared
// core decides what the status means (route_connect_answer).
private val routeConnectMessage = Regex("Unexpected response code for CONNECT: ([0-9]{3})")
internal fun routeConnectStatus(error: Throwable): Int? = if (error.javaClass != IOException::class.java) null
    else error.message?.let(routeConnectMessage::matchEntire)?.groupValues?.get(1)?.toInt()
