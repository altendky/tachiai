package net.fstab.tachiai.platform.web

import android.util.Log
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticMessage
import net.fstab.tachiai.platform.diagnostics.logTag

internal enum class BrowserSettingsRole { MAIN, POPUP }

// Native configuration only: never accept page data, URLs, UA strings or cookies.
internal data class BrowserSettingsSnapshot(
    val role: BrowserSettingsRole,
    val defaultIdentity: Boolean,
    val identityMatchesParent: Boolean?,
    val javaScript: Boolean,
    val domStorage: Boolean,
    val firstPartyCookies: Boolean,
    val thirdPartyCookies: Boolean,
    val wideViewport: Boolean,
    val overviewMode: Boolean,
    val multipleWindows: Boolean,
    val automaticWindows: Boolean,
    val mixedContentBlocked: Boolean,
) {
    // The shared core's closed line (#1330).
    fun fixedMessage(): String = diagnosticMessage(DiagnosticTag.BROWSER_SETTINGS, DiagnosticKey.ROLE to role,
        DiagnosticKey.DEFAULT_IDENTITY to defaultIdentity, DiagnosticKey.IDENTITY_MATCHES_PARENT to identityMatchesParent,
        DiagnosticKey.JAVA_SCRIPT to javaScript, DiagnosticKey.DOM_STORAGE to domStorage,
        DiagnosticKey.FIRST_PARTY_COOKIES to firstPartyCookies, DiagnosticKey.THIRD_PARTY_COOKIES to thirdPartyCookies,
        DiagnosticKey.WIDE_VIEWPORT to wideViewport, DiagnosticKey.OVERVIEW_MODE to overviewMode,
        DiagnosticKey.MULTIPLE_WINDOWS to multipleWindows, DiagnosticKey.AUTOMATIC_WINDOWS to automaticWindows,
        DiagnosticKey.MIXED_CONTENT_BLOCKED to mixedContentBlocked)
}

internal fun logBrowserSettings(
    snapshot: BrowserSettingsSnapshot,
    enabled: Boolean,
    debug: Boolean = BuildConfig.DEBUG,
    sink: (String) -> Unit = { Log.d(DiagnosticTag.BROWSER_SETTINGS.logTag, it) },
) {
    if (enabled && debug) sink(snapshot.fixedMessage())
}

internal fun WebView.recordNativeSettings(
    role: BrowserSettingsRole,
    enabled: Boolean,
    parent: WebView? = null,
) {
    if (!enabled || !BuildConfig.DEBUG) return
    val cookies = CookieManager.getInstance()
    logBrowserSettings(BrowserSettingsSnapshot(
        role = role,
        defaultIdentity = settings.userAgentString == WebSettings.getDefaultUserAgent(context),
        identityMatchesParent = parent?.let { settings.userAgentString == it.settings.userAgentString },
        javaScript = settings.javaScriptEnabled,
        domStorage = settings.domStorageEnabled,
        firstPartyCookies = cookies.acceptCookie(),
        thirdPartyCookies = cookies.acceptThirdPartyCookies(this),
        wideViewport = settings.useWideViewPort,
        overviewMode = settings.loadWithOverviewMode,
        multipleWindows = settings.supportMultipleWindows(),
        automaticWindows = settings.javaScriptCanOpenWindowsAutomatically,
        mixedContentBlocked = settings.mixedContentMode == WebSettings.MIXED_CONTENT_NEVER_ALLOW,
    ), enabled)
}
