package net.fstab.tachiai.platform.web

import net.fstab.tachiai.core.BrowserAgentIdentity
import net.fstab.tachiai.core.browserUserAgent
import net.fstab.tachiai.provider.BrowserIdentity

// The user agent the pane presents, by the shared core's rewrite (#1382).
internal fun userAgentFor(identity: BrowserIdentity, defaultUserAgent: String): String =
    browserUserAgent(BrowserAgentIdentity.valueOf(identity.name), defaultUserAgent)
