package net.fstab.tachiai.provider.twitch.catalog

import java.util.concurrent.Executor
import net.fstab.tachiai.presentation.validProviderInstanceId

// A deleted Twitch provider instance (#924), as ABEMA's (#893): its saved
// grant is cleared by Forget's own store path. The caller has already
// committed the registry removal, so no later connection, save or refresh can
// capture its owner. Invalidation is synchronous: a device authorization,
// save or refresh still in flight loses its store revision, and maintenance
// and connection requests stop admitting, before the worker writes the
// cleared record. Failures are reported, never thrown to the caller.
internal class TwitchCatalogInstanceRemoval(
    private val instanceId: String,
    private val store: TwitchCatalogGrantStore,
    private val worker: Executor,
    private val maintenanceRevoked: () -> Unit,
    private val forgotten: (Boolean) -> Unit,
    private val storageFailed: (Throwable?) -> Unit,
) {
    init { require(validProviderInstanceId(instanceId) && store.instanceId == instanceId) }
    fun remove() {
        store.invalidate()
        runCatching(maintenanceRevoked)
        try {
            worker.execute {
                val cleared = try {
                    // The local Forget retry's path: no transport, no owner commit.
                    val state = TwitchCatalogSession(store, transportFactory = { error("Local clearing cannot open a transport") },
                        canCommit = { false }).use { it.forget() }.summary.state
                    if (state != TwitchCatalogSessionState.MISSING) runCatching { storageFailed(null) }
                    state == TwitchCatalogSessionState.MISSING
                } catch (error: Exception) { runCatching { storageFailed(error) }; false }
                runCatching { forgotten(cleared) }
            }
        } catch (error: Exception) {
            runCatching { storageFailed(error) }
            runCatching { forgotten(false) }
        }
    }
    override fun toString() = "TwitchCatalogInstanceRemoval(redacted)"
}
