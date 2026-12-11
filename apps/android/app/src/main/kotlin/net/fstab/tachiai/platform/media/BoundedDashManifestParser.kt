package net.fstab.tachiai.platform.media

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.ParserException
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.dash.manifest.AdaptationSet
import androidx.media3.exoplayer.dash.manifest.Period
import androidx.media3.exoplayer.dash.manifest.UrlTemplate
import androidx.media3.exoplayer.dash.manifest.BaseUrl
import androidx.media3.exoplayer.dash.DashSegmentIndex
import androidx.media3.exoplayer.dash.manifest.DashManifest
import androidx.media3.exoplayer.dash.manifest.DashManifestParser
import androidx.media3.exoplayer.dash.manifest.RangedUri
import androidx.media3.exoplayer.dash.manifest.SegmentBase
import androidx.media3.exoplayer.dash.manifest.UtcTimingElement
import androidx.media3.exoplayer.upstream.ParsingLoadable
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.URI
import java.time.Instant
import org.xmlpull.v1.XmlPullParser
import org.xmlpull.v1.XmlPullParserFactory
import net.fstab.tachiai.core.DashPeriodRef
import net.fstab.tachiai.core.DashSegmentRangeInput
import net.fstab.tachiai.core.DashSegmentWindow
import net.fstab.tachiai.core.DashSegmentWindowInput
import net.fstab.tachiai.core.DashTimelineEntry
import net.fstab.tachiai.core.DashTimelineInput
import net.fstab.tachiai.core.dashAttributeAllowed
import net.fstab.tachiai.core.dashBaseUrlElement
import net.fstab.tachiai.core.dashLocationAllowed
import net.fstab.tachiai.core.dashManifestShapeAllowed
import net.fstab.tachiai.core.dashPeriodId
import net.fstab.tachiai.core.dashPeriodKey
import net.fstab.tachiai.core.dashPeriodsOutOfSync
import net.fstab.tachiai.core.dashRepresentationBaseUrlsAllowed
import net.fstab.tachiai.core.dashRetainedPeriods
import net.fstab.tachiai.core.dashRetentionLimits
import net.fstab.tachiai.core.dashSegmentRange
import net.fstab.tachiai.core.dashSegmentWindow
import net.fstab.tachiai.core.dashTimelineElement
import net.fstab.tachiai.core.dashTimelineRetention

internal enum class DashManifestPolicyEvent { DECLARED_PATHS, REFUSED }

// #568/#618: the manifest window reaches this far beyond the rewind buffer's
// span, so a retained segment straddling the eviction horizon stays inside it.
// The retention rules here are the shared core's (#1375, dash_*).
internal val RETAINED_WINDOW_SLACK_MS: Long = dashRetentionLimits().retainedWindowSlackMs
internal enum class DashManifestPolicyStage {
    INPUT, PREFLIGHT, ATTRIBUTES, SDK_PARSE, MODEL_COUNTS, REPRESENTATIONS, SEGMENT_INDEX, SEGMENT_RANGE, RANGED_URI, MODEL_POLICY, PUBLISH,
}

// #1344: a manifest request that failed or was refused while its body was
// read. It is the request's failure, which its data source already reported
// and the retry rule judges, as when the request fails to open; not a refusal
// of the manifest.
internal class DashManifestReadFailure(val error: IOException) : Exception(null, null, false, false)

// A manifest's whole body within the core's byte bound. Android-free seam:
// a failed read throws DashManifestReadFailure, anything else here refuses.
internal fun readDashManifestInput(input: InputStream, canRun: () -> Boolean): ByteArray {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(4096)
    while (true) {
        require(canRun())
        val size = try { input.read(buffer) } catch (error: IOException) { throw DashManifestReadFailure(error) }
        if (size < 0) break
        require(output.size() + size <= DASH_MANIFEST.bytes)
        output.write(buffer, 0, size)
    }
    return output.toByteArray()
}

// The core's attribute rule (#1487) for each attribute of the manifest as
// Media3's parser reads it: namespace-unaware, so by its written name,
// namespace declarations too, with the value as XML decodes it.
internal fun dashAttributesAllowed(bytes: ByteArray, canRun: () -> Boolean): Boolean {
    val parser = XmlPullParserFactory.newInstance().newPullParser()
    parser.setInput(ByteArrayInputStream(bytes), null)
    while (true) {
        if (!canRun()) return false
        when (parser.next()) {
            XmlPullParser.END_DOCUMENT -> return true
            XmlPullParser.START_TAG -> for (index in 0 until parser.attributeCount)
                if (!dashAttributeAllowed(parser.getAttributeName(index), parser.getAttributeValue(index))) return false
        }
    }
}

