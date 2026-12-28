package net.fstab.tachiai.feature.presentation

import net.fstab.tachiai.core.PickerLiveStatus
import net.fstab.tachiai.model.Availability
import net.fstab.tachiai.model.ProviderDataField
import net.fstab.tachiai.model.ProviderDataRead
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.*
import net.fstab.tachiai.provider.twitch.catalog.TwitchLiveIdentity
import net.fstab.tachiai.provider.twitch.catalog.TwitchLiveIdentityResolver
import org.junit.Assert.*
import org.junit.Test

// The picker's live status (#1223); the rules are the shared core's
// (conformance/picker/live-status.json).
class PickerLiveStatusesTest {
    private val instance = "12345678-1234-1234-1234-123456789abc"
    private val twitch = ProviderId("twitch")
    private fun broadcaster(id: String) = CatalogResource(twitch, "broadcaster", id, CatalogIntent.CHANNEL)
    // Streams are saved under UUIDs; n names one here.
    private fun id(n: Int) = "00000000-0000-4000-8000-%012d".format(n)
    private fun source(n: Int, resource: CatalogResource, availability: CatalogAvailability = CatalogAvailability.UNKNOWN) =
        ConfiguredSource(id(n), instance, CatalogEntry(resource, "Stream $n", availability))
    private val live = source(1, broadcaster("101"), CatalogAvailability.OFFLINE)
    private val offline = source(2, broadcaster("102"), CatalogAvailability.LIVE)
    private val alias = source(3, CatalogResource(twitch, "channel", "alias", CatalogIntent.CHANNEL))
    private val video = source(4, CatalogResource(twitch, "video", "2080217716", CatalogIntent.VIDEO), CatalogAvailability.AVAILABLE)
    private val abema = ConfiguredSource(id(5), instance, CatalogEntry(CatalogResource(ProviderId("abema"), "channel", "abema-news",
        CatalogIntent.CHANNEL), "News", CatalogAvailability.LIVE))

    private inner class Catalog : ProviderCatalog {
        override val providerId = twitch
        override val instanceId = instance
        val reads = mutableListOf<List<String>>()
        val logins = mutableListOf<String>()
        var closes = 0
        override fun capabilities() = CatalogCapabilities(browse = CatalogAccess.AVAILABLE, lookup = CatalogAccess.AVAILABLE,
            refresh = CatalogAccess.AVAILABLE, playback = CatalogAccess.AVAILABLE)
        override fun browse(query: CatalogQuery): CatalogResult<CatalogPage> = CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
        override fun lookup(input: String): CatalogResult<CatalogEntry> = CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
        override fun refresh(resource: CatalogResource): CatalogResult<CatalogEntry> = CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
        override fun resolve(resource: CatalogResource): CatalogResult<CatalogPlaybackResource> = CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
        override fun liveIds(ids: List<String>): CatalogResult<Set<String>> { reads += ids; return liveReply(ids) }
        override fun liveLogin(login: String): CatalogResult<String?> { logins += login; return loginReply(login) }
        override fun close() { closes++ }
    }
    private var liveReply: (List<String>) -> CatalogResult<Set<String>> = { ids -> CatalogResult.Value(ids.filter { it == "101" }.toSet()) }
    private var loginReply: (String) -> CatalogResult<String?> = { CatalogResult.Value("104") }
    private var openFailure: Exception? = null
    private val queued = mutableListOf<() -> Unit>()
    private val opened = mutableListOf<Catalog>()
    private var now = 1_800_000_000_000L
    private val statuses = PickerLiveStatuses({ task -> task.run() }, { action -> queued += action }, { now }) {
        openFailure?.let { throw it }
        Catalog().also { opened += it }
    }
    private fun deliver() { while (queued.isNotEmpty()) { val due = queued.toList(); queued.clear(); due.forEach { it() } } }
    private val sources = listOf(abema, live, video, offline, alias)
    private fun shown() = sources.map(statuses::status)
    // The setup is read and the picker comes to the front.
    private fun open(list: List<ConfiguredSource> = sources) { statuses.setup(list); statuses.visible(shown = true, watching = false) }
    // The picker leaves the front and comes back.
    private fun reshow() { statuses.visible(shown = false, watching = false); statuses.visible(shown = true, watching = false) }

    @Test fun openingShowsThePlaceholderThenFreshStatusNeverTheSavedOne() {
        open()
        val checking = PickerLiveStatus.CHECKING
        assertEquals(listOf(null, checking, null, checking, checking), shown())
        deliver()
        assertEquals(listOf(null, PickerLiveStatus.LIVE, null, PickerLiveStatus.OFFLINE, PickerLiveStatus.OFFLINE), shown())
        // One catalog for the instance: the alias first, then one read for all.
        val catalog = opened.single()
        assertEquals(listOf("alias"), catalog.logins)
        assertEquals(listOf(listOf("101", "102", "104")), catalog.reads)
        assertEquals(1, catalog.closes)
        assertEquals("checking…", pickerLiveStatusLabel(checking))
        assertEquals("status unknown", pickerLiveStatusLabel(PickerLiveStatus.UNKNOWN))
        assertEquals(listOf("live", "offline"), listOf(PickerLiveStatus.LIVE, PickerLiveStatus.OFFLINE).map(::pickerLiveStatusLabel))
    }

