package net.fstab.tachiai.provider.abema.account

import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executor
import net.fstab.tachiai.presentation.validProviderInstanceId

// A deleted ABEMA provider instance (#893), as desktop's remove: its pending
// sign-in handoffs end, its renewals stop and its saved grant is cleared by
// Forget's own store path. The caller has already committed the registry
// removal, so no later connection, save or renewal can capture its owner.
// Invalidation is synchronous: a save or renewal still in flight loses its
// store revision before the serialized worker writes the cleared record.
internal class AbemaAccountInstanceRemoval(
    private val instanceId: String,
    private val store: AbemaAccountGrantStore,
    private val inbox: AbemaEmailGrantInbox,
    private val worker: Executor,
    private val renewalsForgotten: () -> Unit,
    private val storageFailed: () -> Unit,
) {
    init { require(validProviderInstanceId(instanceId)) }
    fun remove() {
        inbox.unregisterInstance(instanceId)
        store.invalidateForget()
        runCatching(renewalsForgotten)
        try {
            worker.execute { try { store.forget() } catch (_: Exception) { runCatching(storageFailed) } }
        } catch (_: Exception) { runCatching(storageFailed) }
    }
    override fun toString() = "AbemaAccountInstanceRemoval(redacted)"
}

// The approval browser's shared WebView profile keeps the remembered login of
// every ABEMA instance that has not moved to its own profile (#1467), and their
// automatic renewal reuses it, so deleting an instance clears it only when no
// remaining instance uses it (#893; the shared core's
// abema_approval_profile_removal). Approval slot 0 owns that profile (#1483): it
// clears it with Sign in again's reset before its next sign-in page loads, and
// only then drops this marker.
internal class AbemaApprovalProfileResetMarker(private val file: File) {
    fun mark() { FileOutputStream(file).use { it.write(1); it.fd.sync() } }
    // An unreadable directory cannot prove the profile was cleared.
    fun pending(): Boolean = file.parentFile?.canRead() != true || file.exists()
    fun clear(): Boolean { file.delete(); return !file.exists() }
    override fun toString() = "AbemaApprovalProfileResetMarker(redacted)"
}

internal const val ABEMA_APPROVAL_PROFILE_RESET_FILE = "abema-approval-profile.reset-pending"
