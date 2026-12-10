package net.fstab.tachiai.provider.twitch.catalog

import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchFieldMatch
import net.fstab.tachiai.core.TwitchResponseOutcome
import net.fstab.tachiai.core.TwitchTokenResponse
import net.fstab.tachiai.core.TwitchValidationResponse
import net.fstab.tachiai.core.twitchAccessTokenValid
import net.fstab.tachiai.core.twitchGrantUserValid
import net.fstab.tachiai.core.twitchRefreshTokenValid
import net.fstab.tachiai.core.twitchTokenResponse
import net.fstab.tachiai.core.twitchValidationResponse
import net.fstab.tachiai.provider.twitch.DeviceAuthResponse
import net.fstab.tachiai.provider.twitch.SMART_TV_TWITCH_CLIENT_ID
import net.fstab.tachiai.provider.twitch.TWITCH_ACCOUNT_POLICY
import net.fstab.tachiai.provider.twitch.numberField

internal val TWITCH_CATALOG_SCOPE = TWITCH_ACCOUNT_POLICY.catalogScope
internal const val TWITCH_CATALOG_TOKEN_LIMIT = 2048
internal const val TWITCH_CATALOG_LIFETIME_LIMIT_MS = Int.MAX_VALUE * 1000L
internal val TWITCH_CATALOG_UNKNOWN_GRANT_VALIDATION_MS = TWITCH_ACCOUNT_POLICY.acceptanceMs

internal enum class TwitchCatalogAuthFailure {
    INVALID_RESPONSE, REJECTED, CLIENT_MISMATCH, USER_MISMATCH, SCOPE_MISMATCH, EXPIRED, NETWORK,
}

// No response text, cause, tokens or account values enter errors or diagnostics.
internal open class TwitchCatalogAuthException(val failure: TwitchCatalogAuthFailure) : Exception(failure.name)

// The shared core's token rules (#991); text it cannot read is refused.
internal fun validCatalogAccessToken(value: String) =
    try { twitchAccessTokenValid(value) } catch (_: CharacterCodingException) { false }

internal fun validCatalogRefreshToken(value: String) =
    try { twitchRefreshTokenValid(value) } catch (_: CharacterCodingException) { false }

internal fun validCatalogUserId(value: String) =
    try { twitchGrantUserValid(value) } catch (_: CharacterCodingException) { false }
internal fun validCatalogLogin(value: String) = validTwitchCatalogLogin(value)

// A null lifetime means Twitch stated no access-token expiry. Tachiai adds no
// local lifetime of its own; Twitch's rejection or a stated expiry ends access.
internal class TwitchCatalogCredentials(val accessToken: String, val refreshToken: String, val expiresInMs: Long?) {
    init {
        require(validCatalogAccessToken(accessToken) && validCatalogRefreshToken(refreshToken))
        require(expiresInMs == null || expiresInMs in 1..TWITCH_CATALOG_LIFETIME_LIMIT_MS)
    }
    override fun toString() = "TwitchCatalogCredentials(redacted)"
}

// An unknown token lifetime is only a worker-local response shape until exact
// official validation completes within the separate acceptance budget. The
// stored lifetime is the tighter provider-stated bound, or none when Twitch
// states none (user decision, 2026-12-02).
internal class TwitchCatalogTokenGrant(val accessToken: String, val refreshToken: String, val expiresInMs: Long?) {
    init {
        require(validCatalogAccessToken(accessToken) && validCatalogRefreshToken(refreshToken))
        require(expiresInMs == null || expiresInMs in 1..TWITCH_CATALOG_LIFETIME_LIMIT_MS)
    }
    fun validatedCredentials(validation: TwitchCatalogValidation) =
        TwitchCatalogCredentials(accessToken, refreshToken, listOfNotNull(expiresInMs, validation.expiresInMs).minOrNull())
    override fun toString() = "TwitchCatalogTokenGrant(redacted)"
}

internal class TwitchCatalogValidation(val userId: String, scopes: Set<String>, val expiresInMs: Long?, val login: String? = null) {
    val scopes: Set<String> = scopes.toSet()
    init {
        require(validCatalogUserId(userId) && this.scopes == setOf(TWITCH_CATALOG_SCOPE))
        require((expiresInMs == null || expiresInMs in 1..TWITCH_CATALOG_LIFETIME_LIMIT_MS) &&
            (login == null || validCatalogLogin(login)))
    }
    override fun toString() = "TwitchCatalogValidation(redacted)"
}

// Only metadata enters the shared core's classification (#991): status,
// whether error fields, identifiers and tokens are present, well formed and
// matching, the scope names and the lifetime. Token values stay here.
private fun Map<String, Any?>.string(key: String, max: Int): String? =
    (this[key] as? String)?.takeIf { it.length in 1..max }

private fun Map<String, Any?>.errorFields() = this["error"] != null || this["message"] != null

private fun Map<String, Any?>.scopeNames(key: String): List<String>? =
    (this[key] as? List<*>)?.takeIf { list -> list.all { it is String } }?.map { it as String }

private fun TwitchAuthFailure.android() = TwitchCatalogAuthFailure.valueOf(name)

// The accepted lifetime in milliseconds (null: Twitch states none), or the failure thrown.
private fun TwitchResponseOutcome.lifetimeMs(): Long? = when (this) {
    is TwitchResponseOutcome.Accepted -> lifetimeMs
    is TwitchResponseOutcome.Failed -> throw TwitchCatalogAuthException(failure.android())
}

internal fun parseTwitchCatalogToken(response: DeviceAuthResponse): TwitchCatalogTokenGrant {
    val fields = response.fields
    val access = fields.string("access_token", TWITCH_CATALOG_TOKEN_LIMIT)
    val refresh = fields.string("refresh_token", TWITCH_CATALOG_TOKEN_LIMIT)
    val lifetime = twitchTokenResponse(TwitchTokenResponse(response.status, fields.errorFields(),
        fields["token_type"] as? String, fields.scopeNames("scope"),
        access != null && refresh != null && validCatalogAccessToken(access) && validCatalogRefreshToken(refresh),
        fields.numberField("expires_in"))).lifetimeMs()
    return TwitchCatalogTokenGrant(checkNotNull(access), checkNotNull(refresh), lifetime)
}

internal fun parseTwitchCatalogValidation(response: DeviceAuthResponse, expectedUserId: String? = null): TwitchCatalogValidation {
    val fields = response.fields
    val client = fields.string("client_id", 64)
    val user = fields.string("user_id", 128)?.takeIf(::validCatalogUserId)
    val login = fields["login"]
    val lifetime = twitchValidationResponse(TwitchValidationResponse(response.status, fields.errorFields(),
        when (client) {
            null -> TwitchFieldMatch.INVALID
            SMART_TV_TWITCH_CLIENT_ID -> TwitchFieldMatch.MATCH
            else -> TwitchFieldMatch.MISMATCH
        },
        when {
            user == null -> TwitchFieldMatch.INVALID
            expectedUserId != null && user != expectedUserId -> TwitchFieldMatch.MISMATCH
            else -> TwitchFieldMatch.MATCH
        },
        fields.scopeNames("scopes"), login == null || (login as? String)?.let(::validCatalogLogin) == true,
        fields.numberField("expires_in"))).lifetimeMs()
    return TwitchCatalogValidation(checkNotNull(user), setOf(TWITCH_CATALOG_SCOPE), lifetime, login as String?)
}
