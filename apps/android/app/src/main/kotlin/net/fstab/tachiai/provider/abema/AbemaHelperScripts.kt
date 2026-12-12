package net.fstab.tachiai.provider.abema

import android.content.Context
import net.fstab.tachiai.core.AbemaRequestOperation
import net.fstab.tachiai.core.abemaRequestLimits
import net.fstab.tachiai.core.abemaResponseBytes
import net.fstab.tachiai.platform.media.DASH_MANIFEST

// The shared core's limit for one ABEMA provider request (#1258). The app's
// guest and provider frame read the same value.
internal val ABEMA_REQUEST_MS = abemaRequestLimits().requestMs
// The longest one metadata or account setup run takes.
internal val ABEMA_METADATA_RUN_MS = abemaRequestLimits().metadataRunMs.toLong()
// A native ABEMA request's connection and read waits (#1560).
internal val ABEMA_CONNECT_MS = abemaRequestLimits().connectMs
internal val ABEMA_READ_MS = abemaRequestLimits().readMs
// The most of an answer the app reads for a metadata or setup request (#991).
internal fun abemaResponseLimit(operation: AbemaRequestOperation): Int = checkNotNull(abemaResponseBytes(operation))

private const val REQUEST_MS_TOKEN = "__ABEMA_REQUEST_MS__"
// The core's manifest byte limit (#1276), for a helper that reads a manifest.
private const val MANIFEST_BYTES_TOKEN = "__DASH_MANIFEST_BYTES__"

// A helper script with the core's request limit in place of its token. A
// script without the token is refused rather than run with its own value.
internal fun abemaHelperScript(source: String): String {
    require(source.contains(REQUEST_MS_TOKEN))
    return source.replace(REQUEST_MS_TOKEN, ABEMA_REQUEST_MS.toString())
        .replace(MANIFEST_BYTES_TOKEN, DASH_MANIFEST.bytes.toString())
}

internal fun abemaHelperScript(context: Context, asset: String): ByteArray =
    abemaHelperScript(context.assets.open(asset).bufferedReader().use { it.readText() }).toByteArray(Charsets.UTF_8)
