package net.fstab.tachiai.provider.abema

import java.net.URI
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.AbemaMetadataAdmissionState
import net.fstab.tachiai.core.AbemaMetadataOperation
import net.fstab.tachiai.core.AbemaMetadataPreflight
import net.fstab.tachiai.core.AbemaMetadataRequestKind
import net.fstab.tachiai.core.AbemaMetadataScope
import net.fstab.tachiai.core.AbemaMetadataSearch
import net.fstab.tachiai.core.AbemaMetadataSeries
import net.fstab.tachiai.core.AbemaMetadataSlot
import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.AbemaRequestOperation
import net.fstab.tachiai.core.abemaMetadataAdmissionStart
import net.fstab.tachiai.core.abemaMetadataAdmit
import net.fstab.tachiai.core.abemaMetadataCsp
import net.fstab.tachiai.core.abemaMetadataOperationRules
import net.fstab.tachiai.core.abemaMetadataRequest
import net.fstab.tachiai.core.abemaMetadataRuntime
import net.fstab.tachiai.core.abemaRequestOperation
import net.fstab.tachiai.core.abemaRequestUrl

internal enum class AbemaMetadataRuntimeOperation { GUEST_ONLY, VERIFY_PROFILE, VERIFY_EPISODE, FETCH_EPISODE, VERIFY_DEVICE_AUTHORIZATION, OBSERVE_DEVICE_TOKEN, PREPARE_ACCOUNT_LINK, PREPARE_ACCOUNT_VALIDATION, FETCH_SERIES, FETCH_SLOT, FETCH_SCHEDULE, FETCH_SEARCH, FETCH_REPLAY_LENGTHS }

// The shared core's name for an operation (#1374).
internal val AbemaMetadataRuntimeOperation.core: AbemaMetadataOperation get() = AbemaMetadataOperation.valueOf(name)

// PREPARE_ACCOUNT_LINK is the developer trial of ABEMA's device sign-in
// (#196): a build that is not debuggable never starts it.
internal fun abemaOperationInBuild(operation: AbemaMetadataRuntimeOperation, debug: Boolean = BuildConfig.DEBUG) =
    debug || operation != AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK

// One admitted request of the series contentlist chain.
internal enum class AbemaSeriesStep { SERIES, SECTIONS, CONTENTS }

// What the metadata page may request and its Content Security Policy are the
// shared core's (#1374): this builds the core's scope from Android's requests
// and keeps only WebView mechanics.
internal object AbemaMetadataRuntimePolicy {
    const val PROFILE_SUFFIX = "abema-guest-bootstrap"
    private val runtime = abemaMetadataRuntime()
    // Configured discovery operations, which run account-bound when an account is saved.
    val DISCOVERY = AbemaMetadataRuntimeOperation.entries.filter { abemaMetadataOperationRules(it.core).accountBound }.toSet()
    // Operations Kotlin drives through the page's fetch wrapper (#1300), with
    // the closed failure prefix the page gives their refusals.
    val FETCHING = AbemaMetadataRuntimeOperation.entries.mapNotNull { operation ->
        abemaMetadataOperationRules(operation.core).fetchPrefix?.let { operation to it }
    }.toMap()
    fun fetchPrefix(operation: AbemaMetadataRuntimeOperation): String? = FETCHING[operation]
    val PAGE = runtime.pageUrl
    // The guest login, timetable and program URLs are the shared core's (#1300),
    // as are the device authorization and token (#1374).
    val GUEST = abemaUrl(AbemaRequest.Guest)
    val CHALLENGE = abemaUrl(AbemaRequest.DeviceAuthorization)
    val DEVICE_TOKEN = abemaUrl(AbemaRequest.DeviceToken)
    // The API origin, which tests name for fixture profile URIs.
    const val PROFILE_ORIGIN = "https://api.p-c3-e.abema-tv.com"
    val SCHEDULE = abemaUrl(AbemaRequest.Timetable)
    val EPISODE_ID = runtime.verifyEpisodeId
    val EPISODE = abemaUrl(AbemaRequest.Program(EPISODE_ID))
    val CONTENT_SECURITY_POLICY = contentSecurityPolicy(AbemaMetadataRuntimeOperation.GUEST_ONLY)

    fun validEpisodeId(id: String) = abemaRequestUrl(AbemaRequest.Program(id)) != null

    // The core's scope for one run. Private IDs and the search query pass
    // through; the scope is never logged or stored.
    fun scope(operation: AbemaMetadataRuntimeOperation, episodeId: String? = null, series: AbemaSeriesPageRequest? = null,
        slot: AbemaSlotRequest? = null, search: AbemaSearchRequest? = null, replay: AbemaReplayLengthRequest? = null,
        accountBound: Boolean = false) = AbemaMetadataScope(operation.core, episodeId,
        series?.let { AbemaMetadataSeries(it.seriesId, it.offset, it.seasonId, it.groupId, it.viewingTypes, it.newest) },
        slot?.let { AbemaMetadataSlot(it.channelId, it.slotId) },
        search?.let { AbemaMetadataSearch(it.query, it.moduleId, it.offset) },
        replay?.slots?.map { AbemaMetadataSlot(it.channelId, it.slotId) }, accountBound)

