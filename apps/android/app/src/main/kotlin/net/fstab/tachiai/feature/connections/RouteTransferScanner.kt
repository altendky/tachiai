package net.fstab.tachiai.feature.connections

import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.Executors
import net.fstab.tachiai.core.RouteSettingsLine

// Scan QR code on Send to another device (#2041): CameraX's preview and
// frames, decoded on the device by ZXing, with no Google Play services. Frames
// and decoded text stay in memory; onText gets each decoded text on the main
// thread until it returns true (a route transfer QR code).
@Composable
internal fun RouteTransferScanner(onText: (String) -> Boolean) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val currentOnText = rememberUpdatedState(onText)
    val preview = remember { PreviewView(context) }
    DisposableEffect(lifecycleOwner) {
        val analyzer = Executors.newSingleThreadExecutor()
        val main = ContextCompat.getMainExecutor(context)
        val future = ProcessCameraProvider.getInstance(context)
        var provider: ProcessCameraProvider? = null
        var disposed = false
        var done = false
        future.addListener({
            if (disposed) return@addListener
            val cameras = runCatching { future.get() }.getOrNull() ?: return@addListener
            provider = cameras
            val selector = listOf(CameraSelector.DEFAULT_BACK_CAMERA, CameraSelector.DEFAULT_FRONT_CAMERA)
                .firstOrNull { runCatching { cameras.hasCamera(it) }.getOrDefault(false) } ?: return@addListener
            val shown = Preview.Builder().build().also { it.surfaceProvider = preview.surfaceProvider }
            val analysis = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
            val reader = QRCodeReader()
            analysis.setAnalyzer(analyzer) { image ->
                val text = try { decode(reader, image) } finally { image.close() }
                if (text != null) main.execute {
                    if (!disposed && !done && currentOnText.value(text)) done = true
                }
            }
            runCatching {
                cameras.unbindAll()
                cameras.bindToLifecycle(lifecycleOwner, selector, shown, analysis)
            }
        }, main)
        onDispose {
            disposed = true
            provider?.unbindAll()
            analyzer.shutdown()
        }
    }
    AndroidView({ preview }, Modifier.widthIn(max = 480.dp).fillMaxWidth().aspectRatio(3f / 4f)
        .semantics { contentDescription = RouteSettingsLine.ScanQrCode.render() })
}

private val QR_HINTS = mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE))

// The frame's luminance (its first plane) as a QR code's text, or null.
private fun decode(reader: QRCodeReader, image: ImageProxy): String? {
    val plane = image.planes.firstOrNull() ?: return null
    if (plane.pixelStride != 1) return null
    val buffer = plane.buffer.duplicate()
    val bytes = ByteArray(buffer.remaining()).also(buffer::get)
    val rows = (bytes.size + plane.rowStride - 1) / plane.rowStride
    if (rows < image.height || plane.rowStride < image.width) return null
    return try {
        val source = PlanarYUVLuminanceSource(bytes, plane.rowStride, rows, 0, 0, image.width, image.height, false)
        reader.decode(BinaryBitmap(HybridBinarizer(source)), QR_HINTS).text
    } catch (_: ReaderException) {
        null
    } catch (_: IllegalArgumentException) {
        null
    } finally {
        reader.reset()
    }
}