    @Test fun aFailedCheckIsUnknown() {
        liveReply = { CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) }
        loginReply = { CatalogResult.Value(null) }
        open(); deliver()
        val unknown = PickerLiveStatus.UNKNOWN
        assertEquals(listOf(null, unknown, null, unknown, unknown), shown())
        // A catalog that cannot be opened leaves every channel unknown too.
        now += 60_000; openFailure = IllegalStateException("No route")
        reshow(); deliver()
        assertEquals(listOf(null, unknown, null, unknown, unknown), shown())
    }

    @Test fun freshResultsStayForAMinuteThenAreCheckedAgain() {
        open(); deliver()
        now += 59_999
        reshow(); deliver()
        assertEquals(1, opened.size)
        now += 1
        reshow()
        assertEquals(PickerLiveStatus.CHECKING, statuses.status(live))
        deliver()
        assertEquals(2, opened.size)
        assertEquals(PickerLiveStatus.LIVE, statuses.status(live))
    }

    @Test fun broadcastersAreReadAtMostOneHundredAtATime() {
        val many = (1..150).map { source(100 + it, broadcaster("${1000 + it}")) }
        open(many); deliver()
        assertEquals(listOf(100, 50), opened.single().reads.map { it.size })
    }

    @Test fun theViewersLiveCheckUpdatesThePicker() {
        open(); deliver()
        var answer: CatalogResult<TwitchLiveIdentity> = CatalogResult.Failure(CatalogFailure.NOT_FOUND)
        val resolver = statuses.reporting(instance, object : TwitchLiveIdentityResolver {
            override fun begin(resource: CatalogResource) = answer
            override fun confirm(identity: TwitchLiveIdentity): CatalogResult<Unit> = CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
            override fun canPublish(identity: TwitchLiveIdentity) = false
            override fun close() = Unit
        })
        assertSame(answer, resolver.begin(live.entry.resource)); deliver()
        assertEquals(PickerLiveStatus.OFFLINE, statuses.status(live))
        answer = CatalogResult.Value(TwitchLiveIdentity(offline.entry.resource, "channel102"))
        resolver.begin(offline.entry.resource); deliver()
        assertEquals(PickerLiveStatus.LIVE, statuses.status(offline))
        // A failure that says nothing about live status changes nothing.
        answer = CatalogResult.Failure(CatalogFailure.TEMPORARY)
        resolver.begin(offline.entry.resource); deliver()
        assertEquals(PickerLiveStatus.LIVE, statuses.status(offline))
        // A viewer result is current: returning to the picker does not check it.
        reshow(); deliver()
        assertEquals(1, opened.size)
    }

    // The shared core's trigger rule, as on the web: the picker checks when
    // it becomes visible, never while Watch starts or plays.
    @Test fun watchAbandonsTheCheckAndItsEndChecksAgain() {
        statuses.setup(sources)
        assertEquals(PickerLiveStatus.CHECKING, statuses.status(live)); assertFalse(statuses.canRead)
        assertTrue(opened.isEmpty())
        statuses.visible(shown = true, watching = false)
        assertTrue(statuses.canRead); assertEquals(1, opened.size)
        // Showing the picker again while it is visible does not check.
        statuses.visible(shown = true, watching = false); assertEquals(1, opened.size)
        // Watch starting abandons the check: its answers are ignored.
        statuses.visible(shown = true, watching = true)
        assertFalse(statuses.canRead)
        deliver()
        assertEquals(PickerLiveStatus.CHECKING, statuses.status(live))
        // Nothing is checked while Watch is active, even after a pause.
        now += 120_000
        statuses.visible(shown = false, watching = true); statuses.visible(shown = true, watching = true)
        assertEquals(1, opened.size)
        // Watch ending with the picker in front checks again.
        statuses.visible(shown = true, watching = false); deliver()
        assertEquals(2, opened.size)
        assertEquals(PickerLiveStatus.LIVE, statuses.status(live))
    }

    // #1995: each fresh live or offline result is a live-status read for the provider-data store.
    @Test fun freshResultsAreRecordedAsLiveStatusReads() {
        val recorded = mutableListOf<Pair<String, List<ProviderDataRead>>>()
        val recording = PickerLiveStatuses({ task -> task.run() }, { action -> queued += action }, { now },
            record = { id, reads -> recorded += id to reads }) { Catalog().also { opened += it } }
        recording.setup(sources); recording.visible(shown = true, watching = false)
        assertTrue(recorded.isEmpty())
        deliver()
        assertEquals(setOf(instance), recorded.map { it.first }.toSet())
        val reads = recorded.flatMap { it.second }
        assertEquals(mapOf("101" to Availability.LIVE, "102" to Availability.OFFLINE, "alias" to Availability.OFFLINE),
            reads.associate { it.resource.identity to it.availability })
        assertTrue(reads.all { it.readAtMs == now && it.title == null && ProviderDataField.AVAILABILITY !in it.unread })
        // A result already recorded is not recorded again.
        recorded.clear()
        recording.visible(shown = false, watching = false); recording.visible(shown = true, watching = false); deliver()
        assertTrue(recorded.isEmpty())
    }
}
