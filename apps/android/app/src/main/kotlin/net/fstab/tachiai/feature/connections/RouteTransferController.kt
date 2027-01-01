package net.fstab.tachiai.feature.connections

import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import net.fstab.tachiai.core.RouteSettingsLine
import net.fstab.tachiai.core.RouteTransferQr
import net.fstab.tachiai.core.RouteTransferReceivePhase
import net.fstab.tachiai.core.routeTransferCodeNormalize
import net.fstab.tachiai.core.routeTransferLimits
import net.fstab.tachiai.core.routeTransferQrParse
import net.fstab.tachiai.core.routeTransferQrText
import net.fstab.tachiai.model.routeImportUnreadableText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.platform.network.CONNECTION_IMPORT_TIMEOUT_MS
import net.fstab.tachiai.platform.network.ConnectionImportFailure
import net.fstab.tachiai.platform.network.ConnectionProfileStore
import net.fstab.tachiai.platform.network.ConnectionSummary
import net.fstab.tachiai.platform.network.NsdRouteTransferCandidates
import net.fstab.tachiai.platform.network.RouteTransferAdvertisement
import net.fstab.tachiai.platform.network.RouteTransferCandidates
import net.fstab.tachiai.platform.network.RouteTransferOutcome
import net.fstab.tachiai.platform.network.RouteTransferReceiveView
import net.fstab.tachiai.platform.network.RouteTransferReceiver
import net.fstab.tachiai.platform.network.WireGuardRouteProtocol
import net.fstab.tachiai.platform.network.checkConnectionImportUri
import net.fstab.tachiai.platform.network.parseConnectionProfile
import net.fstab.tachiai.platform.network.readConnectionUri
import net.fstab.tachiai.platform.network.releaseQuietly
import net.fstab.tachiai.platform.network.routeTransferLanAddress
import net.fstab.tachiai.platform.network.routeTransferMulticastLock
import net.fstab.tachiai.platform.network.sendRouteTransfer
import net.fstab.tachiai.platform.network.sendRouteTransferToFirst

internal enum class RouteTransferPanel { RECEIVE, SEND }
internal enum class RouteTransferSendStep { CHOOSE, CODE, SCAN }

// The receivers a typed code tries, at most; each wrong one costs that
// receiver a code (route-transfer.md, "Finding the receiver").
private const val MAX_RECEIVERS = 3

