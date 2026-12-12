package net.fstab.tachiai.feature.connections

import android.content.ComponentName
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import net.fstab.tachiai.provider.abema.account.AbemaApprovalSlots
import java.util.UUID
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

// Real WebView profiles (#1467): what per-instance approval profiles rely on.
// Two throwaway profiles in this test process, a synthetic cookie on a reserved
// test domain, and no provider page, account or route. WebView keeps a loaded
// profile until its process ends and refuses to delete it, so each run deletes
// the previous runs' throwaway profiles, which this process has not loaded.
class AbemaApprovalProfilesDeviceTest {
    private val url = "https://profile-check.invalid/"

    private fun <T> onMain(block: () -> T): T {
        var result: Result<T>? = null
        InstrumentationRegistry.getInstrumentation().runOnMainSync { result = runCatching(block) }
        return checkNotNull(result).getOrThrow()
    }

    @Test fun eachProfileKeepsItsOwnCookiesAndServiceWorkers() = onMain {
        assumeTrue("WebView without MULTI_PROFILE", WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
        val store = ProfileStore.getInstance()
        for (stale in store.allProfileNames.filter { it.startsWith(PREFIX) }) assertTrue(store.deleteProfile(stale))
        assertFalse(store.allProfileNames.any { it.startsWith(PREFIX) })
        val names = List(2) { "$PREFIX${UUID.randomUUID()}" }
        val (first, second) = names.map(store::getOrCreateProfile)
        assertTrue(store.allProfileNames.containsAll(names))
        // A cookie set in one profile is not in another, nor in the default profile.
        first.cookieManager.setAcceptCookie(true)
        first.cookieManager.setCookie(url, "profile-check=1")
        assertNotNull(first.cookieManager.getCookie(url))
        assertNull(second.cookieManager.getCookie(url))
        assertNull(android.webkit.CookieManager.getInstance().getCookie(url))
        // Each profile has its own service-worker controller and storage.
        assertNotSame(first.serviceWorkerController, second.serviceWorkerController)
        assertNotSame(first.serviceWorkerController, ServiceWorkerController.getInstance())
        assertNotSame(first.webStorage, second.webStorage)

        // The approval process's coverage installs on every profile's
        // controller: the browser's admits, every other one refuses.
        val admitted = mutableListOf<ServiceWorkerController>()
        val refused = mutableListOf<ServiceWorkerController>()
        val workers = AbemaApprovalServiceWorkers<ServiceWorkerController>(
            controllers = { names.mapNotNull { store.getProfile(it)?.serviceWorkerController } },
            configure = { controller, admit ->
                controller.serviceWorkerWebSettings.blockNetworkLoads = true
                controller.setServiceWorkerClient(object : ServiceWorkerClient() {
                    override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? = null
                })
                (if (admit) admitted else refused) += controller
            },
            blockNetwork = { controller, blocked -> controller.serviceWorkerWebSettings.blockNetworkLoads = blocked },
        )
        workers.install(first.serviceWorkerController)
        assertEquals(listOf(first.serviceWorkerController), admitted)
        assertEquals(listOf(second.serviceWorkerController), refused)
        workers.resume()
        assertFalse(first.serviceWorkerController.serviceWorkerWebSettings.blockNetworkLoads)
        assertTrue(second.serviceWorkerController.serviceWorkerWebSettings.blockNetworkLoads)
        workers.close()
        assertTrue(first.serviceWorkerController.serviceWorkerWebSettings.blockNetworkLoads)
        first.cookieManager.removeAllCookies(null)
        // Why the approval process deletes a profile only before it loads it.
        assertThrows(IllegalStateException::class.java) { store.deleteProfile(names.first()) }
        assertTrue(store.allProfileNames.containsAll(names))
    }

    // The manifest declares each approval slot's Activity and renewal Service
    // in that slot's own process (#1483), never exported.
    @Test fun eachSlotRunsInItsOwnDeclaredProcess() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val packages = context.packageManager
        val processes = (0 until AbemaApprovalSlots.COUNT).map { slot ->
            val service = packages.getServiceInfo(ComponentName(context, AbemaApprovalSlots.service(slot)), 0)
            val activity = packages.getActivityInfo(ComponentName(context, AbemaApprovalSlots.activity(slot)), 0)
            assertEquals(context.packageName + AbemaApprovalSlots.process(slot), service.processName)
            assertEquals(service.processName, activity.processName)
            assertFalse(service.exported); assertFalse(activity.exported)
            service.processName
        }
        assertEquals(processes.size, processes.toSet().size)
    }

    private companion object { const val PREFIX = "abema-device-test-" }
}
