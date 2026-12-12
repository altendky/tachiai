package net.fstab.tachiai.feature.licenses

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OpenSourceLicensesTest {
    // AssetManager.list semantics: directories list their children; files and
    // absent paths list nothing.
    private fun lister(files: Collection<String>): (String) -> Array<String>? = { path ->
        files.filter { it.startsWith("$path/") }.map { it.removePrefix("$path/").substringBefore('/') }
            .distinct().toTypedArray()
    }

    // The APK merges each module's assets into one tree.
    private fun merged(vararg bases: File): (String) -> Array<String>? = { path ->
        bases.flatMap { File(it, path).takeIf(File::isDirectory)?.list()?.toList().orEmpty() }.distinct().toTypedArray()
    }

    @Test fun enumeratesShippedFilesGroupedByRootInCodePointOrder() {
        val groups = enumerateLicenses(lister(listOf(
            "tachiai-core-licenses/tachiai/LICENSE-MIT",
            "tachiai-core-licenses/tachiai/LICENSE-APACHE",
            "tachiai-core-licenses/rust/serde-1.0.228/LICENSE-MIT",
            "tachiai-core-licenses/rust/THIRD-PARTY-NOTICES.txt",
            "tachiai-core-licenses/jna/JNA-LICENSE.txt",
            "licenses/zxing/NOTICE",
            "licenses/zxing/LICENSE",
            "abema/not-a-notice.js",
        )))
        assertEquals(listOf("licenses", "tachiai-core-licenses"), groups.map { it.root })
        assertEquals(listOf("zxing/LICENSE", "zxing/NOTICE"), groups[0].entries.map { it.label })
        assertEquals(listOf("jna/JNA-LICENSE.txt", "rust/THIRD-PARTY-NOTICES.txt", "rust/serde-1.0.228/LICENSE-MIT",
            "tachiai/LICENSE-APACHE", "tachiai/LICENSE-MIT"), groups[1].entries.map { it.label })
        assertEquals("tachiai-core-licenses/rust/serde-1.0.228/LICENSE-MIT", groups[1].entries[2].path)
    }

    @Test fun tachiaiSectionOpensItsOwnLicenseCopies() {
        assertEquals(listOf(LicenseEntry("LICENSE-MIT", "tachiai-core-licenses/tachiai/LICENSE-MIT"),
            LicenseEntry("LICENSE-APACHE", "tachiai-core-licenses/tachiai/LICENSE-APACHE")), TACHIAI_LICENSES)
    }

    @Test fun absentAndEmptyRootsAreLeftOut() {
        assertEquals(emptyList<LicenseGroup>(), enumerateLicenses({ null }))
        assertEquals(emptyList<LicenseGroup>(), enumerateLicenses({ emptyArray() }))
    }

    @Test fun ordersByCodePointNotUtf16Unit() {
        // U+1F600 is a surrogate pair (0xD83D...) that UTF-16 order puts before U+FF5E.
        val labels = listOf("～", "😀", "Z", "a", "ab")
        val groups = enumerateLicenses(lister(labels.map { "licenses/$it" }), listOf("licenses"))
        assertEquals(listOf("Z", "a", "ab", "～", "😀"), groups.single().entries.map { it.label })
    }

    @Test fun decodesUtf8LenientlyAndKeepsLines() {
        val lines = licenseLines(byteArrayOf(0x41, 0x0A, 0xFF.toByte(), 0x0D, 0x0A, 0xE2.toByte(), 0x80.toByte(), 0x94.toByte()))
        assertEquals(listOf("A", "�", "—"), lines)
    }

    @Test fun sourceLineOnlyForANumberedBuildWithItsCommit() {
        val commit = "0123456789abcdef0123456789abcdef01234567"
        assertNull(correspondingSourceUrl(0, commit))
        assertNull(correspondingSourceUrl(1234, ""))
        assertNull(correspondingSourceUrl(1234, "0123456"))
        assertEquals("https://github.com/altendky/tachiai/tree/$commit", correspondingSourceUrl(1234, commit))
    }

    @Test fun checkedInAssetTreesEnumerateTheirNotices() {
        // Unit tests run from the app module directory.
        val generated = File("../../../build/core/licenses")
        val groups = enumerateLicenses(merged(File("src/main/assets"), File("../core/src/main/assets"), generated))
            .associate { group -> group.root to group.entries.map { it.label } }
        assertTrue(groups.getValue("licenses").contains("zxing/LICENSE"))
        assertTrue(groups.getValue("tachiai-core-licenses").contains("jna/JNA-LICENSE.txt"))
        // Generated only by the core build; when present, its Tachiai copies are what the screen opens.
        if (TACHIAI_LICENSES.all { File(generated, it.path.substringBeforeLast('/')).isDirectory })
            TACHIAI_LICENSES.forEach { assertTrue(it.path, File(generated, it.path).isFile) }
    }
}
