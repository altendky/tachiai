package net.fstab.tachiai.feature.connections

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.common.BitMatrix
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import net.fstab.tachiai.core.twitchActivationQr

// A device sign-in's QR code (Twitch's activation, ABEMA's TV sign-in, #1989).
// Transient local modules only: never saved, logged, or sent to an image service.
internal open class DeviceActivationQrCode(private val modules: BitMatrix) {
    val size: Int get() = modules.width
    operator fun get(x: Int, y: Int): Boolean = modules[x, y]
    override fun toString() = "DeviceActivationQrCode(redacted)"
}

// The link as QR modules, with the shared core's quiet zone and error
// correction (#1491).
internal fun deviceActivationQrModules(uri: String): BitMatrix {
    val encoding = twitchActivationQr()
    return QRCodeWriter().encode(uri, BarcodeFormat.QR_CODE, 0, 0,
        mapOf(EncodeHintType.MARGIN to encoding.margin.toInt(),
            EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.valueOf(encoding.errorCorrection.name)))
}

// The QR code at most maxSize wide, with help above it when given, or the
// unavailable line, if any, when it could not be made or does not fit.
@Composable
internal fun <T : Any> DeviceActivationQr(activation: T, label: String, unavailable: String?, help: String? = null,
    maxSize: Dp = 320.dp, modifier: Modifier = Modifier, encode: (T) -> DeviceActivationQrCode) {
    val qr = remember(activation, encode) {
        try { encode(activation) } catch (_: Exception) { null }
    }
    val availablePixels = with(LocalDensity.current) { maxSize.roundToPx() }
    if (qr == null || availablePixels < qr.size) {
        unavailable?.let { Text(it) }
        return
    }
    help?.let { Text(it) }
    Box(modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Canvas(Modifier.widthIn(max = maxSize).fillMaxWidth().aspectRatio(1f)
            .semantics { contentDescription = label }) {
            drawRect(Color.White)
            val modulePixels = size.minDimension.toInt() / qr.size
            if (modulePixels > 0) {
                val originX = ((size.width.toInt() - modulePixels * qr.size) / 2).toFloat()
                val originY = ((size.height.toInt() - modulePixels * qr.size) / 2).toFloat()
                val moduleSize = Size(modulePixels.toFloat(), modulePixels.toFloat())
                for (y in 0 until qr.size) for (x in 0 until qr.size) {
                    if (qr[x, y]) drawRect(Color.Black,
                        Offset(originX + x * modulePixels, originY + y * modulePixels), moduleSize)
                }
            }
        }
    }
}
