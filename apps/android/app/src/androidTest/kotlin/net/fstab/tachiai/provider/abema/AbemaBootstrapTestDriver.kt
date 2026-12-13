package net.fstab.tachiai.provider.abema

import android.app.Instrumentation
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import java.util.concurrent.Executors
import net.fstab.tachiai.core.AbemaBootstrapSlotAccount

/**
 * Kotlin's driver for an owned bootstrap page in a test WebView (#1300): the
 * page waits for it after its identity. Call [poll] from the test's wait loop.
 */
internal class AbemaBootstrapTestDriver(private val instrumentation: Instrumentation, view: () -> WebView?, nonce: String,
    source: AbemaBootstrapSource, slotAccount: AbemaBootstrapSlotAccount? = null) {
    private val worker = Executors.newSingleThreadExecutor()
    private val driver = AbemaBootstrapDriver(source, AbemaBootstrapWebPage(view, "__tachiaiNative_$nonce"),
        AbemaBootstrapHandlerMain(Handler(Looper.getMainLooper())), worker, { true }, { slotAccount })

    fun poll() = instrumentation.runOnMainSync { driver.start() }

    fun close() {
        instrumentation.runOnMainSync { driver.close() }
        worker.shutdownNow()
    }
}
