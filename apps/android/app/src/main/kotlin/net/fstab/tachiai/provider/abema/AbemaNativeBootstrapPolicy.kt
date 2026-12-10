package net.fstab.tachiai.provider.abema

import java.net.URI
import net.fstab.tachiai.core.AbemaBootstrapRun
import net.fstab.tachiai.core.AbemaMediaSource
import net.fstab.tachiai.core.AbemaMediaUrlVerdict
import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.abemaBootstrapCsp
import net.fstab.tachiai.core.abemaBootstrapRefusalCategory
import net.fstab.tachiai.core.abemaBootstrapRequestAllowed
import net.fstab.tachiai.core.abemaMediaSourceVerdict

// Only reviewed anonymous bootstrap APIs and the one initial license endpoint.
// Account/password routes and provider navigation remain refused. Exact-slot
// preparation may read one fixed public page as data without loading its code.
internal object AbemaNativeBootstrapPolicy {
    const val ORIGIN = "https://abema.tv"
    const val PAGE = "$ORIGIN/_tachiai/native/index.html"
    // The guest login, channel list, region page and region checks, a
    // program, a slot and playback resources are the shared core's request
    // URLs (#1300); what the page may request, its content security policy
    // and the refusal categories are the core's too (#1374).
    val SLOT_REGION_PAGE = abemaUrl(AbemaRequest.RegionPage)
    val SLOT_REGION_URI = abemaUrl(AbemaRequest.RegionCheck(true))
    val SLOT_REGION_URIS = setOf(SLOT_REGION_URI, abemaUrl(AbemaRequest.RegionCheck(false)))
    val CONTENT_SECURITY_POLICY: String = contentSecurityPolicy()

    private fun run(episodeId: String?, channelId: String?, slotIdentity: String?, modernChannelContext: Boolean,
        continuousSlotPlayback: Boolean) =
        AbemaBootstrapRun(episodeId, channelId, slotIdentity, modernChannelContext, continuousSlotPlayback)

    fun contentSecurityPolicy(episodeId: String? = null, channelId: String? = null, slotIdentity: String? = null,
        modernChannelContext: Boolean = false, continuousSlotPlayback: Boolean = false): String =
        requireNotNull(abemaBootstrapCsp(run(episodeId, channelId, slotIdentity, modernChannelContext, continuousSlotPlayback)))

    // Closed shape categories only: never return a host, path, query or ARIN.
    fun refusalCategory(uri: URI?, mainFrame: Boolean, method: String): String =
        abemaBootstrapRefusalCategory(uri?.toString(), mainFrame, method).name

    // The unchanged legacy source selector's channel manifest. The shared core
    // holds the rule (#991); the historical default stays on the exact News CDN.
    fun allowsNewsSource(uri: URI, approvedPrototype: Boolean = false, channelId: String = "abema-news",
        modernChannelContext: Boolean = false): Boolean =
        (approvedPrototype || uri.host == "linear-abematv.akamaized.net") &&
            abemaMediaSourceVerdict(uri.toString(), AbemaMediaSource.Channel(channelId, modernChannelContext), null) ==
            AbemaMediaUrlVerdict.ALLOWED

    fun allows(uri: URI, mainFrame: Boolean, method: String, episodeId: String? = null, channelId: String? = null,
        slotIdentity: String? = null, modernChannelContext: Boolean = false,
        continuousSlotPlayback: Boolean = false): Boolean = abemaBootstrapRequestAllowed(uri.toString(), mainFrame, method,
            run(episodeId, channelId, slotIdentity, modernChannelContext, continuousSlotPlayback))
}
