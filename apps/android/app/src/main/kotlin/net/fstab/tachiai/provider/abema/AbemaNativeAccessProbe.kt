package net.fstab.tachiai.provider.abema

import java.net.URI
import net.fstab.tachiai.core.AbemaManifestClass
import net.fstab.tachiai.core.AbemaPlaybackFormat
import net.fstab.tachiai.core.abemaDashClassification as coreDashClassification
import net.fstab.tachiai.core.abemaNewsPlaybackUrls
import net.fstab.tachiai.platform.net.AccessProbeEndpoint
import net.fstab.tachiai.platform.net.AccessProbeHttp
import net.fstab.tachiai.platform.net.AccessProbeOutcome
import net.fstab.tachiai.platform.net.AccessProbeResult
import net.fstab.tachiai.platform.net.allowedAccessProbeUri

// The shared core reads the manifest (#991).
internal fun abemaDashClassification(status: Int, body: String): AccessProbeOutcome =
    coreDashClassification(status, body).outcome()

// Anonymous metadata and exactly one advertised MPD only. No user/application
// secret, guest-token minting, synthesized manifest, segments, keys or licenses.
internal fun probeAbemaNativeAccess(
    http: AccessProbeHttp,
    classify: (Int, String) -> AccessProbeOutcome = ::abemaDashClassification,
): AccessProbeResult {
    var failure: AccessProbeResult? = null
    val advertised = http.exchange(AccessProbeEndpoint.ABEMA_CHANNELS, URI("https://api.abema.io/v1/channels")) { status, body ->
        if (status != 200) {
            failure = AccessProbeResult(AccessProbeEndpoint.ABEMA_CHANNELS, AccessProbeOutcome.HTTP_REJECTED, status)
            null
        } else try {
            // The first News channel's advertised URL, read by the shared core.
            val listed = abemaNewsPlaybackUrls(body, AbemaPlaybackFormat.DASH)
            val found = listed.isNotEmpty()
            var uri: URI? = listed.firstOrNull()?.let { URI(checkNotNull(it)) }
            if (!found) failure = AccessProbeResult(AccessProbeEndpoint.ABEMA_CHANNELS, AccessProbeOutcome.CHANNEL_MISSING, status)
            else if (uri == null || !allowedAccessProbeUri(AccessProbeEndpoint.ABEMA_DASH, uri)) {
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
    return http.exchange(AccessProbeEndpoint.ABEMA_DASH, advertised) { status, body ->
        AccessProbeResult(AccessProbeEndpoint.ABEMA_DASH, classify(status, body), status)
    }
}

// The core's manifest classes are the probe's outcomes.
internal fun AbemaManifestClass.outcome(): AccessProbeOutcome = when (this) {
    AbemaManifestClass.HTTP_REJECTED -> AccessProbeOutcome.HTTP_REJECTED
    AbemaManifestClass.INVALID_RESPONSE -> AccessProbeOutcome.INVALID_RESPONSE
    AbemaManifestClass.DASH_MARKERS -> AccessProbeOutcome.DASH_MARKERS_PRESENT
    AbemaManifestClass.DASH_PROTECTION_MARKERS -> AccessProbeOutcome.DASH_PROTECTION_MARKERS_PRESENT
    AbemaManifestClass.DASH_WIDEVINE_MARKERS -> AccessProbeOutcome.DASH_WIDEVINE_MARKERS_PRESENT
    AbemaManifestClass.DASH_PLAYREADY_MARKERS -> AccessProbeOutcome.DASH_PLAYREADY_MARKERS_PRESENT
    AbemaManifestClass.DASH_CLEARKEY_MARKERS -> AccessProbeOutcome.DASH_CLEARKEY_MARKERS_PRESENT
    AbemaManifestClass.DASH_MARLIN_MARKERS -> AccessProbeOutcome.DASH_MARLIN_MARKERS_PRESENT
    AbemaManifestClass.DASH_MULTIPLE_DRM_MARKERS -> AccessProbeOutcome.DASH_MULTIPLE_DRM_MARKERS_PRESENT
    AbemaManifestClass.DASH_COMMON_ENCRYPTION_MARKERS -> AccessProbeOutcome.DASH_COMMON_ENCRYPTION_MARKERS_PRESENT
    AbemaManifestClass.HLS_ABEMA_KEY_MARKERS -> AccessProbeOutcome.HLS_ABEMA_KEY_MARKERS_PRESENT
    AbemaManifestClass.HLS_PROTECTION_MARKERS -> AccessProbeOutcome.HLS_PROTECTION_MARKERS_PRESENT
    AbemaManifestClass.HLS_MASTER_MARKERS -> AccessProbeOutcome.HLS_MASTER_MARKERS_PRESENT
    AbemaManifestClass.HLS_MEDIA_MARKERS -> AccessProbeOutcome.HLS_MEDIA_MARKERS_PRESENT
}
