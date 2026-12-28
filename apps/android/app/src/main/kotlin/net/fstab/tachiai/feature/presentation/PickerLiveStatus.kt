package net.fstab.tachiai.feature.presentation

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.concurrent.Executor
import net.fstab.tachiai.core.PickerLiveEntry
import net.fstab.tachiai.core.PickerLiveEvent
import net.fstab.tachiai.core.PickerLiveLookup
import net.fstab.tachiai.core.PickerLiveRequest
import net.fstab.tachiai.core.PickerLiveState
import net.fstab.tachiai.core.PickerLiveStatus
import net.fstab.tachiai.core.pickerLiveApply
import net.fstab.tachiai.core.pickerLiveLookup
import net.fstab.tachiai.core.pickerLiveVisible
import net.fstab.tachiai.core.pickerLiveStatusText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.twitchLiveBatches
import net.fstab.tachiai.feature.connections.page
import net.fstab.tachiai.model.ProviderDataRead
import net.fstab.tachiai.model.providerDataLiveStatus
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.presentation.model
import net.fstab.tachiai.presentation.pickerStreams
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.CatalogResource
import net.fstab.tachiai.provider.catalog.CatalogResult
import net.fstab.tachiai.provider.catalog.ProviderCatalog
import net.fstab.tachiai.provider.twitch.catalog.TwitchLiveIdentity
import net.fstab.tachiai.provider.twitch.catalog.TwitchLiveIdentityResolver

// A live channel's label in the picker, in the shared core's English (#1223).
internal fun pickerLiveStatusLabel(status: PickerLiveStatus): String = pickerLiveStatusText(status).render()

// The picker's live status for Twitch channels (#1223): a placeholder until
// a fresh result arrives, never the saved availability; a failed check shows
// the unknown state. The shared core's picker_live_apply decides when to
// check, the same on every platform: this reports the setup reads, whether
// the picker is in front and whether Watch is active, and runs the checks the
// core asks for. Main-thread state; each instance's check runs on the worker
// through its own catalog, which is closed afterwards and reads only while
// the picker is visible (canRead). The state is kept for this app session
// and never saved; each fresh result also goes to record, on the worker, as a
// read of the channel's live status for the provider-data store (#1995).
internal class PickerLiveStatuses(
    private val worker: Executor,
    private val post: (() -> Unit) -> Unit,
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val record: (instanceId: String, reads: List<ProviderDataRead>) -> Unit = { _, _ -> },
    private val open: (instanceId: String) -> ProviderCatalog,
) {
    private var state by mutableStateOf<PickerLiveState?>(null) // Main-owned.
    // The picker is visible (the core's picker_live_visible): its checks may read.
    @Volatile var canRead = false
        private set

    // The stream's live status, or null when it shows its saved label.
    fun status(source: ConfiguredSource): PickerLiveStatus? =
        state?.entries?.firstOrNull { it.instance == source.instanceId && it.stream == source.id }?.status

    // The setup was read.
    fun setup(sources: List<ConfiguredSource>) = apply(PickerLiveEvent.Setup(pickerStreams(sources), wallMs()))

    // Whether the picker is in front and whether Watch is starting or
    // playing; the core checks when the picker becomes visible.
    fun visible(shown: Boolean, watching: Boolean) {
        val now = wallMs()
        apply(PickerLiveEvent.Watch(watching, now), PickerLiveEvent.Shown(shown, now))
    }

    // The viewer found a configured broadcaster live or not live.
    fun viewer(instanceId: String, resource: CatalogResource, live: Boolean) =
        apply(PickerLiveEvent.Viewer(instanceId, resource.coreKey(), live, wallMs()))

    // A viewer's resolver whose live check also updates the picker. Its
    // begin() runs on a worker; the result is posted to main.
    fun reporting(instanceId: String, resolver: TwitchLiveIdentityResolver): TwitchLiveIdentityResolver =
        object : TwitchLiveIdentityResolver by resolver {
            override fun begin(resource: CatalogResource): CatalogResult<TwitchLiveIdentity> = resolver.begin(resource).also { result ->
                // The shared core's rule (#1382): NOT_FOUND is a channel that
                // is not live, or no such broadcaster.
                val live = pickerLiveLookup(when (result) {
                    is CatalogResult.Value -> PickerLiveLookup.Found
                    is CatalogResult.Failure -> PickerLiveLookup.Failed(result.reason.page())
                })
                live?.let { post { viewer(instanceId, resource, it) } }
            }
            override fun toString() = "PickerLiveReportingResolver(redacted)"
        }

    private fun apply(vararg events: PickerLiveEvent) {
        val previous = state?.entries.orEmpty()
        val applied = pickerLiveApply(state, events.toList())
        if (applied.state != state) state = applied.state
        canRead = pickerLiveVisible(applied.state)
        recordResults(previous, applied.state.entries)
        applied.requests.forEach(::start)
    }

    // The live and offline results new in entries, as live-status reads.
    private fun recordResults(previous: List<PickerLiveEntry>, entries: List<PickerLiveEntry>) {
        val known = previous.toSet()
        val fresh = entries.filter { (it.status == PickerLiveStatus.LIVE || it.status == PickerLiveStatus.OFFLINE) && it !in known }
        for ((instanceId, found) in fresh.groupBy { it.instance }) {
            val reads = runCatching { found.map { entry ->
                val key = entry.resource
                providerDataLiveStatus(instanceId, CatalogResource(ProviderId(key.provider), key.kind, key.identity,
                    CatalogIntent.valueOf(key.intent)).model(), entry.status == PickerLiveStatus.LIVE, entry.atMs)
            } }.getOrNull() ?: continue
            try { worker.execute { runCatching { record(instanceId, reads) } } } catch (_: Throwable) { }
        }
    }

    private fun start(request: PickerLiveRequest) {
        try { worker.execute { read(request) } }
        catch (_: Throwable) { apply(PickerLiveEvent.Ended(request.instance, request.check)) }
    }

    // One instance's check: its login aliases first, then its broadcasters in
    // reads of at most 100. Any failure leaves its streams unknown.
    private fun read(request: PickerLiveRequest) {
        fun send(event: PickerLiveEvent) = post { apply(event) }
        var catalog: ProviderCatalog? = null
        try {
            val reader = open(request.instance).also { catalog = it }
            val ids = request.ids.toMutableList()
            for (login in request.logins) {
                val id = (runCatching { reader.liveLogin(login) }.getOrNull() as? CatalogResult.Value)?.value
                id?.let(ids::add)
                send(PickerLiveEvent.Resolved(request.instance, request.check, login, id))
            }
            for (batch in twitchLiveBatches(ids)) {
                val live = (runCatching { reader.liveIds(batch) }.getOrNull() as? CatalogResult.Value)?.value
                send(PickerLiveEvent.Batch(request.instance, request.check, batch, live?.toList(), wallMs()))
            }
        } catch (_: Exception) {
            // The streams still checking become unknown below.
        } finally {
            catalog?.let { runCatching { it.close() } }
            send(PickerLiveEvent.Ended(request.instance, request.check))
        }
    }
}
