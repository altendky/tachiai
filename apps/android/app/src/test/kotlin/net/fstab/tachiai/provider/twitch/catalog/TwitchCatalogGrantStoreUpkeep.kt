package net.fstab.tachiai.provider.twitch.catalog

import net.fstab.tachiai.core.TwitchUpkeepAction
import net.fstab.tachiai.core.TwitchUpkeepAnswer
import net.fstab.tachiai.core.TwitchUpkeepEnd
import net.fstab.tachiai.core.TwitchUpkeepEvent
import net.fstab.tachiai.core.TwitchUpkeepLimit
import net.fstab.tachiai.core.TwitchUpkeepMoment
import net.fstab.tachiai.core.TwitchUpkeepOperation
import net.fstab.tachiai.core.TwitchUpkeepRecord
import net.fstab.tachiai.core.twitchExpiryTightens
import net.fstab.tachiai.core.twitchUpkeepApply
import org.junit.Assert.assertEquals

// Store tests without a session: one refresh, expiry save or revocation of the
// store's record in the shared core's order (twitch_upkeep_apply, #1605), on
// the store's wall clock and with the exchange's outcome given directly.

internal fun TwitchCatalogGrantStore.refresh(grant: TwitchCatalogStoredGrant, canCommit: () -> Boolean = { true },
    exchange: (TwitchCatalogCredentials) -> TwitchCatalogReplacement): TwitchCatalogStoredGrant? {
    fun at(current: Boolean = isRevisionCurrent(grant.revision) && canCommit()) = TwitchUpkeepMoment(wallMs(), wallMs(), true, current)
    fun record(pair: TwitchCatalogStoredGrant) = TwitchUpkeepRecord.Ready(checkNotNull(pair.savedAtMs), pair.expiresAtMs)
    var applied = twitchUpkeepApply(null, listOf(TwitchUpkeepEvent.Start(at(true), TwitchUpkeepOperation.Check(true, true, TwitchUpkeepLimit.CHECK, false)),
        TwitchUpkeepEvent.Record(at(true), record(grant))))
    return exclusive(grant) { held ->
        lateinit var replacement: TwitchCatalogReplacement
        lateinit var saved: TwitchCatalogStoredGrant
        var marker: TwitchCatalogStoredGrant? = null
        while (applied.state.locked) applied = twitchUpkeepApply(applied.state, listOf(when (val action = applied.actions.last()) {
            TwitchUpkeepAction.ReadForRefresh -> TwitchUpkeepEvent.Record(at(), held.read()?.let(::record) ?: TwitchUpkeepRecord.Changed)
            TwitchUpkeepAction.SaveRefreshMarker -> { held.saveRefreshMarker(); TwitchUpkeepEvent.Saved(at()) }
            TwitchUpkeepAction.Refresh -> {
                replacement = exchange(checkNotNull(grant.credentials))
                TwitchUpkeepEvent.Answer(at(true), 200, TwitchUpkeepAnswer.Accepted(replacement.credentials.expiresInMs))
            }
            TwitchUpkeepAction.ValidateRefreshed ->
                TwitchUpkeepEvent.Answer(at(true), 200, TwitchUpkeepAnswer.Accepted(replacement.validation.expiresInMs))
            is TwitchUpkeepAction.SaveRefreshed -> if (!at().current) TwitchUpkeepEvent.Changed(at())
                else { saved = held.saveRefreshed(replacement); TwitchUpkeepEvent.Saved(at()) }
            TwitchUpkeepAction.Abandon -> { marker = held.abandon(saved); TwitchUpkeepEvent.Saved(at()) }
            else -> error("Unexpected $action")
        }))
        val action = applied.actions.last()
        if (action is TwitchUpkeepAction.Adopt) saved else {
            marker?.let { throw TwitchCatalogAbandonedGrantException(it) }
            assertEquals(TwitchUpkeepAction.Ended(TwitchUpkeepEnd.Superseded), action)
            null
        }
    }
}

internal fun TwitchCatalogGrantStore.tightenProviderExpiry(grant: TwitchCatalogStoredGrant, expiresAtMs: Long): TwitchCatalogStoredGrant? =
    exclusive(grant) { held ->
        held.read()?.let { current -> twitchExpiryTightens(current.expiresAtMs, expiresAtMs)?.let { held.saveExpiry(current, it) } ?: current }
    }

internal fun TwitchCatalogGrantStore.revokeRetiring(revoke: (String) -> Boolean): Boolean {
    val token = retiringAccessToken() ?: return true
    val confirmed = try { revoke(token) } catch (_: Exception) { false }
    dropRetiringAccessToken(token)
    return confirmed
}
