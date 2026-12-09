package net.fstab.tachiai.feature.licenses

import net.fstab.tachiai.core.LicenseFile
import net.fstab.tachiai.core.licenseGroups
import net.fstab.tachiai.core.licenseSource

// #879: the notice directories the APK ships as assets. The app's own zxing
// notices, :core's JNA and generated Rust/Tachiai trees, and routebridge's AAR.
internal val LICENSE_ROOTS = listOf("licenses", "routebridge-licenses", "tachiai-core-licenses")

internal const val TACHIAI_LICENSE_DIRECTORY = "tachiai-core-licenses/tachiai"

// Where the source is and Tachiai's own license files, from the shared core (#1382).
private val SOURCE = licenseSource()
internal val TACHIAI_LICENSES = SOURCE.own.map { LicenseEntry(it.substringAfterLast('/'), it) }

internal val SOURCE_CODE_URL: String = SOURCE.url

/** An openable notice: its label as shown and its asset path. */
internal data class LicenseEntry(val label: String, val path: String)

internal data class LicenseGroup(val root: String, val entries: List<LicenseEntry>)

/** A numbered build's corresponding source: the exact commit it was built from. */
internal fun correspondingSourceUrl(releaseNumber: Int, commit: String): String? =
    net.fstab.tachiai.core.correspondingSourceUrl(releaseNumber.toLong(), commit)

/**
 * Enumerate every shipped file under [roots], as the build actually ships it.
 * [list] is AssetManager.list: a directory is a path with children; files and
 * absent paths list nothing. Absent or empty roots are left out. The shared
 * core orders them (Unicode code-point order).
 */
internal fun enumerateLicenses(list: (String) -> Array<String>?, roots: List<String> = LICENSE_ROOTS): List<LicenseGroup> {
    val files = roots.flatMap { root ->
        val labels = mutableListOf<String>()
        fun visit(relative: String) {
            val children = list("$root/$relative".trimEnd('/')).orEmpty()
            if (children.isEmpty()) { if (relative.isNotEmpty()) labels += relative; return }
            children.forEach { visit(if (relative.isEmpty()) it else "$relative/$it") }
        }
        visit("")
        labels.map { LicenseFile(root, "$root/$it", it) }
    }
    return licenseGroups(files).map { group -> LicenseGroup(group.name, group.files.map { LicenseEntry(it.label, it.path) }) }
}

/** UTF-8 text, verbatim; malformed bytes become replacement characters. */
internal fun licenseLines(bytes: ByteArray): List<String> = String(bytes, Charsets.UTF_8).lines()
