package net.fstab.tachiai.feature.connections

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.net.toUri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.concurrent.Executors
import net.fstab.tachiai.core.render
import net.fstab.tachiai.feature.presentation.TachiaiPrototypeTheme
import net.fstab.tachiai.model.routeImportUnreadableText
import net.fstab.tachiai.platform.network.ConnectionImportFailure
import net.fstab.tachiai.platform.network.ConnectionProfile
import net.fstab.tachiai.platform.network.ConnectionProfileStore
import net.fstab.tachiai.platform.network.ConnectionSummary
import net.fstab.tachiai.platform.network.connectionProfileStore
import net.fstab.tachiai.platform.network.checkConnectionImportUri
import net.fstab.tachiai.platform.network.connectionImportUri
import net.fstab.tachiai.platform.network.parseConnectionProfile
import net.fstab.tachiai.core.RouteSettingsLine
import net.fstab.tachiai.core.RouteSetupService
import net.fstab.tachiai.core.routeSetupUrl
import net.fstab.tachiai.platform.network.readConnectionUri
import net.fstab.tachiai.platform.network.CONNECTION_IMPORT_TIMEOUT_MS
import net.fstab.tachiai.platform.network.localNetworkPermissionNeeded

// Import-only entry point. It never connects, loads provider scripts or handles account credentials.
class ConnectionProfilesActivity : ComponentActivity() {
    private val worker = Executors.newSingleThreadExecutor()
    private val reader = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private var importSignal: CancellationSignal? = null
    private lateinit var store: ConnectionProfileStore
    private var revision = 0L
    private var draft by mutableStateOf<ConnectionProfile?>(null)
    private var profiles by mutableStateOf(emptyList<ConnectionSummary>())
    private var busy by mutableStateOf(false)
    private var message by mutableStateOf<String?>(null)
    private val picker = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> uri?.let(::importFile) }
    // Send to another device's file, read the way an import reads it (#2041).
    private val sendPicker = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> uri?.let(transfer::sendFile) }
    private var permissionResult: ((Boolean) -> Unit)? = null
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        permissionResult.also { permissionResult = null }?.invoke(granted)
    }
    private lateinit var transfer: RouteTransferController

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        store = connectionProfileStore(this)
        transfer = RouteTransferController(this, store, packageName,
            // The received text goes to the import preview exactly as Paste's does.
            onReceived = { text -> loadDraft { parseConnectionProfile(text.toByteArray(Charsets.UTF_8)) } },
            requestPermission = { name, result ->
                if (checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED) result(true)
                else { permissionResult = result; permission.launch(name) }
            },
            localNetworkNeeded = { localNetworkPermissionNeeded(this) })
        onBackPressedDispatcher.addCallback(this) {
            when {
                transfer.panel == RouteTransferPanel.SEND && transfer.sendStep == RouteTransferSendStep.SCAN -> transfer.closeScanner()
                transfer.panel != null -> transfer.closePanel()
                draft != null -> discard()
                else -> finish()
            }
        }
        setContent {
            TachiaiPrototypeTheme {
                when (transfer.panel) {
                    RouteTransferPanel.RECEIVE -> RouteTransferReceiveScreen(transfer.receiveView, transfer.receiveQrText,
                        transfer.receiveMessage, transfer::closePanel)
                    RouteTransferPanel.SEND -> RouteTransferSendScreen(transfer.sendStep, profiles, transfer.sendBusy,
                        transfer.sendMessage, transfer.sent, transfer.warning, transfer.hasCamera, transfer::codeValid,
                        onFile = { sendPicker.launch(arrayOf("*/*")) }, onPasted = transfer::sendPasted,
                        onSaved = transfer::chooseSaved, onSendAnyway = transfer::sendSaved,
                        onDismissWarning = transfer::dismissWarning, onSend = transfer::sendTyped, onScan = transfer::scan,
                        onCloseScanner = transfer::closeScanner, scanner = { RouteTransferScanner(transfer::scanned) },
                        onCancel = transfer::closePanel)
                    null -> ConnectionProfilesScreen(profiles, draft, busy, message, ::openProton, ::openWindscribe,
                        { picker.launch(arrayOf("*/*")) },
                        { text -> loadDraft { parseConnectionProfile(text.toByteArray(Charsets.UTF_8)) } },
                        ::save, ::discard, ::remove, ::finish,
                        onReceive = { message = null; transfer.openReceive() }, onSend = { message = null; transfer.openSend() })
                }
            }
        }
        consumeIntent(intent)
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); consumeIntent(intent) }

    private fun consumeIntent(delivered: Intent) {
        // Remove incoming URI/extras before state saving or any navigation; never persist the raw intent.
        setIntent(Intent(this, ConnectionProfilesActivity::class.java))
        transfer.closePanel()
        discard()
        val uri = try { connectionImportUri(delivered, packageName) } catch (_: Exception) {
            message = RouteSettingsLine.HandoffUnreadable.render()
            refresh(); return
        }
        if (uri != null) importFile(uri) else {
            if (delivered.action == null) message = RouteSettingsLine.ReadyToImport.render()
            refresh()
        }
    }

    private fun importFile(uri: Uri) {
        val signal = CancellationSignal()
        val deadline = SystemClock.elapsedRealtime() + CONNECTION_IMPORT_TIMEOUT_MS
        loadDraft(signal) {
            checkConnectionImportUri(uri, packageName)
            parseConnectionProfile(readConnectionUri(contentResolver, uri, signal, deadline))
        }
    }

    private fun loadDraft(signal: CancellationSignal? = null, parse: () -> ConnectionProfile) {
        importSignal?.cancel()
        val current = ++revision
        importSignal = signal
        draft = null; message = null; busy = true
        val timeout = Runnable {
            if (revision == current && busy) {
                revision++; busy = false; signal?.cancel(); importSignal = null
                message = RouteSettingsLine.FileImportTimedOut.render()
            }
        }
        if (signal != null) handler.postDelayed(timeout, CONNECTION_IMPORT_TIMEOUT_MS)
        (if (signal == null) worker else reader).execute {
            val result = try { Result.success(parse()) } catch (error: Exception) { Result.failure(error) }
            runOnUiThread {
                handler.removeCallbacks(timeout)
                if (revision != current || isDestroyed) return@runOnUiThread
                busy = false; importSignal = null
                result.fold(onSuccess = { draft = it; message = RouteSettingsLine.ReviewBeforeSaving.render() },
                    onFailure = { message = (it as? ConnectionImportFailure)?.message
                        ?: routeImportUnreadableText().render() })
            }
        }
        refresh()
    }

    private fun refresh() {
        worker.execute {
            val result = runCatching { store.summaries() }
            runOnUiThread {
                if (!isDestroyed) result.fold(onSuccess = { profiles = it },
                    onFailure = { message = RouteSettingsLine.SavedRoutesUnreadable.render() })
            }
        }
    }

    private fun save(name: String) {
        val imported = draft ?: return
        if (busy) return
        val current = ++revision
        busy = true
        worker.execute {
            val result = runCatching { store.add(name, imported) }
            runOnUiThread {
                if (revision != current || isDestroyed) return@runOnUiThread
                busy = false
                result.fold(onSuccess = { profiles = it; draft = null; message = RouteSettingsLine.Saved.render() },
                    onFailure = { message = RouteSettingsLine.SaveFailed.render() })
            }
        }
    }

    private fun remove(id: String) {
        if (busy) return
        val current = ++revision
        busy = true
        worker.execute {
            val result = runCatching { store.remove(id) }
            runOnUiThread {
                if (revision != current || isDestroyed) return@runOnUiThread
                busy = false
                result.fold(onSuccess = { profiles = it; message = RouteSettingsLine.Deleted.render() },
                    onFailure = { message = RouteSettingsLine.DeleteFailed.render() })
            }
        }
    }

    private fun discard() { revision++; importSignal?.cancel(); importSignal = null; draft = null; busy = false }

    private fun openProton() {
        try { startActivity(Intent(Intent.ACTION_VIEW, routeSetupUrl(RouteSetupService.PROTON).toUri())) }
        catch (_: Exception) { message = RouteSettingsLine.ProtonUnavailable.render() }
    }

    private fun openWindscribe() {
        try { startActivity(Intent(Intent.ACTION_VIEW, routeSetupUrl(RouteSetupService.WINDSCRIBE).toUri())) }
        catch (_: Exception) { message = RouteSettingsLine.WindscribeUnavailable.render() }
    }

    override fun onStop() { transfer.onStop(); super.onStop() }

    override fun onDestroy() {
        transfer.destroy()
        discard(); handler.removeCallbacksAndMessages(null); reader.shutdownNow(); worker.shutdownNow(); super.onDestroy()
    }
}
