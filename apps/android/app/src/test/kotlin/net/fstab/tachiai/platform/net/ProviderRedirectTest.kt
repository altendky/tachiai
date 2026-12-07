package net.fstab.tachiai.platform.net

import java.net.HttpURLConnection
import java.net.URL
import org.junit.Assert.assertThrows
import org.junit.Test

class ProviderRedirectTest {
    private fun answer(location: String?) = object : HttpURLConnection(URL("https://provider.example.test/")) {
        override fun connect() = Unit
        override fun disconnect() = Unit
        override fun usingProxy() = false
        override fun getHeaderField(name: String?) = if (name.equals("Location", true)) location else null
    }

    @Test fun aRedirectNamingALocationIsRefusedAsARequestWithoutAnAnswer() {
        for (status in listOf(301, 302, 303, 307, 308))
            assertThrows(ProviderRedirectRefused::class.java) { refuseProviderRedirect(answer("https://elsewhere.example.test/"), status) }
    }

    @Test fun otherAnswersKeepTheirStatus() {
        for (status in listOf(200, 206, 300, 304, 404, 500)) refuseProviderRedirect(answer("https://elsewhere.example.test/"), status)
        for (status in listOf(301, 302, 307)) refuseProviderRedirect(answer(null), status)
    }
}