// Delegate DASH inheritance/template semantics to the same SDK as playback.
// Preflight is provider supplied; it must reject DTDs and bound XML structure.
@UnstableApi
internal class BoundedDashManifestParser(
    private val manifestUri: URI,
    private val policy: DeclaredDashMediaPolicy,
    private val preflight: (String) -> Boolean,
    private val canRun: () -> Boolean,
    private val onEvent: (DashManifestPolicyEvent, Int) -> Unit,
    private val onRefusal: (DashManifestPolicyStage) -> Unit = {},
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val validateModel: (DashManifest) -> Boolean = { true },
    // #568: a live feed's in-memory rewind buffer. Segments and periods the
    // provider drops stay in this normalized manifest while they are cached.
    private val liveCache: NativeLiveSegmentCache? = null,
    // #722: a live refresh that lost a period Media3 still plays, retried.
    private val onOutOfSync: () -> Unit = {},
) : ParsingLoadable.Parser<DashManifest> {
    // Timeline entries seen in earlier refreshes, per period/adaptation/timescale.
    private val retainedTimelines = HashMap<String, List<DashTimelineEntry>>()
    private var lastPeriods: List<Period> = emptyList()

    override fun parse(uri: Uri, input: InputStream): DashManifest {
        var stage = DashManifestPolicyStage.INPUT
        try {
            require(canRun() && URI(uri.toString()) == manifestUri)
            val bytes = readDashManifestInput(input, canRun)
            // #618: one live value sizes both this manifest's window and the
            // cache's eviction horizon, read once per refresh.
            var extensionMs: Long? = null
            fun widened(depthMs: Long): Long = if (liveCache == null || depthMs <= 0) depthMs else
                depthMs + (extensionMs ?: liveCache.windowExtensionMs(depthMs).also { extensionMs = it })
            stage = DashManifestPolicyStage.PREFLIGHT
            require(preflight(bytes.toString(Charsets.UTF_8)))
            stage = DashManifestPolicyStage.ATTRIBUTES
            require(dashAttributesAllowed(bytes, canRun))
            stage = DashManifestPolicyStage.SDK_PARSE
            val delegate = object : NullableTemplateDashManifestParser() {
                private var timelineElements = 0L
                private var baseCalls = 0L
                private val elementTimes = java.util.IdentityHashMap<SegmentBase.SegmentTimelineElement, LongArray>()
                private var periodKey: String? = null
                private var adaptationIndex = -1
                override fun buildSegmentTimelineElement(startTime: Long, duration: Long): SegmentBase.SegmentTimelineElement {
                    // The core's rule for each element (#1375).
                    timelineElements = requireNotNull(dashTimelineElement(timelineElements, duration))
                    require(canRun())
                    return super.buildSegmentTimelineElement(startTime, duration)
                        .also { elementTimes[it] = longArrayOf(startTime, duration) }
                }
                override fun parsePeriod(xpp: XmlPullParser, parentBaseUrls: List<BaseUrl>, defaultStartMs: Long,
                    baseUrlAvailabilityTimeOffsetUs: Long, availabilityStartTimeMs: Long, timeShiftBufferDepthMs: Long,
                    dvbProfileDeclared: Boolean): android.util.Pair<Period, Long> {
                    periodKey = dashPeriodId(xpp.getAttributeValue(null, "id"))
                    adaptationIndex = -1
                    try { return super.parsePeriod(xpp, parentBaseUrls, defaultStartMs, baseUrlAvailabilityTimeOffsetUs,
                        availabilityStartTimeMs, timeShiftBufferDepthMs, dvbProfileDeclared) }
                    finally { periodKey = null }
                }
                override fun parseAdaptationSet(xpp: XmlPullParser, parentBaseUrls: List<BaseUrl>, segmentBase: SegmentBase?,
                    periodDurationMs: Long, baseUrlAvailabilityTimeOffsetUs: Long, segmentBaseAvailabilityTimeOffsetUs: Long,
                    periodStartUnixTimeMs: Long, timeShiftBufferDepthMs: Long, dvbProfileDeclared: Boolean): AdaptationSet {
                    adaptationIndex++
                    return super.parseAdaptationSet(xpp, parentBaseUrls, segmentBase, periodDurationMs,
                        baseUrlAvailabilityTimeOffsetUs, segmentBaseAvailabilityTimeOffsetUs, periodStartUnixTimeMs,
                        timeShiftBufferDepthMs, dvbProfileDeclared)
                }
                override fun buildTemplate(initialization: RangedUri?, timescale: Long, presentationTimeOffset: Long,
                    startNumber: Long, endNumber: Long, duration: Long, timeline: List<SegmentBase.SegmentTimelineElement>?,
                    availabilityTimeOffsetUs: Long, initializationTemplate: UrlTemplate?, mediaTemplate: UrlTemplate?,
                    timeShiftBufferDepthMs: Long, periodStartUnixTimeMs: Long): SegmentBase.SegmentTemplate {
                    val key = periodKey
                    val cache = liveCache
                    var merged = timeline
                    var start = startNumber
                    if (cache != null && key != null && !timeline.isNullOrEmpty() && timescale > 0 && mediaTemplate != null) {
                        val times = timeline.map { checkNotNull(elementTimes[it]) }
                        val historyKey = "$key|$adaptationIndex|$timescale|$presentationTimeOffset"
                        // Renumber only when segment URLs do not depend on $Number$.
                        val numbered = mediaTemplate.buildUri("r", 1, 0, 0) != mediaTemplate.buildUri("r", 2, 0, 0)
                        val retention = checkNotNull(dashTimelineRetention(DashTimelineInput(
                            retainedTimelines[historyKey].orEmpty(), times.map { DashTimelineEntry(it[0], it[1]) },
                            cache.cachedStartsUs(key, adaptationIndex).toList(), timescale, presentationTimeOffset,
                            numbered, startNumber)))
                        retainedTimelines[historyKey] = retention.history
                        if (retention.prepend.isNotEmpty()) {
                            merged = retention.prepend.map { buildSegmentTimelineElement(it.time, it.duration) } + timeline
                            start = retention.startNumber
                        }
                    }
                    return defaultTemplate(initialization, timescale, presentationTimeOffset, start, endNumber,
                        duration, merged, availabilityTimeOffsetUs, initializationTemplate, mediaTemplate,
                        widened(timeShiftBufferDepthMs), periodStartUnixTimeMs)
                }
                override fun parseBaseUrl(parser: XmlPullParser, parents: List<BaseUrl>, dvb: Boolean): List<BaseUrl> {
                    require(canRun())
                    // The core's rule for each base URL element (#1375).
                    return super.parseBaseUrl(parser, parents, dvb).also {
                        baseCalls = requireNotNull(dashBaseUrlElement(baseCalls, parents.size.toLong(), it.size.toLong()))
                    }
                }
            }
            val parsed = delegate.parse(uri, ByteArrayInputStream(bytes))
            stage = DashManifestPolicyStage.MODEL_COUNTS
            // The core's model rules (#1375): its periods, and a Location
            // naming the manifest itself.
            require(dashManifestShapeAllowed(parsed.periodCount.toLong(), 0) &&
                parsed.locations.all { dashLocationAllowed(manifestUri.toString(), it.url.toString()) })
            val serverPeriods = (0 until parsed.periodCount).map(parsed::getPeriod)
            // Periods the provider dropped stay while everything needed from them is cached.
            val keptPeriods = if (liveCache != null && parsed.dynamic)
                nativeRetainedDashPeriods(lastPeriods, serverPeriods, { it.id }, { it.startMs }, liveCache::periodRetainable)
            else emptyList()
            val periods = (keptPeriods + serverPeriods).takeLast(DASH_MANIFEST.periods)
            // #722: Media3 would refuse this refresh and keep playing the
            // previous one. Refuse it here, before it replaces the declared
            // media or the retained periods, as a retryable load error.
            if (liveCache != null && parsed.dynamic &&
                nativeDashPeriodsOutOfSync(lastPeriods.map { it.startMs }, periods.first().startMs, periods.size))
                throw NativeDashManifestOutOfSyncException()
            // Retained periods were bounded when the provider declared them.
            val firstServerPeriod = periods.size - serverPeriods.size
            val windowMs = if (parsed.dynamic) widened(parsed.timeShiftBufferDepthMs) else parsed.timeShiftBufferDepthMs
            val paths = linkedSetOf<String>()
            val cacheSegments = HashMap<URI, NativeLiveSegmentCache.Segment>()
            var generated = 0
            fun add(reference: RangedUri?, base: String) {
                if (reference == null) return
                stage = DashManifestPolicyStage.RANGED_URI
                require(canRun() && ++generated <= DASH_ADMISSION.files * 2 && paths.size < DASH_ADMISSION.files)
                paths.add(reference.resolveUriString(base))
            }
            val nowMs = wallMs()
            val nowUs = Math.multiplyExact(nowMs, 1000)
            val endUs = Math.addExact(nowUs, 120_000_000)
            // Media3 may otherwise perform SNTP outside the HTTP datasource.
            // This debug test explicitly assumes the phone's UTC clock is valid.
            val timing = UtcTimingElement("urn:mpeg:dash:utc:direct:2014", Instant.ofEpochMilli(nowMs).toString())
            val normalized = DashManifest(parsed.availabilityStartTimeMs, parsed.durationMs, parsed.minBufferTimeMs,
                parsed.dynamic, parsed.minUpdatePeriodMs, windowMs,
                parsed.suggestedPresentationDelayMs, parsed.publishTimeMs, parsed.programInformation,
                timing, parsed.serviceDescription, periods, parsed.locations)
            var representations = 0
            for (periodIndex in 0 until normalized.periodCount) {
                val period = normalized.getPeriod(periodIndex)
                val durationUs = normalized.getPeriodDurationUs(periodIndex)
                for ((adaptationIndex, adaptation) in period.adaptationSets.withIndex()) for (representation in adaptation.representations) {
                    stage = DashManifestPolicyStage.REPRESENTATIONS
                    if (periodIndex >= firstServerPeriod)
                        require(dashManifestShapeAllowed(parsed.periodCount.toLong(), (++representations).toLong()))
                    require(dashRepresentationBaseUrlsAllowed(representation.baseUrls.size.toLong()))
                    stage = DashManifestPolicyStage.SEGMENT_INDEX
                    val index = representation.index
                    val numbers = if (index == null) {
                        require(representation.indexUri != null)
                        LongRange.EMPTY
                    } else {
                        stage = DashManifestPolicyStage.SEGMENT_RANGE
                        segmentNumbers(index, durationUs, normalized, period.startMs, nowUs, endUs)
                    }
                    for (base in representation.baseUrls) {
                        add(representation.initializationUri, base.url)
                        add(representation.indexUri, base.url)
                        for (number in numbers) add(checkNotNull(index).getSegmentUrl(number), base.url)
                    }
                    if (liveCache != null && parsed.dynamic && index != null && parsed.availabilityStartTimeMs >= 0) {
                        val periodStartMs = Math.addExact(parsed.availabilityStartTimeMs, period.startMs)
                        val key = dashPeriodKey(period.id, period.startMs)
                        fun segment(startUs: Long, endUs: Long, initialization: Boolean) = NativeLiveSegmentCache.Segment(
                            key, adaptationIndex, adaptation.type, representation.format.id ?: "", representation.format.bitrate,
                            startUs, periodStartMs + startUs / 1000, periodStartMs + endUs / 1000, initialization)
                        for (base in representation.baseUrls) {
                            representation.initializationUri?.let { cacheSegments[URI(it.resolveUriString(base.url))] = segment(0, 0, true) }
                            for (number in numbers) {
                                val startUs = index.getTimeUs(number)
                                cacheSegments[URI(index.getSegmentUrl(number).resolveUriString(base.url))] =
                                    segment(startUs, Math.addExact(startUs, index.getDurationUs(number, durationUs)), false)
                            }
                        }
                    }
                }
            }
            stage = DashManifestPolicyStage.MODEL_POLICY
            require(validateModel(parsed)) // Before publishing any newly declared files.
            require(canRun())
            stage = DashManifestPolicyStage.PUBLISH
            policy.publishDeclared(paths)
            if (liveCache != null && parsed.dynamic) {
                liveCache.publish(cacheSegments, parsed.timeShiftBufferDepthMs)
                lastPeriods = periods
            }
            onEvent(DashManifestPolicyEvent.DECLARED_PATHS, paths.size)
            return normalized
        } catch (error: NativeDashManifestOutOfSyncException) {
            onOutOfSync()
            throw error
        } catch (failure: DashManifestReadFailure) {
            throw failure.error
        } catch (_: Exception) {
            onRefusal(stage)
            onEvent(DashManifestPolicyEvent.REFUSED, 0)
            // A generic IOException is retryable even with minimum retry count
            // zero. Policy refusal is terminal, not a transient network error.
            throw ParserException.createForManifestWithUnsupportedFeature("Native manifest policy refused", null)
        }
    }

    private fun segmentNumbers(index: DashSegmentIndex, durationUs: Long, manifest: DashManifest,
        periodStartMs: Long, nowUs: Long, endUs: Long): LongRange {
        require(durationUs == C.TIME_UNSET || durationUs >= 0)
        val count = index.getSegmentCount(durationUs)
        // Finite indexes return their whole history. A closed long live period
        // must not turn a short live-window admission into thousands of URLs.
        val window = checkNotNull(dashSegmentWindow(DashSegmentWindowInput(manifest.dynamic, count,
            manifest.availabilityStartTimeMs.takeIf { it >= 0 }, periodStartMs, manifest.timeShiftBufferDepthMs,
            durationUs.takeIf { it != C.TIME_UNSET }, nowUs / 1000)))
        when (window) {
            is DashSegmentWindow.Empty -> return LongRange.EMPTY
            is DashSegmentWindow.Live -> {
                val lower = window.lowerUs
                val upper = window.upperUs
                val first = maxOf(index.firstSegmentNum, index.getSegmentNum(lower, durationUs))
                val endExclusive = minOf(Math.addExact(index.firstSegmentNum, count),
                    Math.addExact(index.getSegmentNum(Math.subtractExact(upper, 1), durationUs), 1))
                // getSegmentNum clamps at explicit timeline ends, even when that
                // entire timeline is outside the requested temporal interval.
                val within = first < endExclusive
                val range = checkNotNull(dashSegmentRange(DashSegmentRangeInput(lower, upper, first, endExclusive,
                    if (within) index.getTimeUs(first) else 0, if (within) index.getDurationUs(first, durationUs) else 0,
                    if (within) index.getTimeUs(endExclusive - 1) else 0)))
                return declaredDashSegmentNumbers(range.first, range.count)
            }
            is DashSegmentWindow.Available -> Unit
        }
        val first = index.getFirstAvailableSegmentNum(durationUs, nowUs)
        val futureFirst = index.getFirstAvailableSegmentNum(durationUs, endUs)
        val futureCount = index.getAvailableSegmentCount(durationUs, endUs)
        val endExclusive = Math.addExact(futureFirst, futureCount)
        return declaredDashSegmentNumbers(first, Math.subtractExact(endExclusive, first))
    }
}

