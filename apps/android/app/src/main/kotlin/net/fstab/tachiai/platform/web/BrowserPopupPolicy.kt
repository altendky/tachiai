package net.fstab.tachiai.platform.web

import java.net.URI
import net.fstab.tachiai.core.BrowserPopupAddress
import net.fstab.tachiai.core.BrowserPopupDecision
import net.fstab.tachiai.core.BrowserPopupState
import net.fstab.tachiai.core.browserPopupCanOpen
import net.fstab.tachiai.core.browserPopupStart
import net.fstab.tachiai.provider.isExactHttpsOrigin

// The popup policy is the shared core's (#1382); this host parses addresses
// and checks them against the provider's hosts.
internal object BrowserPopupPolicy {
    fun canOpen(hosts: Set<String>, userGesture: Boolean, alreadyOpen: Boolean) =
        browserPopupCanOpen(hosts.isNotEmpty(), userGesture, alreadyOpen)

    fun allows(uri: URI, hosts: Set<String>) = hosts.any { uri.isExactHttpsOrigin(it) }

    // A newly created window can start blank. Never display that document: its
    // opener could write arbitrary content into it without an HTTPS navigation.
    fun isInitialBlank(uri: URI) = uri.toString() == "about:blank"

    fun classify(uri: URI?, hosts: Set<String>, alternateHosts: Set<String>): PopupDestinationClass = when {
        uri == null -> PopupDestinationClass.OTHER
        isInitialBlank(uri) -> PopupDestinationClass.INITIAL_BLANK
        allows(uri, hosts) -> PopupDestinationClass.ALLOWED_HTTPS
        allows(uri, alternateHosts) -> PopupDestinationClass.ALTERNATE_PROVIDER_HTTPS
        else -> PopupDestinationClass.OTHER
    }

    // Where a navigation goes, for the core's popup rules.
    fun address(uri: URI?, hosts: Set<String>): BrowserPopupAddress = when {
        uri == null -> BrowserPopupAddress.MISSING
        isInitialBlank(uri) -> BrowserPopupAddress.INITIAL_BLANK
        allows(uri, hosts) -> BrowserPopupAddress.ALLOWED
        else -> BrowserPopupAddress.OTHER
    }
}

internal class BrowserPopupNavigation(private val hosts: Set<String>) {
    private var state = BrowserPopupState(visitedHttps = false, blocked = false)
    private var target: URI? = null

    fun start(uri: URI?): Boolean {
        target = null
        val step = browserPopupStart(state, BrowserPopupPolicy.address(uri, hosts))
        state = step.state
        if (step.decision == BrowserPopupDecision.LOAD) target = uri
        return step.decision != BrowserPopupDecision.REFUSE
    }

    fun canDisplayCommitted(uri: URI?) = !state.blocked && uri != null && uri == target &&
        BrowserPopupPolicy.allows(uri, hosts)

    fun fail() { state = state.copy(blocked = true); target = null }
}
