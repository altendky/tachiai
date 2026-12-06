package net.fstab.tachiai.feature.licenses

// #879: the notice directories the APK ships as assets. The app's own zxing
// notices, :core's JNA and generated Rust/Tachiai trees, and routebridge's AAR.
internal val LICENSE_ROOTS = listOf("licenses", "routebridge-licenses", "tachiai-core-licenses")

internal const val TACHIAI_LICENSE_DIRECTORY = "tachiai-core-licenses/tachiai"
internal val TACHIAI_LICENSES = listOf("LICENSE-MIT", "LICENSE-APACHE")
    .map { LicenseEntry(it, "$TACHIAI_LICENSE_DIRECTORY/$it") }

internal const val SOURCE_CODE_URL = "https://github.com/altendky/tachiai"

/** An openable notice: its label as shown and its asset path. */
internal data class LicenseEntry(val label: String, val path: String)

internal data class LicenseGroup(val root: String, val entries: List<LicenseEntry>)

private val COMMIT = Regex("[0-9a-f]{40}")

/** A numbered build's corresponding source: the exact commit it was built from. */
internal fun correspondingSourceUrl(releaseNumber: Int, commit: String): String? =
    if (releaseNumber > 0 && COMMIT.matches(commit)) "$SOURCE_CODE_URL/tree/$commit" else null

/**
 * Enumerate every shipped file under [roots], as the build actually ships it.
 * [list] is AssetManager.list: a directory is a path with children; files and
 * absent paths list nothing. Absent or empty roots are left out.
 */
internal fun enumerateLicenses(list: (String) -> Array<String>?, roots: List<String> = LICENSE_ROOTS): List<LicenseGroup> =
    roots.sortedWith(CodePointOrder).mapNotNull { root ->
        val labels = mutableListOf<String>()
        fun visit(relative: String) {
            val children = list("$root/$relative".trimEnd('/')).orEmpty()
            if (children.isEmpty()) { if (relative.isNotEmpty()) labels += relative; return }
            children.forEach { visit(if (relative.isEmpty()) it else "$relative/$it") }
        }
        visit("")
        labels.takeIf { it.isNotEmpty() }?.sortedWith(CodePointOrder)
            ?.let { sorted -> LicenseGroup(root, sorted.map { LicenseEntry(it, "$root/$it") }) }
    }

/** UTF-8 text, verbatim; malformed bytes become replacement characters. */
internal fun licenseLines(bytes: ByteArray): List<String> = String(bytes, Charsets.UTF_8).lines()

/** Plain Unicode code-point order, rather than UTF-16 unit order. */
internal object CodePointOrder : Comparator<String> {
    override fun compare(a: String, b: String): Int {
        var i = 0
        var j = 0
        while (i < a.length && j < b.length) {
            val x = a.codePointAt(i)
            val y = b.codePointAt(j)
            if (x != y) return x.compareTo(y)
            i += Character.charCount(x)
            j += Character.charCount(y)
        }
        return (a.length - i).compareTo(b.length - j)
    }
}
