package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.AbemaAccountReadiness
import net.fstab.tachiai.core.abemaAccountCheckingText
import net.fstab.tachiai.core.abemaAccountReadinessText
import net.fstab.tachiai.core.render

// One message set for the saved ABEMA account on every screen: Watch, Episodes,
// viewer feeds and Providers (#635 step 7). Ready shows nothing and proceeds.
// Renewing shows while a renewal runs or waits to retry. Needs you (a different
// account, or a renewal that cannot continue by itself) points to the account
// in Providers. Temporarily unavailable comes only after the renewal's retries
// are exhausted. A storage problem keeps its own needs-attention text. An
// unconfirmed cleanup shows the notice provider details and Manage streams
// show with Restart (#764, #783). The shared core writes the English (#991).
internal val ABEMA_ACCOUNT_CHECKING_MESSAGE = abemaAccountCheckingText().render()
internal val ABEMA_ACCOUNT_RENEWING_MESSAGE = abemaAccountReadinessMessage(AbemaAccountReadinessResult.HANDOFF)!!

internal fun abemaAccountReadinessMessage(result: AbemaAccountReadinessResult): String? =
    abemaAccountReadinessText(AbemaAccountReadiness.valueOf(result.name))?.render()
