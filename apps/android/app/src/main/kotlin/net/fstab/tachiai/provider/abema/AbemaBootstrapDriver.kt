package net.fstab.tachiai.provider.abema

import android.os.Handler
import android.webkit.WebView
import java.util.concurrent.Executor
import net.fstab.tachiai.core.AbemaBootstrapReadException
import net.fstab.tachiai.core.AbemaBootstrapSlot
import net.fstab.tachiai.core.AbemaLicenseBinding
import net.fstab.tachiai.core.AbemaLicenseContent
import net.fstab.tachiai.core.AbemaQueryPair
import net.fstab.tachiai.core.AbemaReplayStream
import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.AbemaSlotAccess
import net.fstab.tachiai.core.abemaAppVersion
import net.fstab.tachiai.core.abemaBootstrapChannel
import net.fstab.tachiai.core.AbemaReplayDelivery
import net.fstab.tachiai.core.abemaBootstrapChannelSource
import net.fstab.tachiai.core.abemaBootstrapDeliveryEpisodeSource
import net.fstab.tachiai.core.abemaBootstrapPhaseRefusal
import net.fstab.tachiai.core.abemaBootstrapProgram
import net.fstab.tachiai.core.abemaBootstrapProgramUrl
import net.fstab.tachiai.core.abemaBootstrapRegion
import net.fstab.tachiai.core.abemaBootstrapSlot
import net.fstab.tachiai.core.abemaBootstrapSlotSource
import net.fstab.tachiai.core.abemaLicenseAllowed
import net.fstab.tachiai.core.abemaLicenseUrl
import net.fstab.tachiai.core.abemaModernChannelsUrl
import net.fstab.tachiai.core.abemaReplayDeliverySourceBound
import net.fstab.tachiai.core.abemaRequestUrl
import net.fstab.tachiai.core.abemaReplayStreamDelivery
import net.fstab.tachiai.core.revealAbemaBootstrapMediaToken
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/** What the bootstrap page prepares, as its start arguments name it (#1300). */
internal sealed class AbemaBootstrapSource {
    /** A replay: a configured episode, or the historical sample when not [configured]. */
    data class Replay(val episodeId: String, val configured: Boolean) : AbemaBootstrapSource()
    /** A live channel: configured, or the historical sample; [modern] is the modern channel context. */
    data class Channel(val channelId: String, val configured: Boolean, val diagnostic: Boolean,
        val modern: Boolean) : AbemaBootstrapSource()
    /** A broadcast slot; [continuous] plays an airing slot's live channel. */
    data class Slot(val channelId: String, val slotId: String, val continuous: Boolean) : AbemaBootstrapSource()
}

/**
 * The slot authority the saved account handed the page: its Premium expiry
 * and its Chase candidate. Held in memory for the run only.
 */
internal class AbemaBootstrapSlotAccount(val premiumExpiresAtMs: Long?, val chaseExpiresAtMs: Long?,
    val chaseAuthorityIds: List<String>)

/** The page's phase and failure category for a refused answer. */
internal data class AbemaBootstrapPageRefusal(val phase: String?, val failure: String)

/**
 * The page's refusal for a core read refusal: the shared core's mapping
 * (#1374). Validation keeps the current phase; a rule with its own phase
 * names it; the channel phases only in the diagnostic channel mode.
 */
internal fun abemaBootstrapReadRefusal(error: AbemaBootstrapReadException, diagnostic: Boolean): AbemaBootstrapPageRefusal =
    abemaBootstrapPhaseRefusal(error, diagnostic).let { AbemaBootstrapPageRefusal(it.phase, it.failure) }

private const val UNKNOWN = "UNKNOWN"

/**
 * The replay deliveries Android's player plays (#1563): DASH with the
 * custom Clear Key system through the license helper. The page filters the
 * provider's streams by them and the core admits only them.
 */
internal val ANDROID_REPLAY_DELIVERIES = listOf(AbemaReplayDelivery.DASH_CUSTOM_CLEAR_KEY)

/** [ANDROID_REPLAY_DELIVERIES] as the page's start argument names them. */
internal const val ANDROID_REPLAY_DELIVERIES_ARGUMENT = "[\"dashCustomClearKey\"]"

/** The bootstrap page's step API: `window[name][function](...arguments)`. */
internal interface AbemaBootstrapPage {
    /** The raw `evaluateJavascript` result of the call, or null without the page. */
    fun call(function: String, arguments: List<Any?>, onResult: (String?) -> Unit)
}

