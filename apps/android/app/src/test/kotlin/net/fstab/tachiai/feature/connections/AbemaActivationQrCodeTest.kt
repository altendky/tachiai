package net.fstab.tachiai.feature.connections

import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import net.fstab.tachiai.provider.abema.account.AbemaDeviceActivation
import org.junit.Assert.*
import org.junit.Test

// ABEMA's TV sign-in QR code (#1989): its complete verification link, only
// when the shared core accepts it.
class AbemaActivationQrCodeTest {
    private fun decode(qr: DeviceActivationQrCode): String {
        val scale = 4
        val width = qr.size * scale
        val pixels = IntArray(width * width) { index ->
            if (qr[(index % width) / scale, (index / width) / scale]) 0xff000000.toInt() else 0xffffffff.toInt()
        }
        return QRCodeReader().decode(BinaryBitmap(HybridBinarizer(RGBLuminanceSource(width, width, pixels)))).text
    }

    @Test fun abemasVerificationLinkRoundTripsUnchanged() {
        val uri = "https://abema.tv/device?user_code=ABCD1234&from=tv"
        val qr = createAbemaActivationQrCode(AbemaDeviceActivation(uri, "ABCD1234"))
        assertEquals(uri, decode(qr))
        assertEquals("AbemaActivationQrCode(redacted)", qr.toString())
        for (border in 0 until 4) for (position in 0 until qr.size) {
            assertFalse(qr[border, position]); assertFalse(qr[position, border])
        }
    }

    @Test fun anotherOrMalformedLinkMakesNoQrCode() {
        for (uri in listOf("http://abema.tv/device?user_code=A", "https://abema.tv.example/device", "https://example.com/abema.tv",
            "https://abema.tv/device#fragment", "intent://abema.tv/device", "https://abema.tv/device?code=a b", ""))
            assertThrows(IllegalArgumentException::class.java) { createAbemaActivationQrCode(AbemaDeviceActivation(uri, "A")) }
    }
}
