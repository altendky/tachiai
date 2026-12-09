package net.fstab.tachiai.feature.connections

import net.fstab.tachiai.core.ProviderCleanupWait
import net.fstab.tachiai.core.providerCleanupRestartFailedText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.platform.network.ProviderStartupCleanupAdmission

internal enum class ProviderCleanupAction { RETRY, RESTART }

internal data class ProviderCleanupNotice(val message: String, val status: String, val action: ProviderCleanupAction)

internal val PROVIDER_CLEANUP_RESTART_MESSAGE: String =
    net.fstab.tachiai.core.providerCleanupNotice(ProviderCleanupWait.CLEANUP_UNCONFIRMED).message.render()
internal val PROVIDER_CLEANUP_RESTART_FAILED_MESSAGE: String = providerCleanupRestartFailedText().render()

// What provider details and Manage streams show when the startup cleanup gate
// does not admit a new connection (#764), as the shared core words it: a
// deadline keeps Retry; an unconfirmed cleanup offers the viewer's restart.
internal fun providerCleanupNotice(admission: ProviderStartupCleanupAdmission): ProviderCleanupNotice? {
    val wait = when (admission) {
        ProviderStartupCleanupAdmission.READY, ProviderStartupCleanupAdmission.CANCELLED -> return null
        ProviderStartupCleanupAdmission.DEADLINE -> ProviderCleanupWait.DEADLINE
        ProviderStartupCleanupAdmission.CLEANUP_UNCONFIRMED -> ProviderCleanupWait.CLEANUP_UNCONFIRMED
    }
    val notice = net.fstab.tachiai.core.providerCleanupNotice(wait)
    return ProviderCleanupNotice(notice.message.render(), notice.status.render(),
        if (notice.restart) ProviderCleanupAction.RESTART else ProviderCleanupAction.RETRY)
}
