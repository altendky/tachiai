package net.fstab.tachiai.provider.abema.account

import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.abemaApprovalNavigationAllowed
import net.fstab.tachiai.core.abemaApprovalPolicy
import net.fstab.tachiai.core.abemaApprovalResourceAllowed
import net.fstab.tachiai.core.abemaApprovalTrustedEmailPage
import net.fstab.tachiai.presentation.validProviderInstanceId

// Private handoff only: never saved UI state, diagnostics or a catalog resource.
internal class AbemaApprovalBrowserRequest(
    val instanceId: String,
    val ownerProof: String,
    val verificationUri: String,
    val deadlineElapsedMs: Long,
    val emailNonce: String? = null,
    val resetBrowserSession: Boolean = false,
    val automaticReturn: Boolean = false,
    // The instance's own WebView profile (#1467); otherwise the shared one.
    val ownProfile: Boolean = false,
    // The approval slot (#1483) whose process runs the browser. The shared
    // profile lives only in slot 0.
    val slot: Int = 0,
) {
    init {
        require(validProviderInstanceId(instanceId))
        require(ownerProof.matches(Regex("[0-9a-f]{64}")))
        require(validAbemaVerificationUri(verificationUri))
        require(deadlineElapsedMs >= 0)
        require(emailNonce == null || emailNonce.matches(Regex("[0-9a-f]{32}")) && verificationUri == "https://abema.tv/account")
        require(!resetBrowserSession || emailNonce != null)
        require(!automaticReturn || emailNonce != null && !resetBrowserSession)
        require(AbemaApprovalSlots.valid(slot) && (ownProfile || slot == 0))
    }

    fun current(nowElapsedMs: Long) = nowElapsedMs >= 0 && nowElapsedMs < deadlineElapsedMs
    override fun toString() = "AbemaApprovalBrowserRequest(redacted)"
}

// Separate from playback and guest policies. First-party account code uses
// same-origin /api/auth requests and declares these auth/modern API origins;
// Provider-owned *.abema-tv.com resources use the instance route. Top-level
// login navigation remains on the provider's account origins. Its separate
// region check selects one of two reviewed GET resources. The shared core
// holds the rules and hosts (#991).
internal object AbemaApprovalBrowserPolicy {
    const val PROFILE_SUFFIX = "abema-provider-approval"
    private val policy = abemaApprovalPolicy()
    val REGION_HOST = policy.regionHosts.first()
    val GATEWAY_HOST = policy.gatewayHost
    val REGION_HOSTS = policy.regionHosts.toSet()
    val REGION_URIS = policy.regionUrls.toSet()
    val HOSTS = policy.routeHosts.joinToString(",")

    fun allowedNavigation(text: String) = coreUrl { abemaApprovalNavigationAllowed(text) }
    fun allowedResource(text: String, method: String = "GET") = coreUrl { abemaApprovalResourceAllowed(text, method) }
    fun trustedEmailPage(text: String) = coreUrl { abemaApprovalTrustedEmailPage(text) }
}

// A string the core cannot receive (an unpaired surrogate) is refused.
internal inline fun coreUrl(check: () -> Boolean): Boolean =
    try { check() } catch (_: CharacterCodingException) { false }
