package net.fstab.tachiai.provider.abema

import java.net.URI
import net.fstab.tachiai.core.AbemaPlaybackFormat
import net.fstab.tachiai.core.abemaDashFormatClassification as coreDashFormatClassification
import net.fstab.tachiai.core.abemaFirstHlsVariant as coreFirstHlsVariant
import net.fstab.tachiai.core.abemaHlsClassification as coreHlsClassification
import net.fstab.tachiai.core.abemaNewsPlaybackUrls
import net.fstab.tachiai.platform.net.AccessProbeEndpoint
import net.fstab.tachiai.platform.net.AccessProbeHttp
import net.fstab.tachiai.platform.net.AccessProbeOutcome
import net.fstab.tachiai.platform.net.AccessProbeResult
import net.fstab.tachiai.platform.net.allowedAccessProbeUri

// Lexical hints only, not XML validation, a DRM configuration or a license
// request. The shared core reads the manifests (#991); only public scheme
// identifiers are recognized, and a recognized marker does not configure MediaDrm.
internal fun abemaDashFormatClassification(status: Int, body: String): AccessProbeOutcome =
    coreDashFormatClassification(status, body).outcome()

internal fun abemaHlsClassification(status: Int, body: String): AccessProbeOutcome =
    coreHlsClassification(status, body).outcome()

// Only the first regular variant is considered. No alternate-host fallback,
// audio rendition, key/license, segment or recursive playlist traversal.
internal fun abemaFirstHlsVariant(body: String, master: URI): URI? {
    val next = coreFirstHlsVariant(body) ?: return null
    return try { master.resolve(URI(next)).takeIf { allowedAccessProbeUri(AccessProbeEndpoint.ABEMA_HLS, it) } }
    catch (_: Exception) { null }
}

internal fun probeAbemaNativeHlsAccess(http: AccessProbeHttp, inspectVariant: Boolean = false): AccessProbeResult {
    var failure: AccessProbeResult? = null
    val advertised = http.exchange(AccessProbeEndpoint.ABEMA_CHANNELS, URI("https://api.abema.io/v1/channels")) { status, body ->
        if (status != 200) {
            failure = AccessProbeResult(AccessProbeEndpoint.ABEMA_CHANNELS, AccessProbeOutcome.HTTP_REJECTED, status)
            null
        } else try {
            // The first News channel's advertised URL, read by the shared core.
            val listed = abemaNewsPlaybackUrls(body, AbemaPlaybackFormat.HLS)
            val found = listed.isNotEmpty()
            var uri: URI? = listed.firstOrNull()?.let { URI(checkNotNull(it)) }
            if (!found) failure = AccessProbeResult(AccessProbeEndpoint.ABEMA_CHANNELS, AccessProbeOutcome.CHANNEL_MISSING, status)
            else if (uri == null || !allowedAccessProbeUri(AccessProbeEndpoint.ABEMA_HLS, uri)) {
                failure = AccessProbeResult(AccessProbeEndpoint.ABEMA_CHANNELS, AccessProbeOutcome.SOURCE_NOT_ALLOWLISTED, status)
                uri = null
            }
            uri
        } catch (_: Exception) {
            failure = AccessProbeResult(AccessProbeEndpoint.ABEMA_CHANNELS, AccessProbeOutcome.INVALID_RESPONSE, status)
            null
        }
    }
    if (advertised == null) return failure ?: AccessProbeResult(AccessProbeEndpoint.ABEMA_CHANNELS, AccessProbeOutcome.INVALID_RESPONSE)
    return probeAbemaAdvertisedHlsManifest(http, advertised, inspectVariant)
}

internal fun probeAbemaAdvertisedHlsManifest(http: AccessProbeHttp, advertised: URI, inspectVariant: Boolean): AccessProbeResult {
    require(allowedAccessProbeUri(AccessProbeEndpoint.ABEMA_HLS, advertised))
    var variant: URI? = null
    val result = http.exchange(AccessProbeEndpoint.ABEMA_HLS, advertised) { status, body ->
        val outcome = abemaHlsClassification(status, body)
        if (inspectVariant && outcome == AccessProbeOutcome.HLS_MASTER_MARKERS_PRESENT) variant = abemaFirstHlsVariant(body, advertised)
        AccessProbeResult(AccessProbeEndpoint.ABEMA_HLS, outcome, status)
    }
    if (!inspectVariant || result.outcome != AccessProbeOutcome.HLS_MASTER_MARKERS_PRESENT) return result
    val source = variant ?: return AccessProbeResult(AccessProbeEndpoint.ABEMA_HLS, AccessProbeOutcome.SOURCE_NOT_ALLOWLISTED)
    return http.exchange(AccessProbeEndpoint.ABEMA_HLS, source) { status, body ->
        AccessProbeResult(AccessProbeEndpoint.ABEMA_HLS, abemaHlsClassification(status, body), status)
    }
}
