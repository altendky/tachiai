package net.fstab.tachiai.model

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.util.Locale
import net.fstab.tachiai.feature.connections.ConfiguredSourceStore
import net.fstab.tachiai.feature.connections.MAX_PAIR_OFFSET_RECORDS
import net.fstab.tachiai.feature.connections.PairOffsetStore
import net.fstab.tachiai.feature.connections.ProviderInstanceStore
import net.fstab.tachiai.feature.connections.ProviderTextTranslationStore
import net.fstab.tachiai.feature.connections.ReplayPositionStore
import net.fstab.tachiai.feature.connections.ViewerSelectionStore
import net.fstab.tachiai.platform.media.NativeQualityCodec
import net.fstab.tachiai.platform.media.NativeQualityKind
import net.fstab.tachiai.platform.media.NativeQualityPreferences
import net.fstab.tachiai.platform.media.NativeQualityRequest
import net.fstab.tachiai.platform.media.NativeQualityTrack
import net.fstab.tachiai.platform.network.CONNECTION_IMPORT_LIMIT
import net.fstab.tachiai.platform.network.ConnectionImportFailure
import net.fstab.tachiai.platform.network.ConnectionProfile
import net.fstab.tachiai.platform.network.ConnectionProfileStore
import net.fstab.tachiai.platform.network.parseConnectionProfile
import net.fstab.tachiai.platform.network.routeConfigurationKey
import net.fstab.tachiai.platform.network.routeConflictKey
import net.fstab.tachiai.platform.network.routeProtocols
import net.fstab.tachiai.platform.network.validConnectionName
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.ConfiguredEpisodeChoice
import net.fstab.tachiai.presentation.ConfiguredFeedAssignments
import net.fstab.tachiai.presentation.ConfiguredFeedChoice
import net.fstab.tachiai.presentation.ConfiguredPlaybackFeed
import net.fstab.tachiai.presentation.ConfiguredPlaybackSelection
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.MAX_CONFIGURED_SOURCES
import net.fstab.tachiai.presentation.MAX_PAIR_OFFSET_MS
import net.fstab.tachiai.presentation.MAX_PROVIDER_INSTANCES
import net.fstab.tachiai.presentation.MAX_PROVIDER_ROUTES
import net.fstab.tachiai.presentation.MAX_REPLAY_POSITION_MS
import net.fstab.tachiai.presentation.MAX_REPLAY_POSITION_RECORDS
import net.fstab.tachiai.presentation.MAX_SCHEDULED_START_EPOCH_MS
import net.fstab.tachiai.presentation.MAX_TRANSLATION_SETTINGS_ENTRIES
import net.fstab.tachiai.presentation.PairOffsetIdentity
import net.fstab.tachiai.presentation.PrototypePlaybackKind
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.PrototypeSlot
import net.fstab.tachiai.presentation.PrototypeSource
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.ProviderInstance
import net.fstab.tachiai.presentation.ProviderSourceLanguage
import net.fstab.tachiai.presentation.ProviderTextTranslationSettings
import net.fstab.tachiai.presentation.SourceRouteChoice
import net.fstab.tachiai.presentation.SourceRouteMode
import net.fstab.tachiai.presentation.configuredLegacyId
import net.fstab.tachiai.presentation.replayPositionKey
import net.fstab.tachiai.presentation.validProviderInstanceId
import net.fstab.tachiai.presentation.validSourceSetupName
import net.fstab.tachiai.provider.abema.abemaPublicResourceTitle
import net.fstab.tachiai.provider.abema.account.AbemaAccountException
import net.fstab.tachiai.provider.abema.account.AbemaAccountFailure
import net.fstab.tachiai.provider.abema.account.AbemaAccountGrantStore
import net.fstab.tachiai.provider.abema.account.AbemaAccountStorage
import net.fstab.tachiai.provider.abema.account.decodedAbemaGrant
import net.fstab.tachiai.provider.abema.parseAbemaPublicResource
import net.fstab.tachiai.provider.catalog.CatalogAvailability
import net.fstab.tachiai.provider.catalog.CatalogEntry
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.CatalogResource
import net.fstab.tachiai.provider.catalog.MAX_CATALOG_DURATION_SECONDS
import net.fstab.tachiai.provider.twitch.DEVICE_RESPONSE_LIMIT
import net.fstab.tachiai.provider.twitch.DeviceAuthResponse
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogAuthException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogGrantStore
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogPublicInput
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogStoreException
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogStoreFailure
import net.fstab.tachiai.provider.twitch.catalog.TwitchHelixException
import net.fstab.tachiai.provider.twitch.catalog.parseTwitchCatalogPublicInput
import net.fstab.tachiai.provider.twitch.catalog.parseTwitchCatalogToken
import net.fstab.tachiai.provider.twitch.catalog.parseTwitchCatalogValidation
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * One adapter per covered suite (path relative to `conformance/model/`). An
 * adapter receives a case's input and its normalized expected value and
 * returns the legacy outcome and the expected value in one comparable shape.
 * The projection is described above each adapter; [NotApplicable] skips a
 * case the legacy code cannot express at all (for example a capability flag
 * Android does not have).
 */
internal object ModelDifferentialAdapters {
    private val ok = { value: Any? -> mapOf("ok" to value) }
    private val err = { kind: Any? -> mapOf("error" to kind) }
    private const val REFUSED = "refused"
    private const val ITEM = "11111111-1111-4111-8111-111111111111"

