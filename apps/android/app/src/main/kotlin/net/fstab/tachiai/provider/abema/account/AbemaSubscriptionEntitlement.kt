package net.fstab.tachiai.provider.abema.account

import java.util.Collections
import net.fstab.tachiai.core.AbemaChaseField
import net.fstab.tachiai.core.AbemaSubscriptionField
import net.fstab.tachiai.core.revealAbemaSubscriptionChaseIds
import net.fstab.tachiai.core.abemaSubscriptionProfile

// This is one fresh raw profile's modern authority projection, not a cached
// account entitlement or a claim about legacy/partner/browser subscriptions.
internal enum class AbemaSubscriptionFieldState { ABSENT, EMPTY, NO_AFFIRMATIVE_AUTHORITY, PREMIUM }
internal enum class AbemaChaseFieldState { ABSENT, EMPTY, NO_AFFIRMATIVE_AUTHORITY, VERIFIED, UNVERIFIED }
internal class AbemaChaseClaim(val id: String, val expiresAtMs: Long) {
    init { require(id.length in 1..256); require(expiresAtMs in 1..ABEMA_SUBSCRIPTION_MAX_SAFE_MS) }
    override fun toString() = "AbemaChaseClaim(redacted)"
}
internal class AbemaChaseProjection(val state: AbemaChaseFieldState, claims: List<AbemaChaseClaim>) {
    val claims: List<AbemaChaseClaim> = Collections.unmodifiableList(ArrayList(claims))
    init { require((state == AbemaChaseFieldState.VERIFIED) == this.claims.isNotEmpty()) }
    override fun toString() = "AbemaChaseProjection(redacted)"
}
internal sealed interface AbemaSubscriptionProfileResult {
    class Identity(val id: String, val fieldState: AbemaSubscriptionFieldState,
        val premiumExpiresAtMs: Long?, val chase: AbemaChaseProjection =
            AbemaChaseProjection(AbemaChaseFieldState.ABSENT, emptyList())) : AbemaSubscriptionProfileResult {
        init {
            require(accountId(id))
            require((fieldState == AbemaSubscriptionFieldState.PREMIUM) == (premiumExpiresAtMs != null))
            require(premiumExpiresAtMs == null || premiumExpiresAtMs in 1..ABEMA_SUBSCRIPTION_MAX_SAFE_MS)
        }
        override fun toString() = "AbemaSubscriptionProfileResult.Identity(redacted)"
    }
    data object Rejected : AbemaSubscriptionProfileResult
    data object Inconclusive : AbemaSubscriptionProfileResult
}

private const val ABEMA_SUBSCRIPTION_MAX_SAFE_MS = 9_007_199_254_740_991L
// The shared core reads the profile (#991); the Chase authority IDs come
// separately, in claim order.
internal fun parseAbemaSubscriptionProfile(body: String, expectedUserId: String,
    nowMs: Long): AbemaSubscriptionProfileResult = try {
    abemaSubscriptionProfile(body, expectedUserId, nowMs)?.let { profile ->
        val ids = revealAbemaSubscriptionChaseIds(body, expectedUserId, nowMs)
        check(ids.size == profile.chaseExpiresAtMs.size)
        val premium = when (profile.premium) {
            AbemaSubscriptionField.ABSENT -> AbemaSubscriptionFieldState.ABSENT
            AbemaSubscriptionField.EMPTY -> AbemaSubscriptionFieldState.EMPTY
            AbemaSubscriptionField.NO_AFFIRMATIVE_AUTHORITY -> AbemaSubscriptionFieldState.NO_AFFIRMATIVE_AUTHORITY
            AbemaSubscriptionField.PREMIUM -> AbemaSubscriptionFieldState.PREMIUM
        }
        val chase = when (profile.chase) {
            AbemaChaseField.ABSENT -> AbemaChaseFieldState.ABSENT
            AbemaChaseField.EMPTY -> AbemaChaseFieldState.EMPTY
            AbemaChaseField.NO_AFFIRMATIVE_AUTHORITY -> AbemaChaseFieldState.NO_AFFIRMATIVE_AUTHORITY
            AbemaChaseField.VERIFIED -> AbemaChaseFieldState.VERIFIED
            AbemaChaseField.UNVERIFIED -> AbemaChaseFieldState.UNVERIFIED
        }
        AbemaSubscriptionProfileResult.Identity(expectedUserId, premium, profile.premiumExpiresAtMs,
            AbemaChaseProjection(chase, ids.zip(profile.chaseExpiresAtMs) { id, expiry -> AbemaChaseClaim(id, expiry) }))
    } ?: AbemaSubscriptionProfileResult.Inconclusive
} catch (_: Exception) { AbemaSubscriptionProfileResult.Inconclusive }