/** Where the driver's callbacks run: the page's (main) thread. */
internal interface AbemaBootstrapMain {
    fun post(action: () -> Unit)
    fun delay(millis: Long, action: () -> Unit)
}

/** A JavaScript argument list of JSON strings, numbers, booleans and nulls. */
internal fun abemaBootstrapArguments(arguments: List<Any?>): String = arguments.joinToString(",") { value ->
    when (value) {
        null -> "null"
        is String -> JSONObject.quote(value)
        is Boolean, is Int, is Long -> value.toString()
        else -> throw IllegalArgumentException("Unsupported bootstrap argument")
    }
}

/** The page in a WebView, called only while [allowed]. */
internal class AbemaBootstrapWebPage(private val view: () -> WebView?, private val name: String,
    private val allowed: () -> Boolean = { true }) : AbemaBootstrapPage {
    override fun call(function: String, arguments: List<Any?>, onResult: (String?) -> Unit) {
        val target = view()
        if (target == null || !allowed() || !function.matches(Regex("[a-zA-Z]{1,32}"))) { onResult(null); return }
        target.evaluateJavascript("(() => { const h = window['$name']; return h ? h.$function(" +
            abemaBootstrapArguments(arguments) + ") ?? null : null; })()") { onResult(it) }
    }
}

internal class AbemaBootstrapHandlerMain(private val handler: Handler) : AbemaBootstrapMain {
    override fun post(action: () -> Unit) { handler.post(action) }
    override fun delay(millis: Long, action: () -> Unit) { handler.postDelayed(action, millis) }
}

/**
 * Drives the native bootstrap page after its identity is ready (#1300): it
 * asks the page for each request, reads each answer back with the shared
 * core on [worker] and hands the page only what its next step needs: each
 * request's URL is the core's too (#1374). A refusal names the page's
 * closed phase and category; the page's own failures stand. The media token
 * is held in memory for the run only.
 */
