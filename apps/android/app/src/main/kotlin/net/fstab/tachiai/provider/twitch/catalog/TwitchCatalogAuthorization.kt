package net.fstab.tachiai.provider.twitch.catalog

import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchTokenAnswer
import net.fstab.tachiai.core.TwitchValidationAnswer
import net.fstab.tachiai.core.revealTwitchTokenAnswer
import net.fstab.tachiai.core.twitchAccessTokenValid
import net.fstab.tachiai.core.twitchGrantUserValid
import net.fstab.tachiai.core.twitchRefreshTokenValid
import net.fstab.tachiai.core.twitchValidationAnswer
import net.fstab.tachiai.provider.twitch.DeviceAuthResponse
import net.fstab.tachiai.provider.twitch.TWITCH_ACCOUNT_POLICY

internal val TWITCH_CATALOG_SCOPE = TWITCH_ACCOUNT_POLICY.catalogScope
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

private fun TwitchAuthFailure.android() = TwitchCatalogAuthFailure.valueOf(name)

// The shared core reads token and validation answers (#1491); text it cannot
// read is malformed.
private inline fun <T> coreAnswer(read: () -> T): T =
    try { read() } catch (_: CharacterCodingException) { throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.INVALID_RESPONSE) }

internal fun parseTwitchCatalogToken(response: DeviceAuthResponse): TwitchCatalogTokenGrant =
    when (val answer = coreAnswer { revealTwitchTokenAnswer(response.status, response.body) }) {
        is TwitchTokenAnswer.Accepted -> TwitchCatalogTokenGrant(answer.accessToken, answer.refreshToken, answer.lifetimeMs)
        is TwitchTokenAnswer.Failed -> throw TwitchCatalogAuthException(answer.failure.android())
    }

internal fun parseTwitchCatalogValidation(response: DeviceAuthResponse, expectedUserId: String? = null): TwitchCatalogValidation =
    when (val answer = coreAnswer { twitchValidationAnswer(response.status, response.body, expectedUserId) }) {
        is TwitchValidationAnswer.Accepted ->
            TwitchCatalogValidation(answer.userId, setOf(TWITCH_CATALOG_SCOPE), answer.lifetimeMs, answer.login)
        is TwitchValidationAnswer.Failed -> throw TwitchCatalogAuthException(answer.failure.android())
    }