    // Kotlin cannot know a group or its viewing types before the series and
    // sections replies, so the core admits those URIs bound to the requested
    // series (ID prefix), to any requested season/group/types, and exactly as
    // the request's own builders write them.
    fun seriesStep(uri: URI, request: AbemaSeriesPageRequest): AbemaSeriesStep? =
        when (abemaMetadataRequest(scope(AbemaMetadataRuntimeOperation.FETCH_SERIES, series = request), uri.toString(), false, "GET")?.kind) {
            AbemaMetadataRequestKind.SERIES_STRUCTURE -> AbemaSeriesStep.SERIES
            AbemaMetadataRequestKind.SERIES_SECTIONS -> AbemaSeriesStep.SECTIONS
            AbemaMetadataRequestKind.SERIES_CONTENTS -> AbemaSeriesStep.CONTENTS
            else -> null
        }

    fun episodeUrl(id: String): String {
        require(validEpisodeId(id))
        return abemaUrl(AbemaRequest.Program(id))
    }

    // CSP ignores queries and cannot express the CDN family; the core's
    // request admission below remains the exact gate.
    fun contentSecurityPolicy(operation: AbemaMetadataRuntimeOperation, episodeId: String? = null, series: AbemaSeriesPageRequest? = null,
        slot: AbemaSlotRequest? = null, search: AbemaSearchRequest? = null, accountBound: Boolean = false,
        replay: AbemaReplayLengthRequest? = null): String =
        requireNotNull(abemaMetadataCsp(scope(operation, episodeId, series, slot, search, replay, accountBound)))

    // The guest's own profile (#1300), which only an account ID names.
    fun profileUrl(userId: String): String = abemaUrl(AbemaRequest.Profile(userId))

    fun isEpisode(uri: URI, episodeId: String = EPISODE_ID) = validEpisodeId(episodeId) && uri.toString() == episodeUrl(episodeId)

    fun isProfile(uri: URI): Boolean = abemaRequestOperation(uri.toString()) == AbemaRequestOperation.PROFILE

    // GET headers can contain the bearer in Android's request object. Never
    // inspect/copy them; admission needs only these fixed preflight fields.
    fun corsHeaders(method: String, read: () -> Map<String, String>): Map<String, String> =
        if (method != "OPTIONS") emptyMap() else read().filterKeys { key ->
            listOf("Origin", "Access-Control-Request-Method", "Access-Control-Request-Headers").any { it.equals(key, true) }
        }

    // One request alone, by the core's request admission.
    fun allows(uri: URI, mainFrame: Boolean, method: String,
        operation: AbemaMetadataRuntimeOperation = AbemaMetadataRuntimeOperation.GUEST_ONLY,
        episodeId: String? = null, series: AbemaSeriesPageRequest? = null, slot: AbemaSlotRequest? = null, search: AbemaSearchRequest? = null,
        replay: AbemaReplayLengthRequest? = null): Boolean =
        abemaMetadataRequest(scope(operation, episodeId, series, slot, search, replay), uri.toString(), mainFrame, method) != null
}

// Attempt-owned policy. The core's admission state carries a private guest
// ID's profile URI transiently; never expose this object, its state or a URI
// through diagnostics, state, Intents or storage.
internal class AbemaMetadataRequestAdmission(operation: AbemaMetadataRuntimeOperation,
    requestedEpisodeId: String? = null, series: AbemaSeriesPageRequest? = null, slot: AbemaSlotRequest? = null,
    search: AbemaSearchRequest? = null, accountBound: Boolean = false, replay: AbemaReplayLengthRequest? = null) {
    private val scope = AbemaMetadataRuntimePolicy.scope(operation, requestedEpisodeId, series, slot, search, replay, accountBound)
    private var state: AbemaMetadataAdmissionState = requireNotNull(abemaMetadataAdmissionStart(scope))

    @Synchronized fun admit(uri: URI, mainFrame: Boolean, method: String, headers: Map<String, String> = emptyMap()): Boolean {
        fun header(name: String) = headers.entries.singleOrNull { it.key.equals(name, true) }?.value
        val admission = abemaMetadataAdmit(scope, state, uri.toString(), mainFrame, method,
            AbemaMetadataPreflight(header("Origin"), header("Access-Control-Request-Method"), header("Access-Control-Request-Headers")))
        state = admission.state
        return admission.admitted
    }

    // Whether an admitted request goes to the provider; the page and its
    // scripts are served locally.
    fun provider(uri: URI, mainFrame: Boolean, method: String): Boolean =
        abemaMetadataRequest(scope, uri.toString(), mainFrame, method)?.provider == true

    override fun toString() = "AbemaMetadataRequestAdmission(redacted)"
}