    private fun JSONObject.string(name: String): String = getString(name)
    private fun JSONObject.optionalString(name: String): String? = if (isNull(name)) null else getString(name)
    private fun JSONObject.optionalObject(name: String): JSONObject? = if (isNull(name)) null else getJSONObject(name)
    private fun JSONObject.optionalLong(name: String): Long? = if (!has(name) || isNull(name)) null else getLong(name)
    private fun tag(value: Any?): String = (value as JSONObject).getString("kind")

    private fun bytes(value: JSONObject): ByteArray = when {
        value.has("utf8") -> value.getString("utf8").toByteArray(Charsets.UTF_8)
        else -> value.getString("hex").let { hex -> ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() } }
    }

    /** Collapses an expected `{"error": …}` to [REFUSED]; keeps `{"ok": …}`. */
    private fun refusedOrOk(expected: Any?, project: (Any?) -> Any? = { it }): Any? {
        val map = expected as Map<*, *>
        return if ("error" in map) err(REFUSED) else ok(project(map["ok"]))
    }

    private fun intent(value: JSONObject): CatalogIntent = when (value.getString("kind")) {
        "channel" -> CatalogIntent.CHANNEL
        "broadcast" -> CatalogIntent.BROADCAST
        "video" -> CatalogIntent.VIDEO
        "collection" -> CatalogIntent.COLLECTION
        else -> throw NotApplicable() // Android has no unsupported-intent value.
    }

    private fun resource(provider: String, value: JSONObject) =
        CatalogResource(ProviderId(provider), value.string("kind"), value.string("identity"), intent(value.getJSONObject("intent")))

    private fun resourceJson(resource: CatalogResource) = mapOf("kind" to resource.kind, "identity" to resource.identity,
        "intent" to mapOf("kind" to resource.intent.name.lowercase(Locale.ROOT)))

    private fun service(token: String): PrototypeService = when (token) {
        "abema" -> PrototypeService.ABEMA
        "twitch" -> PrototypeService.TWITCH
        else -> throw NotApplicable()
    }

    private class Memory(private var bytes: ByteArray?) : PrivateSecretStore {
        override fun read() = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf() }
    }

    private class AbemaMemory(bytes: ByteArray?) : AbemaAccountStorage {
        private val memory = Memory(bytes)
        override fun read() = memory.read()
        override fun write(plaintext: ByteArray) = memory.write(plaintext)
        override fun markForgetPending() {}
        override fun forgetPending() = false
        override fun finishForget() {}
    }

    private fun outcome(block: () -> Any?): Any? = try { ok(block()) } catch (_: NotApplicable) { throw NotApplicable() }
        catch (_: Exception) { err(REFUSED) }

    // Text rule by limit: 64 is Android's provider/route-snapshot name rule
    // (validSourceSetupName), 48 its route profile name (validConnectionName)
    // and 160 its catalog title rule (CatalogEntry). Projected to valid/invalid.
    private fun textValid(value: String, max: Long): Boolean = when (max) {
        64L -> validSourceSetupName(value)
        48L -> validConnectionName(value)
        160L -> runCatching { CatalogEntry(CatalogResource(ProviderId("abema"), "episode", "x", CatalogIntent.VIDEO), value) }.isSuccess
        else -> throw NotApplicable()
    }

    private fun kindTag(id: String) = if (id == "http-connect") "httpConnect" else id
    private fun kindId(tag: String) = when (tag) {
        "wireguard", "socks5", "openvpn", "openconnect" -> tag
        "httpConnect" -> "http-connect"
        else -> throw NotApplicable()
    }

    private fun routeInfo(profile: ConnectionProfile) = mapOf("kind" to mapOf("kind" to kindTag(profile.kind.id)),
        "endpoint" to profile.endpoint, "publicKey" to profile.protocol.publicKey(profile),
        "configurationKey" to routeConfigurationKey(profile), "conflictKey" to routeConflictKey(profile))

    private fun routeOutcome(block: () -> ConnectionProfile): Any? = try { ok(routeInfo(block())) }
        catch (failure: ConnectionImportFailure) { err(failure.category.name.lowercase(Locale.ROOT)) }
        catch (_: IllegalStateException) { err("format") } // restore(): the stored kind's recognizer refused the text.

    /** `{"error": {"kind": "refused", "category": c, …}}` becomes `{"error": c}`: Android has no detail enum. */
    private fun routeExpected(expected: Any?): Any? {
        val map = expected as Map<*, *>
        val error = map["error"] as Map<*, *>? ?: return expected
        return err(if (error["kind"] == "refused") error["category"] else error)
    }

    private fun admit(input: JSONObject): ConnectionProfile {
        // Android offers every kind; the offered set is the desktop capability flag (UX-016).
        if (input.getJSONArray("offered").length() != 5) throw NotApplicable()
        return parseConnectionProfile(bytes(input.getJSONObject("bytes")))
    }

    private fun playbackKind(intent: CatalogIntent) = when (intent) {
        CatalogIntent.CHANNEL -> PrototypePlaybackKind.LIVE
        CatalogIntent.BROADCAST, CatalogIntent.VIDEO -> PrototypePlaybackKind.REPLAY
        CatalogIntent.COLLECTION -> error("A collection has no playback kind")
    }

    private fun playbackFeed(value: JSONObject): ConfiguredPlaybackFeed {
        val provider = value.string("provider")
        val resource = resource(provider, value.getJSONObject("resource"))
        return ConfiguredPlaybackFeed(ConfiguredFeedChoice(ITEM, value.string("instance")), resource, service(provider),
            playbackKind(resource.intent))
    }

    private fun codec(value: JSONObject): NativeQualityCodec = when (val token = value.getString("kind")) {
        "unsupported" -> NativeQualityCodec.OTHER
        else -> NativeQualityCodec.valueOf(token.uppercase(Locale.ROOT))
    }

    private fun number(value: JSONObject, name: String): Int? = value.optionalLong(name)?.let { Math.toIntExact(it) }

    private fun quality(value: JSONObject): NativeQualityPreferences {
        val video = value.optionalObject("video")?.let {
            NativeQualityRequest(NativeQualityTrack(NativeQualityKind.VIDEO, codec(it.getJSONObject("codec")),
                number(it, "bitrateBps"), number(it, "width"), number(it, "height")))
        } ?: NativeQualityRequest.auto
        val audio = value.optionalObject("audio")?.let {
            NativeQualityRequest(NativeQualityTrack(NativeQualityKind.AUDIO, codec(it.getJSONObject("codec")),
                number(it, "bitrateBps"), channelCount = number(it, "channelCount"), sampleRateHz = number(it, "sampleRateHz")))
        } ?: NativeQualityRequest.auto
        return NativeQualityPreferences(video, audio)
    }

    private fun qualityJson(quality: NativeQualityPreferences) = mapOf(
        "video" to quality.video.track?.let { mapOf("codec" to mapOf("kind" to it.codec.name.lowercase(Locale.ROOT)),
            "bitrateBps" to it.bitrateBps?.toLong(), "width" to it.width?.toLong(), "height" to it.height?.toLong()) },
        "audio" to quality.audio.track?.let { mapOf("codec" to mapOf("kind" to it.codec.name.lowercase(Locale.ROOT)),
            "bitrateBps" to it.bitrateBps?.toLong(), "channelCount" to it.channelCount?.toLong(),
            "sampleRateHz" to it.sampleRateHz?.toLong()) })

    private fun episode(value: JSONObject): ConfiguredEpisodeChoice {
        val provider = value.string("provider")
        return ConfiguredEpisodeChoice(resource(provider, value.getJSONObject("collection")),
            resource(provider, value.getJSONObject("episode")), value.string("title"))
    }

    private fun episodeJson(choice: ConfiguredEpisodeChoice) = mapOf("provider" to choice.collection.providerId.value,
        "collection" to resourceJson(choice.collection), "episode" to resourceJson(choice.episode), "title" to choice.title)

    private fun slotChoice(value: JSONObject?) = value?.let { ConfiguredFeedChoice(it.string("stream"), it.string("instance")) }

    private fun assignments(value: JSONObject): ConfiguredFeedAssignments {
        val a = value.optionalObject("a"); val b = value.optionalObject("b")
        return ConfiguredFeedAssignments(slotChoice(a), slotChoice(b), a?.optionalObject("episode")?.let(::episode),
            b?.optionalObject("episode")?.let(::episode))
    }

    private fun assignmentsJson(value: ConfiguredFeedAssignments): Map<String, Any?> {
        fun slot(choice: ConfiguredFeedChoice?, episode: ConfiguredEpisodeChoice?) = choice?.let {
            mapOf("stream" to it.itemId, "instance" to it.instanceId, "episode" to episode?.let(::episodeJson))
        }
        return mapOf("a" to slot(value.a, value.aEpisode), "b" to slot(value.b, value.bEpisode))
    }

    private fun selectionExpected(expected: Any?): Any? = (expected as Map<*, *>?)?.let { mapOf("a" to it["a"], "b" to it["b"]) }

    private fun slot(value: String) = when (value) { "a" -> PrototypeSlot.A; "b" -> PrototypeSlot.B; else -> error(value) }

    private fun routeChoice(value: JSONObject): SourceRouteChoice = when (value.getString("kind")) {
        "system" -> SourceRouteChoice.system
        else -> SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, value.string("route"), value.optionalString("nameSnapshot"))
    }

    private fun routeChoiceJson(value: SourceRouteChoice): Map<String, Any?> = when (value.mode) {
        SourceRouteMode.SAVED_CONNECTION -> mapOf("kind" to "saved", "route" to value.connectionId, "nameSnapshot" to value.connectionName)
        SourceRouteMode.SYSTEM -> mapOf("kind" to "system")
        SourceRouteMode.SOURCE_DEFAULT -> mapOf("kind" to "sourceDefault")
    }

    /** Unknown fields (`extra`) have no Android form. */
    private fun requireNoExtra(value: JSONObject) { if (value.getJSONArray("extra").length() != 0) throw NotApplicable() }

    /** Encodes a registry document as Android's `provider-instances` version 3 record. */
    private fun encodeRegistry(registry: JSONObject): ByteArray = ByteArrayOutputStream().also { buffer ->
        DataOutputStream(buffer).use { out ->
            requireNoExtra(registry)
            val instances = registry.getJSONArray("instances")
            out.writeInt(3); out.writeInt(instances.length())
            fun route(value: JSONObject) {
                if (value.getString("kind") == "system") out.writeUTF("SYSTEM") else {
                    out.writeUTF("SAVED_CONNECTION"); out.writeUTF(value.string("route"))
                    // Android requires a name snapshot; a reference without one cannot be written.
                    out.writeUTF(value.optionalString("nameSnapshot") ?: throw IllegalArgumentException("no snapshot"))
                }
            }
            for (index in 0 until instances.length()) {
                val instance = instances.getJSONObject(index)
                requireNoExtra(instance)
                out.writeUTF(instance.string("id"))
                val token = tag(instance.getJSONObject("service"))
                out.writeUTF(if (token == "unsupported") throw NotApplicable() else token.uppercase(Locale.ROOT))
                out.writeUTF(instance.string("defaultName"))
                val custom = instance.optionalString("customName")
                out.writeBoolean(custom != null); custom?.let(out::writeUTF)
                val routes = instance.getJSONArray("routes")
                out.writeInt(routes.length()); for (r in 0 until routes.length()) route(routes.getJSONObject(r))
                val previous = instance.getJSONArray("previousRoutes")
                out.writeInt(previous.length()); for (r in 0 until previous.length()) route(previous.getJSONObject(r))
            }
        }
    }.toByteArray()

    private fun registryJson(instances: List<ProviderInstance>) = instances.map {
        mapOf("id" to it.id, "service" to mapOf("kind" to it.service.name.lowercase(Locale.ROOT)), "defaultName" to it.defaultName,
            "customName" to it.customName, "routes" to it.setup.routes.map(::routeChoiceJson),
            "previousRoutes" to it.setup.previousRoutes.map(::routeChoiceJson))
    }

    private fun registryExpected(value: Any?): Any? = ((value as Map<*, *>)["instances"] as List<*>).map { instance ->
        (instance as Map<*, *>).filterKeys { it != "extra" }.mapValues { (key, item) ->
            if (key == "routes" || key == "previousRoutes") (item as List<*>).map { route ->
                (route as Map<*, *>).let { if (it["kind"] == "saved" && "nameSnapshot" !in it) it + ("nameSnapshot" to null) else it }
            } else item
        }
    }

    /** Encodes a stream list document as Android's `configured-provider-instance-<id>` version 2 record. */
    private fun encodeStreamList(list: JSONObject): ByteArray = ByteArrayOutputStream().also { buffer ->
        DataOutputStream(buffer).use { out ->
            requireNoExtra(list)
            val streams = list.getJSONArray("streams")
            out.writeInt(2); out.writeUTF(list.string("instance"))
            val provider = tag(list.getJSONObject("provider")).also { if (it == "unsupported") throw NotApplicable() }
            out.writeUTF(provider); out.writeInt(streams.length())
            fun marker(present: Boolean) = out.writeByte(if (present) 1 else 0)
            fun track(value: JSONObject?, first: String, second: String) {
                marker(value != null); if (value == null) return
                val codec = tag(value.getJSONObject("codec"))
                out.writeUTF(if (codec == "unsupported") "OTHER" else codec.uppercase(Locale.ROOT))
                listOf("bitrateBps", first, second).forEach { out.writeInt(number(value, it) ?: -1) }
            }
            for (index in 0 until streams.length()) {
                val stream = streams.getJSONObject(index)
                requireNoExtra(stream)
                out.writeUTF(stream.string("id"))
                val resource = stream.getJSONObject("resource")
                out.writeUTF(resource.string("kind")); out.writeUTF(resource.string("identity"))
                out.writeUTF(intent(resource.getJSONObject("intent")).name)
                out.writeUTF(stream.string("title")); out.writeUTF(stream.string("availability").uppercase(Locale.ROOT))
                stream.optionalLong("scheduledStartMs").let { marker(it != null); it?.let(out::writeLong) }
                listOf("durationSeconds", "replayLengthSeconds").forEach { name ->
                    stream.optionalLong(name).let { marker(it != null); it?.let { length -> out.writeInt(Math.toIntExact(length)) } }
                }
                val quality = stream.getJSONObject("quality")
                track(quality.optionalObject("video"), "width", "height")
                track(quality.optionalObject("audio"), "channelCount", "sampleRateHz")
            }
        }
    }.toByteArray()

    private fun streamsJson(sources: List<ConfiguredSource>) = sources.map {
        mapOf("id" to it.id, "resource" to resourceJson(it.entry.resource), "title" to it.entry.title,
            "availability" to it.entry.availability.name.lowercase(Locale.ROOT), "scheduledStartMs" to it.entry.scheduledStartEpochMs,
            "durationSeconds" to it.entry.durationSeconds, "replayLengthSeconds" to it.replayLengthSeconds,
            "quality" to qualityJson(it.quality))
    }

    private fun streamsExpected(value: Any?): Any? =
        ((value as Map<*, *>)["streams"] as List<*>).map { (it as Map<*, *>).filterKeys { key -> key != "extra" } }

    private fun readStreams(bytes: ByteArray, instance: String, provider: String) =
        ConfiguredSourceStore(Memory(bytes), instance, ProviderId(provider)).read { error("absent") }

    // TwitchCatalogAuthTransport's response handling: a status other than 200
    // or 400 carries no fields, a body above DEVICE_RESPONSE_LIMIT is refused,
    // and the private catalogResponseFields is copied here (org.json keeps the
    // last duplicate key and allowed keys only; JSON null becomes null).
    private fun twitchResponse(status: Long, body: ByteArray): DeviceAuthResponse {
        if (status != 200L && status != 400L) return DeviceAuthResponse(Math.toIntExact(status), emptyMap())
        if (body.size > DEVICE_RESPONSE_LIMIT) throw TwitchCatalogAuthException(net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogAuthFailure.INVALID_RESPONSE)
        val json = try { JSONObject(String(body, Charsets.UTF_8)) }
        catch (_: JSONException) { throw TwitchCatalogAuthException(net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogAuthFailure.INVALID_RESPONSE) }
        val allowed = setOf("device_code", "user_code", "verification_uri", "interval", "expires_in", "access_token",
            "refresh_token", "token_type", "scope", "scopes", "client_id", "user_id", "login", "error", "message")
        return DeviceAuthResponse(Math.toIntExact(status), allowed.filter(json::has).associateWith { key ->
            when (val value = json.opt(key)) {
                null, JSONObject.NULL -> null
                is JSONArray -> (0 until value.length()).map(value::opt)
                else -> value
            }
        })
    }

    private fun twitchFailure(error: TwitchCatalogAuthException) = when (error.failure.name) {
        "INVALID_RESPONSE" -> "invalid"
        "REJECTED" -> "http"
        "SCOPE_MISMATCH" -> "scopeMismatch"
        "CLIENT_MISMATCH" -> "clientMismatch"
        "USER_MISMATCH" -> "userMismatch"
        else -> error.failure.name
    }

    private fun kindError(expected: Any?): Any? {
        val map = expected as Map<*, *>
        val error = map["error"] as Map<*, *>? ?: return expected
        return err(error["kind"])
    }

    val all: Map<String, (JSONObject, Any?) -> Compared> = mapOf(
        // Public links: exact result shape (resource, title) or invalidInput.
        "links-abema/parse-abema-link.json" to { input, expected ->
            val entry = parseAbemaPublicResource(input.string("input"))
            Compared(entry?.let { ok(mapOf("resource" to resourceJson(it.resource), "title" to it.title)) }
                ?: err(mapOf("kind" to "invalidInput")), expected)
        },
        "links-abema/abema-link-title.json" to { input, expected ->
            val resource = runCatching { resource("abema", input.getJSONObject("resource")) }
                .getOrElse { if (it is NotApplicable) throw it else null }
            Compared(resource?.let(::abemaPublicResourceTitle), expected)
        },
        "links-twitch/parse-twitch-input.json" to { input, expected ->
            val actual = try {
                ok(when (val parsed = parseTwitchCatalogPublicInput(input.string("input"))) {
                    is TwitchCatalogPublicInput.BroadcasterId -> mapOf("kind" to "broadcasterId", "id" to parsed.id)
                    is TwitchCatalogPublicInput.Login -> mapOf("kind" to "login", "login" to parsed.login)
                    is TwitchCatalogPublicInput.VideoId -> mapOf("kind" to "videoId", "id" to parsed.id)
                })
            } catch (_: TwitchHelixException) { err(mapOf("kind" to "invalidInput")) }
            Compared(actual, expected)
        },
        // Text: valid/invalid under the Android rule for that limit.
        "text/text-problem.json" to { input, expected ->
            Compared(textValid(input.string("value"), input.getLong("max")), expected == null)
        },
        "text/utf16-length.json" to { input, expected -> Compared(input.string("value").length.toLong(), expected) },
        "ids/is-canonical-uuid.json" to { input, expected -> Compared(validProviderInstanceId(input.string("value")), expected) },
        // Resource identity: valid/invalid through CatalogResource's checks.
        "resource/resource-problem.json" to { input, expected ->
            Compared(runCatching { resource("abema", input.getJSONObject("resource")) }
                .onFailure { if (it is NotApplicable) throw it }.isSuccess, expected == null)
        },
        // Limits: each limit Android names, against its Kotlin constant.
        "limits/model-limits.json" to { _, expected ->
            val android = mapOf("maxProviderInstances" to MAX_PROVIDER_INSTANCES.toLong(),
                "maxProviderRoutes" to MAX_PROVIDER_ROUTES.toLong(), "maxStreamsPerProvider" to MAX_CONFIGURED_SOURCES.toLong(),
                "maxTextSettingsEntries" to MAX_TRANSLATION_SETTINGS_ENTRIES.toLong(),
                "maxPairOffsetRecords" to MAX_PAIR_OFFSET_RECORDS.toLong(), "maxPairOffsetMs" to MAX_PAIR_OFFSET_MS,
                "maxReplayPositions" to MAX_REPLAY_POSITION_RECORDS.toLong(), "maxReplayPositionMs" to MAX_REPLAY_POSITION_MS,
                "routeImportLimit" to CONNECTION_IMPORT_LIMIT.toLong(), "maxScheduledStartMs" to MAX_SCHEDULED_START_EPOCH_MS,
                "maxCatalogDurationSeconds" to MAX_CATALOG_DURATION_SECONDS)
            Compared(android, (expected as Map<*, *>).filterKeys { it in android })
        },
        // Route import: the full public info, or the error category (Android has no detail enum).
        "route-wireguard/admit-route-import.json" to { input, expected -> Compared(routeOutcome { admit(input) }, routeExpected(expected)) },
        "route-http-connect/admit-route-import.json" to { input, expected -> Compared(routeOutcome { admit(input) }, routeExpected(expected)) },
        "route-socks5/admit-route-import.json" to { input, expected -> Compared(routeOutcome { admit(input) }, routeExpected(expected)) },
        "route-openvpn/admit-route-import.json" to { input, expected -> Compared(routeOutcome { admit(input) }, routeExpected(expected)) },
        "route-openconnect/admit-route-import.json" to { input, expected -> Compared(routeOutcome { admit(input) }, routeExpected(expected)) },
        "route-wireguard/restore-route.json" to { input, expected ->
            Compared(routeOutcome { routeProtocols.restore(kindId(tag(input.getJSONObject("kind"))), bytes(input.getJSONObject("configuration"))) },
                routeExpected(expected))
        },
        "route-openconnect/restore-route.json" to { input, expected ->
            Compared(routeOutcome { routeProtocols.restore(kindId(tag(input.getJSONObject("kind"))), bytes(input.getJSONObject("configuration"))) },
                routeExpected(expected))
        },
        // Canonical configuration text: ConnectionProfile.configuration of the admitted import.
        "route-wireguard/reveal-route-configuration.json" to { input, expected -> Compared(admit(input.getJSONObject("route").getJSONObject("input")).configuration, expected) },
        "route-http-connect/reveal-route-configuration.json" to { input, expected -> Compared(admit(input.getJSONObject("route").getJSONObject("input")).configuration, expected) },
        "route-socks5/reveal-route-configuration.json" to { input, expected -> Compared(admit(input.getJSONObject("route").getJSONObject("input")).configuration, expected) },
        "route-openvpn/reveal-route-configuration.json" to { input, expected -> Compared(admit(input.getJSONObject("route").getJSONObject("input")).configuration, expected) },
        "route-openconnect/reveal-route-configuration.json" to { input, expected -> Compared(admit(input.getJSONObject("route").getJSONObject("input")).configuration, expected) },
        // Pair-offset key: Android's PairOffsetIdentity.forSelection over configured playback feeds
        // (playback kind by Android's rule); `reversed` observed through toCanonical. Errors collapse to refused.
        "pair-offset-key/pair-offset-feeds-identity.json" to { input, expected ->
            val actual = outcome {
                val identity = PairOffsetIdentity.forSelection(ConfiguredPlaybackSelection(playbackFeed(input.getJSONObject("a")),
                    playbackFeed(input.getJSONObject("b"))))
                mapOf("digest" to identity.key, "reversed" to (identity.toCanonical(1L) == -1L))
            }
            Compared(actual, refusedOrOk(expected))
        },
        "replay-position-key/replay-position-resource-key.json" to { input, expected ->
            Compared(outcome { replayPositionKey(resource(input.string("provider"), input.getJSONObject("resource"))) }, refusedOrOk(expected))
        },
        // Quality: valid/invalid through NativeQualityRequest's checks (an unsupported codec is OTHER).
        "quality/quality-preference-problem.json" to { input, expected ->
            Compared(runCatching { quality(input.getJSONObject("quality")) }.isSuccess, expected == null)
        },
        // Source languages: known (offered), unsupported (well formed, kept) or invalid.
        "text-settings/source-language-from-tag.json" to { input, expected ->
            val kind = (expected as Map<*, *>?)?.get("kind")
            Compared(if (ProviderSourceLanguage.valid(input.string("tag"))) "known" else "invalid",
                when (kind) { null -> "invalid"; "unsupported" -> "unsupported"; else -> "known" })
        },
        // Text settings: valid/invalid through ProviderTextTranslationSettings (duplicates cannot be expressed).
        "text-settings/text-settings-problem.json" to { input, expected ->
            val settings = input.getJSONObject("settings")
            val actual = runCatching {
                val languages = settings.getJSONArray("languages").let { array ->
                    (0 until array.length()).map { array.getJSONObject(it) }.map { entry ->
                        val language = entry.getJSONObject("language")
                        // An "unsupported" value spelling a known tag is a binding-form error with no Android form.
                        if (language.getString("kind") == "unsupported" && ProviderSourceLanguage.valid(language.getString("tag")))
                            throw NotApplicable()
                        entry.string("instance") to ProviderSourceLanguage(
                            if (language.getString("kind") == "unsupported") language.getString("tag") else language.getString("kind"))
                    }
                }
                fun set(name: String) = settings.getJSONArray(name).let { array -> (0 until array.length()).map(array::getString) }
                if (languages.map { it.first }.toSet().size != languages.size || set("frameText").toSet().size != set("frameText").size ||
                    set("providerText").toSet().size != set("providerText").size) throw NotApplicable()
                ProviderTextTranslationSettings(languages.toMap(), set("frameText").toSet(), set("providerText").toSet())
            }.onFailure { if (it is NotApplicable) throw it }.isSuccess
            Compared(actual, expected == null)
        },
        // ABEMA bearer: expiry, or Android's REFUSED (model malformed and subjectMismatch) and EXPIRED.
        "grant-abema/decode-abema-bearer.json" to { input, expected ->
            val actual = try { ok(decodedAbemaGrant(input.string("bearer"), input.string("userId"), input.getLong("nowMs")).expiresAtMs) }
            catch (error: AbemaAccountException) { err(if (error.category == AbemaAccountFailure.EXPIRED) "expired" else REFUSED) }
            val map = expected as Map<*, *>
            Compared(actual, if ("ok" in map) map else err(((map["error"] as Map<*, *>)["kind"]).let { if (it == "expired") it else REFUSED }))
        },
        // Twitch responses: through Android's transport field projection and parser; failures by category.
        "twitch-token-response/parse-twitch-token-response.json" to { input, expected ->
            val actual = try { ok(mapOf("expiresInMs" to parseTwitchCatalogToken(twitchResponse(input.getLong("status"),
                bytes(input.getJSONObject("body")))).expiresInMs)) }
            catch (error: TwitchCatalogAuthException) { err(twitchFailure(error)) }
            Compared(actual, kindError(expected))
        },
        "twitch-validate-response/parse-twitch-validate-response.json" to { input, expected ->
            val actual = try {
                val validation = parseTwitchCatalogValidation(twitchResponse(input.getLong("status"), bytes(input.getJSONObject("body"))),
                    input.optionalString("expectedUser"))
                ok(mapOf("userId" to validation.userId, "login" to validation.login, "expiresInMs" to validation.expiresInMs))
            } catch (error: TwitchCatalogAuthException) { err(twitchFailure(error)) }
            Compared(actual, kindError(expected))
        },
        // Viewer selection: Android's episode-string decoder and assignment transitions, slots only.
        "viewer-selection/decode-android-episode-choice.json" to { input, expected ->
            Compared(ConfiguredEpisodeChoice.decode(input.string("encoded"))?.let(::episodeJson), expected)
        },
        "viewer-selection/viewer-selection-assign.json" to { input, expected ->
            val result = assignments(input.getJSONObject("selection")).assign(slot(input.string("slot")),
                ConfiguredFeedChoice(input.string("stream"), input.string("instance")), input.getBoolean("checked"))
            Compared(assignmentsJson(result), selectionExpected(expected))
        },
        "viewer-selection/viewer-selection-assign-episode.json" to { input, expected ->
            val result = assignments(input.getJSONObject("selection")).assignEpisode(slot(input.string("slot")),
                ConfiguredFeedChoice(input.string("stream"), input.string("instance")), episode(input.getJSONObject("episode")),
                input.getBoolean("checked"))
            Compared(assignmentsJson(result), selectionExpected(expected))
        },
        // resolvedIn over the lists' streams; Android consults no registry here.
        "viewer-selection/viewer-selection-resolved-in.json" to { input, expected ->
            val lists = input.getJSONArray("lists")
            val sources = (0 until lists.length()).flatMap { index ->
                val list = lists.getJSONObject(index)
                val provider = tag(list.getJSONObject("provider"))
                val streams = list.getJSONArray("streams")
                (0 until streams.length()).map { streams.getJSONObject(it) }.map { stream ->
                    ConfiguredSource(stream.string("id"), list.string("instance"),
                        CatalogEntry(resource(provider, stream.getJSONObject("resource")), stream.string("title")))
                }
            }
            Compared(assignmentsJson(assignments(input.getJSONObject("selection")).resolvedIn(sources)), selectionExpected(expected))
        },
        // Registry and stream-list rules: the document encoded as Android's record and read by its store.
        "provider-registry/provider-registry-problem.json" to { input, expected ->
            val actual = runCatching { ProviderInstanceStore(Memory(encodeRegistry(input.getJSONObject("registry")))).read { error("absent") } }
                .onFailure { if (it is NotApplicable) throw it }.isSuccess
            Compared(actual, expected == null)
        },
        // The next default name: Android's ProviderInstanceStore.create on the encoded registry.
        "provider-registry/provider-registry-next-default-name.json" to { input, expected ->
            val token = tag(input.getJSONObject("service"))
            val store = ProviderInstanceStore(Memory(encodeRegistry(input.getJSONObject("registry"))))
            Compared(if (token == "unsupported") throw NotApplicable() else store.create(service(token)) { error("absent") }.last().defaultName,
                expected)
        },
        // Route pools: valid/invalid through ProviderSetup. Android requires a name snapshot on every saved
        // reference (the shared shape makes it optional, drift 6), so an absent snapshot is filled with a
        // valid placeholder to test the pool rules themselves.
        "provider-registry/route-pool-problem.json" to { input, expected ->
            val routes = input.getJSONArray("routes").let { array -> (0 until array.length()).map { array.getJSONObject(it) } }
            val actual = runCatching {
                val choices = routes.map { route ->
                    if (route.getString("kind") == "saved" && route.isNull("nameSnapshot")) routeChoice(JSONObject(route.toString()).put("nameSnapshot", "Route"))
                    else routeChoice(route)
                }
                net.fstab.tachiai.presentation.ProviderSetup(choices.firstOrNull(), emptyList(), choices.drop(1))
            }.isSuccess
            Compared(actual, expected == null)
        },
        "stream-list/stream-list-problem.json" to { input, expected ->
            val list = input.getJSONObject("list")
            val actual = runCatching { readStreams(encodeStreamList(list), list.string("instance"), tag(list.getJSONObject("provider"))) }
                .onFailure { if (it is NotApplicable) throw it }.isSuccess
            Compared(actual, expected == null)
        },
        "migrate-android-setup/android-configured-legacy-id.json" to { input, expected ->
            Compared(configuredLegacyId(input.string("instance"), PrototypeSource.valueOf(input.string("source"))), expected)
        },
        // Legacy binary records read by Android's own stores: refused, or the fields both sides hold.
        "migrate-android-setup/migrate-from-android-provider-instances.json" to { input, expected ->
            Compared(outcome { registryJson(ProviderInstanceStore(Memory(bytes(input.getJSONObject("plain")))).read { error("absent") }) },
                refusedOrOk(expected, ::registryExpected))
        },
        "migrate-android-setup/migrate-from-android-stream-list.json" to { input, expected ->
            Compared(outcome { streamsJson(readStreams(bytes(input.getJSONObject("plain")), input.string("instance"),
                tag(input.getJSONObject("provider")))) }, refusedOrOk(expected, ::streamsExpected))
        },
        "migrate-android-setup/migrate-from-android-viewer-selection.json" to { input, expected ->
            Compared(outcome { assignmentsJson(checkNotNull(ViewerSelectionStore(Memory(bytes(input.getJSONObject("plain")))).read())) },
                refusedOrOk(expected, ::selectionExpected))
        },
        "migrate-android-setup/migrate-from-android-text-settings.json" to { input, expected ->
            Compared(outcome {
                val settings = ProviderTextTranslationStore(Memory(bytes(input.getJSONObject("plain")))).read()
                mapOf("languages" to settings.sourceLanguages.entries.sortedBy { it.key }.map {
                    mapOf("instance" to it.key, "language" to mapOf("kind" to it.value.tag)) },
                    "frameText" to settings.frameTextInstances.sorted(), "providerText" to settings.providerTextInstances.sorted())
            }, refusedOrOk(expected) { (it as Map<*, *>).filterKeys { key -> key in setOf("languages", "frameText", "providerText") } })
        },
        "migrate-android-keys/migrate-from-android-pair-offsets.json" to { input, expected ->
            Compared(outcome {
                PairOffsetStore(Memory(bytes(input.getJSONObject("plain")))).read().entries.sortedBy { it.key }.map {
                    mapOf("key" to it.key, "offsetMs" to it.value.offsetMs, "enabled" to it.value.enabled,
                        "correspondence" to (it.value.correspondence != null))
                }
            }, refusedOrOk(expected) { value ->
                ((value as Map<*, *>)["records"] as List<*>).map { record ->
                    (record as Map<*, *>).let { mapOf("key" to it["key"], "offsetMs" to it["offsetMs"], "enabled" to it["enabled"],
                        "correspondence" to (it["correspondence"] != null)) }
                }
            })
        },
        // Android reads an unreadable replay record as empty rather than failing.
        "migrate-android-keys/migrate-from-android-replay-positions.json" to { input, expected ->
            Compared(ok(ReplayPositionStore(Memory(bytes(input.getJSONObject("plain")))).read().map { listOf(it.key, it.value) }),
                refusedOrOk(expected) { value ->
                    ((value as Map<*, *>)["entries"] as List<*>).map { (it as Map<*, *>).let { entry -> listOf(entry["key"], entry["positionMs"]) } }
                })
        },
        "migrate-android-routes/migrate-from-android-route-inventory.json" to { input, expected ->
            Compared(outcome {
                ConnectionProfileStore(Memory(bytes(input.getJSONObject("plain")))).summaries().map {
                    mapOf("id" to it.id, "name" to it.name, "kind" to mapOf("kind" to kindTag(it.kind.id)), "endpoint" to it.endpoint,
                        "publicKey" to it.publicKey)
                }
            }, refusedOrOk(expected))
        },
        "migrate-android-grants/migrate-from-android-twitch-grant.json" to { input, expected ->
            val instance = input.string("instance")
            val actual = try {
                val grant = TwitchCatalogGrantStore(Memory(bytes(input.getJSONObject("plain"))), instance).read()
                ok(grant?.let { mapOf("clientMismatch" to false, "generation" to it.generation,
                    "state" to it.state.name.lowercase(Locale.ROOT), "userId" to it.userId, "savedAtMs" to it.savedAtMs,
                    "providerExpiresAtMs" to it.providerExpiresAtMs) })
            } catch (error: TwitchCatalogStoreException) {
                if (error.failure == TwitchCatalogStoreFailure.CLIENT_MISMATCH) ok(mapOf("clientMismatch" to true)) else err(REFUSED)
            } catch (_: Exception) { err(REFUSED) }
            Compared(actual, refusedOrOk(expected) { value ->
                val info = value as Map<*, *>
                if (info["clientMismatch"] == true) mapOf("clientMismatch" to true)
                else mapOf("clientMismatch" to false, "generation" to info["generation"],
                    "state" to (info["state"] as Map<*, *>)["kind"], "userId" to info["userId"], "savedAtMs" to info["savedAtMs"],
                    "providerExpiresAtMs" to info["providerExpiresAtMs"])
            })
        },
        "migrate-android-grants/migrate-from-android-abema-grant.json" to { input, expected ->
            val actual = try {
                val account = AbemaAccountGrantStore(input.string("instance"), AbemaMemory(bytes(input.getJSONObject("plain")))).read()
                ok(mapOf("connected" to (account != null), "expiresAtMs" to account?.grant?.expiresAtMs,
                    "acceptedAtMs" to account?.acceptedWallMs, "generation" to account?.generation))
            } catch (_: Exception) { err(REFUSED) }
            Compared(actual, refusedOrOk(expected) { (it as Map<*, *>).filterKeys { key -> key != "instance" } })
        },
    )
}