internal class AbemaBootstrapDriver(
    private val source: AbemaBootstrapSource,
    private val page: AbemaBootstrapPage,
    private val main: AbemaBootstrapMain,
    private val worker: Executor,
    private val live: () -> Boolean,
    private val slotAccount: () -> AbemaBootstrapSlotAccount? = { null },
    private val now: () -> Long = System::currentTimeMillis,
    private val onFailure: (Throwable) -> Unit = {},
) {
    private var engaged = false
    private var finished = false
    private var mediaToken: String? = null
    private var regionObject: String? = null

    /** The channel a run selects: a channel run's, or an airing slot's. */
    private class ChannelRun(val id: String, val configured: Boolean, val diagnostic: Boolean, val modern: Boolean)

    val done: Boolean get() = finished

    /**
     * Begins once the page waits for its media token; before that each call
     * leaves the driver ready to be asked again.
     */
    fun start() {
        if (engaged || finished || !live()) return
        engaged = true
        page.call("step", emptyList()) { raw ->
            if (finished || !live()) return@call
            if (quoted(raw, 256) == "token") guarded { locale() } else engaged = false
        }
    }

    fun close() { finished = true; mediaToken = null; regionObject = null }

    private fun active() = !finished && live()

    private fun guarded(action: () -> Unit) {
        try { action() } catch (error: Exception) { onFailure(error); protocol() }
    }

    private fun halt() = close()

    /** A null result: the page has stopped with its own category. Anything else unreadable is refused. */
    private fun ended(raw: String?) = if (raw == null || raw == "null") halt() else protocol()

    /** The page refuses with the current phase: Kotlin could not continue. */
    private fun protocol() = refuse(AbemaBootstrapPageRefusal(null, UNKNOWN))

    private fun refuse(refusal: AbemaBootstrapPageRefusal, startAtSeconds: Long? = null) {
        if (finished) return
        halt()
        page.call("refuse", listOf(refusal.phase, refusal.failure) + listOfNotNull(startAtSeconds)) {}
    }

    private fun call(function: String, arguments: List<Any?> = emptyList(), onResult: (String?) -> Unit) {
        if (!active()) return
        page.call(function, arguments) { raw -> if (active()) guarded { onResult(raw) } }
    }

    /** An asynchronous step: its handle, or the page has stopped. */
    private fun start(function: String, arguments: List<Any?> = emptyList(), next: (Int) -> Unit) =
        call(function, arguments) { raw ->
            val handle = raw?.toIntOrNull()?.takeIf { it > 0 } ?: return@call ended(raw)
            next(handle)
        }

    /** A step's held text, in chunks; the page releases it unless [keep]. */
    private fun read(handle: Int, maximum: Int, keep: Boolean = false, done: (String) -> Unit) {
        fun answer() {
            call("reply", listOf(handle)) { raw ->
                val value = nested(raw, 256) ?: return@call ended(raw)
                when (value.opt("state")) {
                    "PENDING" -> main.delay(REPLY_POLL_MS) { if (active()) guarded { answer() } }
                    "DONE" -> {
                        val length = (value.opt("length") as? Int)?.takeIf { it in 0..maximum } ?: return@call protocol()
                        val text = StringBuilder(length)
                        fun chunk() {
                            if (text.length == length) {
                                if (!keep) page.call("release", listOf(handle)) {}
                                done(text.toString()); return
                            }
                            call("body", listOf(handle, text.length)) { rawChunk ->
                                val part = quoted(rawChunk, REPLY_CHUNK_RAW) ?: return@call ended(rawChunk)
                                if (part.isEmpty() || text.length + part.length > length) return@call protocol()
                                text.append(part); chunk()
                            }
                        }
                        chunk()
                    }
                    else -> protocol()
                }
            }
        }
        answer()
    }

    /** A core read on the worker; its refusal is the page's. */
    private fun <T> parse(diagnostic: Boolean = false, read: () -> T, done: (T) -> Unit) {
        worker.execute {
            val result = runCatching(read)
            main.post {
                if (!active()) return@post
                result.fold({ value -> guarded { done(value) } }) { error ->
                    if (error is AbemaBootstrapReadException) refuse(abemaBootstrapReadRefusal(error, diagnostic))
                    else { onFailure(error); protocol() }
                }
            }
        }
    }

    /** The browser's language and time zone, which the media token names. */
    private fun locale() = call("locale") { raw ->
        val value = nested(raw, 1024) ?: return@call ended(raw)
        val language = value.opt("language") as? String ?: return@call protocol()
        val timeZone = value.opt("timeZone") as? String ?: return@call protocol()
        token(abemaRequestUrl(AbemaRequest.MediaToken(language, timeZone)) ?: return@call protocol())
    }

    private fun token(url: String) = start("token", listOf(url)) { handle ->
        read(handle, TOKEN_UNITS) { text ->
            parse(read = { revealAbemaBootstrapMediaToken(text) }) { token ->
                mediaToken = token
                call("mediaToken", listOf(token, abemaAppVersion())) { raw ->
                    if (quoted(raw, 256) != "ACCEPTED") return@call ended(raw)
                    when (source) {
                        is AbemaBootstrapSource.Replay -> program(source)
                        is AbemaBootstrapSource.Channel -> {
                            val channel = ChannelRun(source.channelId, source.configured, source.diagnostic, source.modern)
                            if (source.modern) region { context(channel) } else channels(channel)
                        }
                        is AbemaBootstrapSource.Slot -> region { slot(source) }
                    }
                }
            }
        }
    }

    /** The public region page, then its CDN check when it asks for one. */
    private fun region(next: () -> Unit) = start("region", listOf(abemaUrl(AbemaRequest.RegionPage))) { handle ->
        read(handle, PAGE_UNITS) { text ->
            parse(read = { abemaBootstrapRegion(text) }) { region ->
                regionObject = region.objectJson
                if (!region.status) next()
                else start("regionCheck", listOf(region.cdnUrl)) { check -> read(check, 0) { next() } }
            }
        }
    }

    /**
     * The modern context: the page names the provider's division and device
     * type ID, and the channel list is the core's URL for them.
     */
    private fun context(channel: ChannelRun) = start("context", listOf(checkNotNull(regionObject))) { handle ->
        read(handle, CONTEXT_UNITS) { text ->
            val value = json(text) ?: return@read protocol()
            val division = when (value.opt("division")) {
                JSONObject.NULL -> false
                1 -> true
                else -> return@read protocol()
            }
            val dtid = value.opt("dtid").takeUnless { it == JSONObject.NULL }
            if (value.length() != 2 || dtid != null && dtid !is String) return@read protocol()
            val url = abemaModernChannelsUrl(division, dtid as String?) ?: return@read protocol()
            start("modernChannels", listOf(url)) { list -> channelList(list, channel) }
        }
    }

    private fun channels(channel: ChannelRun) =
        start("channels", listOf(abemaUrl(AbemaRequest.Channels))) { handle -> channelList(handle, channel) }

    private fun channelList(handle: Int, channel: ChannelRun) =
        read(handle, if (channel.configured) ANSWER_UNITS else SAMPLE_CHANNEL_UNITS) { text ->
            parse(channel.diagnostic, { abemaBootstrapChannel(text, channel.id, channel.configured, !channel.modern) }) { selected ->
                call("channelSource", listOf(selected)) { raw ->
                    val value = nested(raw, SOURCE_RAW) ?: return@call ended(raw)
                    val uri = value.opt("uri") as? String ?: return@call protocol()
                    val dtid = value.opt("dtid").takeUnless { it == JSONObject.NULL }
                    if (dtid != null && dtid !is String) return@call protocol()
                    if (!channel.configured) return@call legacyLicense(AbemaLicenseContent.Channel(channel.id))
                    val token = checkNotNull(mediaToken)
                    parse(read = { abemaBootstrapChannelSource(uri, channel.id, token, channel.modern, dtid as String?) }) {
                        if (it) legacyLicense(AbemaLicenseContent.Channel(channel.id)) else protocol()
                    }
                }
            }
        }

    private fun slot(slot: AbemaBootstrapSource.Slot) = start("slot", listOf(abemaUrl(AbemaRequest.Slot(slot.slotId)))) { handle ->
        read(handle, ANSWER_UNITS) { text ->
            val at = now()
            val account = slotAccount()
            val premium = account?.premiumExpiresAtMs
            val chase = account?.takeIf { (it.chaseExpiresAtMs ?: return@takeIf false) > at }?.chaseAuthorityIds
            val access = AbemaSlotAccess(slot.continuous, premium != null)
            val lapsed = slot.continuous && premium != null && premium <= at
            parse(read = { abemaBootstrapSlot(text, slot.channelId, slot.slotId, access, chase, lapsed, at) }) { plan ->
                when (plan) {
                    is AbemaBootstrapSlot.NotStarted ->
                        refuse(AbemaBootstrapPageRefusal("SLOT_NOT_STARTED", UNKNOWN), plan.startMs / 1000)
                    is AbemaBootstrapSlot.Linear -> call("linear") { raw ->
                        when (quoted(raw, 256)) {
                            "MODERN" -> context(ChannelRun(slot.channelId, true, false, true))
                            "LEGACY" -> channels(ChannelRun(slot.channelId, true, false, false))
                            else -> ended(raw)
                        }
                    }
                    is AbemaBootstrapSlot.CatchUp ->
                        slotSource(slot, plan.playlistsJson, false, plan.expiresAtMs, plan.timelinePrefix)
                    is AbemaBootstrapSlot.Chase -> slotSource(slot, plan.playlistsJson, true, plan.expiresAtMs, null)
                    // Only for a host that does not play the advertised playlists (#1563).
                    is AbemaBootstrapSlot.Resource -> protocol()
                }
            }
        }
    }

    private fun slotSource(slot: AbemaBootstrapSource.Slot, playlists: String, chase: Boolean, expiresAtMs: Long,
        timeline: String?) = call("slotSource", listOf(playlists, chase, expiresAtMs, timeline)) { raw ->
        val uri = nested(raw, SOURCE_RAW)?.opt("uri") as? String ?: return@call ended(raw)
        val token = checkNotNull(mediaToken)
        parse(read = { abemaBootstrapSlotSource(uri, slot.slotId, token) }) {
            if (it) legacyLicense(AbemaLicenseContent.Slot(slot.slotId)) else protocol()
        }
    }

    private fun program(replay: AbemaBootstrapSource.Replay) = start("program",
        listOf(checkNotNull(abemaBootstrapProgramUrl(replay.episodeId.takeIf { replay.configured })))) { handle ->
        // The page keeps the answer for the provider's program DTO.
        read(handle, ANSWER_UNITS, keep = true) { text ->
            parse(read = { abemaBootstrapProgram(text, replay.episodeId, replay.configured, now()) }) { program ->
                // A configured program's gateway is the core's URL for its arin.
                val gateway = if (!replay.configured) null
                    else abemaRequestUrl(AbemaRequest.PlaybackResources(program.arin)) ?: return@parse protocol()
                start("programSource", listOf(handle, program.arin, program.expiresAtMs, program.timelinePrefix, gateway)) { chosen ->
                    read(chosen, REPLAY_SOURCE_UNITS) { result ->
                        val source = json(result)?.let(::replaySource) ?: return@read protocol()
                        val delivery = abemaReplayStreamDelivery(source.stream, ANDROID_REPLAY_DELIVERIES)
                            ?: return@read protocol()
                        if (!replay.configured) return@read replayLicense(replay)
                        val token = checkNotNull(mediaToken)
                        parse(read = {
                            abemaBootstrapDeliveryEpisodeSource(delivery, source.uri, replay.episodeId, token) &&
                                abemaReplayDeliverySourceBound(delivery, source.uri, source.advertised, replay.episodeId,
                                    token, source.manifestQuery)
                        }) {
                            if (it) replayLicense(replay) else protocol()
                        }
                    }
                }
            }
        }
    }

    private class ReplaySource(val uri: String, val advertised: String, val manifestQuery: List<AbemaQueryPair>,
        val stream: AbemaReplayStream)

    /** The page's replay selection: what the core checks before the license (#1373). */
    private fun replaySource(value: JSONObject): ReplaySource? {
        val uri = value.opt("uri") as? String ?: return null
        val advertised = value.opt("advertised") as? String ?: return null
        val query = value.opt("manifestQuery") as? JSONArray ?: return null
        val stream = value.opt("stream") as? JSONObject ?: return null
        if (value.length() != 4 || stream.length() != 4 || query.length() > MANIFEST_QUERY_PAIRS) return null
        val pairs = (0 until query.length()).map { index ->
            val pair = query.opt(index) as? JSONObject ?: return null
            if (pair.length() != 2) return null
            AbemaQueryPair(pair.opt("name") as? String ?: return null, pair.opt("value") as? String ?: return null)
        }
        return ReplaySource(uri, advertised, pairs, AbemaReplayStream(
            stream.opt("technology") as? String ?: return null, stream.opt("systemId") as? String ?: return null,
            stream.opt("rawKey") as? Boolean ?: return null, stream.opt("adMode") as? String ?: return null))
    }

    /**
     * A channel or slot's legacy ClearKey license: the core's URL with the
     * run's media token.
     */
    private fun legacyLicense(content: AbemaLicenseContent) {
        val url = abemaLicenseUrl(content, checkNotNull(mediaToken)) ?: return protocol()
        license(url) { it == url }
    }

    /**
     * A replay's license is the provider's configuration: bound to the
     * configured episode and the run's media token, or any content for the
     * historical sample.
     */
    private fun replayLicense(replay: AbemaBootstrapSource.Replay) = license(null) { uri ->
        if (replay.configured) abemaLicenseAllowed(uri, "POST", AbemaLicenseBinding.Episode(replay.episodeId), mediaToken)
        else abemaLicenseAllowed(uri, "POST", AbemaLicenseBinding.Unbound, null)
    }

    /** The license configuration; at READY the session's own poll takes over. */
    private fun license(url: String?, accepted: (String) -> Boolean) = call("license", listOf(url)) { raw ->
        val uri = nested(raw, SOURCE_RAW)?.opt("uri") as? String ?: return@call ended(raw)
        if (!accepted(uri)) return@call protocol()
        call("ready") { ready -> if (quoted(ready, 256) == "READY") halt() else ended(ready) }
    }

    private fun quoted(raw: String?, maximum: Int): String? = runCatching {
        val outer = JSONTokener(raw?.takeIf { it.length <= maximum } ?: return null)
        (outer.nextValue() as? String)?.takeIf { outer.nextClean() == '\u0000' }
    }.getOrNull()

    private fun json(text: String): JSONObject? = runCatching {
        val inner = JSONTokener(text)
        (inner.nextValue() as? JSONObject)?.takeIf { inner.nextClean() == '\u0000' }
    }.getOrNull()

    private fun nested(raw: String?, maximum: Int): JSONObject? = quoted(raw, maximum)?.let(::json)

    companion object {
        private const val REPLY_POLL_MS = 20L
        private const val REPLY_CHUNK_RAW = 262_144 * 6 + 2
        /** The longest answers, in UTF-16 units (no more than their bytes). */
        private const val TOKEN_UNITS = 64 * 1024
        private const val PAGE_UNITS = 512 * 1024
        private const val ANSWER_UNITS = 512 * 1024
        private const val SAMPLE_CHANNEL_UNITS = 1024 * 1024
        /** The modern context's division and device type ID. */
        private const val CONTEXT_UNITS = 1024
        /** A selected source's result: a URL of at most 2,048 units, then escaped. */
        private const val SOURCE_UNITS = 2048 + 256
        private const val MANIFEST_QUERY_PAIRS = 64
        // A replay's selection: the selected and advertised manifests (2,048
        // each), the provider's manifest-query pairs and the stream's facts.
        private const val REPLAY_SOURCE_UNITS = 2048 * 2 + 8192 + 512
        private const val SOURCE_RAW = (SOURCE_UNITS * 6 + 2) * 2
    }
}
