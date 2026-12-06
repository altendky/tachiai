package net.fstab.tachiai.feature.presentation

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.concurrent.Executor
import net.fstab.tachiai.core.PickerLiveEvent
import net.fstab.tachiai.core.PickerLiveRequest
import net.fstab.tachiai.core.PickerLiveState
import net.fstab.tachiai.core.PickerLiveStatus
import net.fstab.tachiai.core.pickerLiveApply
import net.fstab.tachiai.core.pickerLiveStatusText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.twitchLiveBatches
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.presentation.pickerStreams
import net.fstab.tachiai.provider.catalog.CatalogFailure
import net.fstab.tachiai.provider.catalog.CatalogResource
import net.fstab.tachiai.provider.catalog.CatalogResult
import net.fstab.tachiai.provider.catalog.ProviderCatalog
import net.fstab.tachiai.provider.twitch.catalog.TwitchLiveIdentity
import net.fstab.tachiai.provider.twitch.catalog.TwitchLiveIdentityResolver

// A live channel's label in the picker, in the shared core's English (#1223).
internal fun pickerLiveStatusLabel(status: PickerLiveStatus): String = pickerLiveStatusText(status).render()

// The picker's live status for Twitch channels (#1223): each is checked when
// the picker opens and shows a placeholder until a fresh result arrives,
// never its saved availability; a failed check shows the unknown state. The
// rules are the shared core's (picker_live_apply). Main-thread state; each
// instance's check runs on the worker through its own catalog, which is
// closed afterwards. The state is kept for this app session and never saved.
internal class PickerLiveStatuses(
    private val worker: Executor,
    private val post: (() -> Unit) -> Unit,
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val open: (instanceId: String) -> ProviderCatalog,
) {
    private var state by mutableStateOf<PickerLiveState?>(null) // Main-owned.

    // The stream's live status, or null when it shows its saved label.
    fun status(source: ConfiguredSource): PickerLiveStatus? =
        state?.entries?.firstOrNull { it.instance == source.instanceId && it.stream == source.id }?.status

    // The picker is shown with these streams: checks what is not current.
    fun opened(sources: List<ConfiguredSource>) = apply(PickerLiveEvent.Opened(pickerStreams(sources), wallMs()))

    // The viewer found a configured broadcaster live or not live.
    fun viewer(instanceId: String, resource: CatalogResource, live: Boolean) =
        apply(PickerLiveEvent.Viewer(instanceId, resource.coreKey(), live, wallMs()))

    // A viewer's resolver whose live check also updates the picker. Its
    // begin() runs on a worker; the result is posted to main.
    fun reporting(instanceId: String, resolver: TwitchLiveIdentityResolver): TwitchLiveIdentityResolver =
        object : TwitchLiveIdentityResolver by resolver {
            override fun begin(resource: CatalogResource): CatalogResult<TwitchLiveIdentity> = resolver.begin(resource).also { result ->
                // NOT_FOUND is a channel that is not live, or no such broadcaster.
                val live = when {
                    result is CatalogResult.Value -> true
                    result is CatalogResult.Failure && result.reason == CatalogFailure.NOT_FOUND -> false
                    else -> null
                }
                live?.let { post { viewer(instanceId, resource, it) } }
            }
            override fun toString() = "PickerLiveReportingResolver(redacted)"
        }

    private fun apply(event: PickerLiveEvent) {
        val applied = pickerLiveApply(state, listOf(event))
        if (applied.state != state) state = applied.state
        applied.requests.forEach(::start)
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
