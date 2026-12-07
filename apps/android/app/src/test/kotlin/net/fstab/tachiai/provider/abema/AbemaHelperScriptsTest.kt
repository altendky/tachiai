package net.fstab.tachiai.provider.abema

import java.io.File
import net.fstab.tachiai.core.abemaRequestLimits
import net.fstab.tachiai.core.dashManifestLimits
import org.junit.Assert.*
import org.junit.Test

class AbemaHelperScriptsTest {
    private fun asset(name: String) = File("src/main/assets/abema/$name").readText()

    // Each helper request's time limit is the shared core's (#1258), the
    // value the app's guest and provider frame read too.
    @Test fun helperRequestsTakeTheCoresLimit() {
        val limit = abemaRequestLimits().requestMs
        assertEquals(limit, ABEMA_REQUEST_MS)
        for ((name, uses) in listOf("native-bootstrap.js" to 3, "metadata-runtime.js" to 2)) {
            val source = asset(name)
            assertEquals(name, uses, source.split("__ABEMA_REQUEST_MS__").size - 1)
            val script = abemaHelperScript(source)
            assertFalse(name, script.contains("__ABEMA_REQUEST_MS__"))
            assertEquals(name, source.replace("__ABEMA_REQUEST_MS__", limit.toString())
                .replace("__DASH_MANIFEST_BYTES__", dashManifestLimits().bytes.toString()), script)
        }
    }

    // The replay length read takes the core's manifest byte limit (#1276),
    // so it reads any manifest the players admit.
    @Test fun theManifestReadTakesTheCoresByteLimit() {
        val source = asset("metadata-runtime.js")
        assertEquals(1, source.split("__DASH_MANIFEST_BYTES__").size - 1)
        val script = abemaHelperScript(source)
        assertFalse(script.contains("__DASH_MANIFEST_BYTES__"))
        assertTrue(script.contains("parseManifestSeconds, null, ${dashManifestLimits().bytes}, 7000)"))
    }

    @Test fun aScriptWithoutTheTokenIsRefused() {
        assertThrows(IllegalArgumentException::class.java) { abemaHelperScript("setTimeout(stop, 15000);") }
    }
}