// #722: the earlier periods a live manifest keeps after the provider dropped
// them: the newest ones, back to the first that is not retainable. Media3
// matches periods by position and refuses a refresh that lost a period after
// its first one, so a retained period may only leave from the front. A gap
// (for example an ad period with a missed recording between two cached ones)
// ends retention there, as a gap in a timeline does.
internal fun <P> nativeRetainedDashPeriods(previous: List<P>, server: List<P>, id: (P) -> String?,
    startMs: (P) -> Long, retainable: (String) -> Boolean): List<P> {
    val first = server.firstOrNull() ?: return emptyList()
    val candidates = previous.filter { startMs(it) < startMs(first) }
    val kept = dashRetainedPeriods(previous.map { DashPeriodRef(id(it), startMs(it)) },
        server.map { DashPeriodRef(id(it), startMs(it)) },
        candidates.mapNotNull(id).distinct().filter(retainable))
    return candidates.takeLast(kept)
}

// #722: a live refresh is out of sync when, after the periods that ended
// before its first one, the previous refresh had more periods than it has:
// Media3's own rule, which with no reloads left fails the feed (2000).
internal fun nativeDashPeriodsOutOfSync(previousStartsMs: List<Long>, firstStartMs: Long, count: Int): Boolean =
    dashPeriodsOutOfSync(previousStartsMs, firstStartMs, count)

// Retryable, unlike a policy refusal: the provider's next refresh may agree
// with the one the player is still playing.
internal class NativeDashManifestOutOfSyncException : java.io.IOException("Native manifest out of sync")