// The Routes page's Receive from another device and Send to another device
// (#2041). Compose state on the main thread; sockets, discovery and file reads
// on its own threads. The code, the QR text and the configuration live only in
// memory while a panel is open: never in saved state, intents or logs.
internal class RouteTransferController(
    private val context: Context,
    private val store: ConnectionProfileStore,
    private val packageName: String,
    // The received configuration, exactly as sent, for the import preview.
    private val onReceived: (String) -> Unit,
    // Asks for a runtime permission and reports whether it was granted.
    private val requestPermission: (String, (Boolean) -> Unit) -> Unit,
    private val localNetworkNeeded: () -> Boolean,
) {
    private val handler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val sender = Executors.newSingleThreadExecutor()
    private val callbacks = Executors.newSingleThreadExecutor()
    private val random = SecureRandom()
    private val limits = routeTransferLimits()

    var panel by mutableStateOf<RouteTransferPanel?>(null)
        private set

    // Receive.
    var receiveView by mutableStateOf<RouteTransferReceiveView?>(null)
        private set
    var receiveQrText by mutableStateOf<String?>(null)
        private set
    var receiveMessage by mutableStateOf<String?>(null)
        private set
    private var receiveGeneration = 0
    private var receiving: ReceiveResources? = null

    // Send.
    var sendStep by mutableStateOf(RouteTransferSendStep.CHOOSE)
        private set
    var sendBusy by mutableStateOf(false)
        private set
    var sendMessage by mutableStateOf<String?>(null)
        private set
    var sent by mutableStateOf(false)
        private set
    var warning by mutableStateOf<ConnectionSummary?>(null)
        private set
    val hasCamera: Boolean = context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    // The configuration to send: dropped once sent, cancelled or the panel closes.
    private var configuration: String? = null
    private val sendGeneration = AtomicInteger()
    @Volatile private var sendSocket: Socket? = null
    @Volatile private var sendCandidates: Closeable? = null
    private var fileSignal: CancellationSignal? = null

    private fun post(action: () -> Unit) { handler.post(action) }

    // Receive from another device.

    fun openReceive() {
        closePanel()
        panel = RouteTransferPanel.RECEIVE
        val generation = receiveGeneration
        withLocalNetwork { granted ->
            if (generation != receiveGeneration || panel != RouteTransferPanel.RECEIVE) return@withLocalNetwork
            if (granted) startReceive() else receiveMessage = RouteSettingsLine.LocalNetworkDenied.render()
        }
    }

    private class ReceiveResources(val receiver: RouteTransferReceiver?, val advertisement: RouteTransferAdvertisement?,
        val lock: WifiManager.MulticastLock?) {
        fun stopAdvertising() { advertisement?.close(); lock?.releaseQuietly() }
        fun close() { receiver?.close(); stopAdvertising() }
    }

    private fun startReceive() {
        val generation = receiveGeneration
        val current = { generation == receiveGeneration && panel == RouteTransferPanel.RECEIVE }
        worker.execute {
            val address = routeTransferLanAddress(context)
            val server = if (address == null) null else try { ServerSocket(0) } catch (_: IOException) { null }
            if (address == null || server == null) {
                post { if (current()) receiveMessage = RouteSettingsLine.ReceiveUnavailable.render() }
                return@execute
            }
            val receiver = RouteTransferReceiver(server, random, limits,
                onView = { view -> post { if (current()) showReceive(view, address, server.localPort) } },
                onReceived = { text -> post { if (current()) finishReceive(text) } })
            val lock = routeTransferMulticastLock(context)
            val advertisement = RouteTransferAdvertisement(context, server.localPort, random) { denied ->
                post {
                    if (!current()) return@post
                    stopReceive()
                    receiveMessage = (if (denied) RouteSettingsLine.LocalNetworkDenied else RouteSettingsLine.ReceiveUnavailable).render()
                }
            }
            val resources = ReceiveResources(receiver, advertisement, lock)
            post {
                if (current() && receiving == null) { receiving = resources; receiver.start() }
                else worker.execute { resources.close() }
            }
        }
    }

    private fun showReceive(view: RouteTransferReceiveView, address: String, port: Int) {
        receiveView = view
        receiveQrText = view.code?.let { routeTransferQrText(it, address, port) }
        // Exhausted: the receiver stopped listening; stop advertising too.
        if (view.state.phase != RouteTransferReceivePhase.LISTENING) receiving?.stopAdvertising()
    }

    private fun finishReceive(configuration: String) {
        closePanel()
        onReceived(configuration)
    }

    private fun stopReceive() {
        receiveGeneration++
        receiving?.let { resources -> receiving = null; worker.execute { resources.close() } }
        receiveView = null
        receiveQrText = null
    }

    // Send to another device.

    fun openSend() {
        closePanel()
        panel = RouteTransferPanel.SEND
    }

    fun sendFile(uri: Uri) {
        if (panel != RouteTransferPanel.SEND) return
        val signal = CancellationSignal()
        fileSignal?.cancel()
        fileSignal = signal
        val deadline = SystemClock.elapsedRealtime() + CONNECTION_IMPORT_TIMEOUT_MS
        choose(signal) {
            checkConnectionImportUri(uri, packageName)
            admitted(readConnectionUri(context.contentResolver, uri, signal, deadline))
        }
        handler.postDelayed({
            if (fileSignal === signal && sendBusy) {
                signal.cancel(); fileSignal = null; sendBusy = false
                sendMessage = RouteSettingsLine.FileImportTimedOut.render()
            }
        }, CONNECTION_IMPORT_TIMEOUT_MS)
    }

    fun sendPasted(text: String) { choose { admitted(text.toByteArray(Charsets.UTF_8)) } }

    fun chooseSaved(route: ConnectionSummary) {
        if (route.kind.id == WireGuardRouteProtocol.kind.id) warning = route else sendSaved(route)
    }

    fun dismissWarning() { warning = null }

    fun sendSaved(route: ConnectionSummary) {
        warning = null
        choose { store.selected(route.id).configuration }
    }

    // A file or pasted text is checked the way an import checks it, so a
    // configuration the other device cannot preview is refused here with the
    // import's message; the text sent is exactly as given.
    private fun admitted(bytes: ByteArray): String {
        parseConnectionProfile(bytes)
        return Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
    }

    private fun choose(signal: CancellationSignal? = null, read: () -> String) {
        val generation = sendGeneration.incrementAndGet()
        sendBusy = true
        sendMessage = null
        worker.execute {
            val result = try { Result.success(read()) } catch (error: Exception) { Result.failure(error) }
            post {
                if (generation != sendGeneration.get() || panel != RouteTransferPanel.SEND) return@post
                if (signal != null) { if (fileSignal !== signal) return@post; fileSignal = null }
                sendBusy = false
                result.fold(onSuccess = {
                    configuration = it
                    sent = false
                    sendStep = RouteTransferSendStep.CODE
                }, onFailure = {
                    sendMessage = (it as? ConnectionImportFailure)?.message ?: routeImportUnreadableText().render()
                })
            }
        }
    }

    fun codeValid(typed: String): Boolean = routeTransferCodeNormalize(typed) != null

    fun sendTyped(typed: String) {
        val code = routeTransferCodeNormalize(typed) ?: return
        withLocalNetwork { granted -> if (granted) attempt(code, null) else sendMessage = RouteSettingsLine.LocalNetworkDenied.render() }
    }

    fun scan() {
        if (!hasCamera || configuration == null) return
        sendMessage = null
        requestPermission(android.Manifest.permission.CAMERA) { granted ->
            if (panel != RouteTransferPanel.SEND || configuration == null) return@requestPermission
            if (granted) sendStep = RouteTransferSendStep.SCAN else sendMessage = RouteSettingsLine.CameraDenied.render()
        }
    }

    fun closeScanner() { if (sendStep == RouteTransferSendStep.SCAN) sendStep = RouteTransferSendStep.CODE }

    // A scanned text from the camera; anything but a route transfer QR code
    // is ignored and scanning goes on.
    fun scanned(text: String): Boolean {
        if (sendStep != RouteTransferSendStep.SCAN) return false
        val qr = routeTransferQrParse(text) ?: return false
        sendStep = RouteTransferSendStep.CODE
        withLocalNetwork { granted -> if (granted) attempt(qr.code, qr) else sendMessage = RouteSettingsLine.LocalNetworkDenied.render() }
        return true
    }

    private fun attempt(code: String, qr: RouteTransferQr?) {
        val text = configuration ?: return
        if (sendBusy || panel != RouteTransferPanel.SEND) return
        val generation = sendGeneration.incrementAndGet()
        sendBusy = true
        sendMessage = null
        sender.execute {
            val cancelled = { generation != sendGeneration.get() }
            var discovery: NsdRouteTransferCandidates? = null
            var lock: WifiManager.MulticastLock? = null
            val outcome = try {
                val candidates = if (qr != null) single(InetSocketAddress(InetAddress.getByName(qr.host), qr.port))
                    else {
                        lock = routeTransferMulticastLock(context)
                        NsdRouteTransferCandidates(context, callbacks).also { discovery = it; sendCandidates = it }
                    }
                if (cancelled()) RouteTransferOutcome.NOT_FOUND
                else sendRouteTransferToFirst(candidates, limits.stepTimeoutMs, MAX_RECEIVERS,
                    attempt = { address -> sendRouteTransfer(address, code, text, random, limits) { sendSocket = it } },
                    cancelled = cancelled)
            } catch (_: IOException) {
                RouteTransferOutcome.NOT_FOUND
            } finally {
                sendSocket = null
                sendCandidates = null
                discovery?.close()
                lock?.releaseQuietly()
            }
            val denied = discovery?.permissionDenied == true
            post {
                if (cancelled() || panel != RouteTransferPanel.SEND) return@post
                sendBusy = false
                sendMessage = when (outcome) {
                    RouteTransferOutcome.SENT -> {
                        // Keep nothing new: the file or pasted text is dropped.
                        configuration = null
                        sent = true
                        RouteSettingsLine.RouteSent
                    }
                    RouteTransferOutcome.CODE_MISMATCH -> RouteSettingsLine.SendCodeMismatch
                    RouteTransferOutcome.NOT_FOUND ->
                        if (denied) RouteSettingsLine.LocalNetworkDenied else RouteSettingsLine.ReceiverNotFound
                }.render()
            }
        }
    }

    private fun single(address: InetSocketAddress): RouteTransferCandidates {
        var offered = false
        return RouteTransferCandidates { if (offered) null else address.also { offered = true } }
    }

    // Stops an attempt in progress (the screen left): its connection closes.
    private fun cancelAttempt() {
        sendGeneration.incrementAndGet()
        fileSignal?.cancel()
        fileSignal = null
        sendSocket?.let { socket -> try { socket.close() } catch (_: IOException) {} }
        sendCandidates?.close()
        sendBusy = false
    }

    private fun withLocalNetwork(then: (Boolean) -> Unit) {
        if (!localNetworkNeeded()) then(true)
        else requestPermission(net.fstab.tachiai.platform.network.LOCAL_NETWORK_PERMISSION, then)
    }

    // Cancel, back, or the Routes page left.
    fun closePanel() {
        stopReceive()
        receiveMessage = null
        receiveView = null
        cancelAttempt()
        configuration = null
        sendStep = RouteTransferSendStep.CHOOSE
        sendMessage = null
        sent = false
        warning = null
        panel = null
    }

    // The Activity stopped: nothing listens or sends while the page is not
    // showing. A file being chosen keeps the Send panel open.
    fun onStop() {
        if (panel == RouteTransferPanel.RECEIVE) closePanel()
        else if (sendBusy && fileSignal == null) { cancelAttempt(); sendMessage = null }
    }

    fun destroy() {
        closePanel()
        handler.removeCallbacksAndMessages(null)
        worker.shutdown()
        sender.shutdownNow()
        callbacks.shutdownNow()
    }
}
