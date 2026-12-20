package net.fstab.tachiai.provider.abema

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.security.MessageDigest
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class AbemaPublicBundleCacheTest {
    @get:Rule val temporary = TemporaryFolder()
    // abema-bundles:begin android-test-pins (generated from providers/abema/bundles.json by scripts/abema-bundle-manifest.py --write)
    private val pinned = mapOf(
        AbemaPublicBundleAsset.APPLICATION to Triple("https://abema.tv/assets/compat/de85a66f1d6676b3.6143.js",
            "cea463c18a766b5e22aa59a0acc3eec87ff31ff5af4e0ab710a0bb18c4bc8ef3", 1_807_599),
        AbemaPublicBundleAsset.BOOTSTRAP_SUPPORT to Triple("https://abema.tv/assets/compat/b196371090ab1f2a.framework.js",
            "60ccd5b406ecc7ff910b6e8e860cadb5911c784c7194aac66b9c278786acb277", 326_346),
        AbemaPublicBundleAsset.LEGACY_SOURCE to Triple("https://abema.tv/assets/compat/f23a71ad6e69f81d.8204.bundle.js",
            "ef1bddf72bc3cf609e2e530ff81435946ad0f8eb5d8da0a9db410f903d2ed510", 18_606),
        AbemaPublicBundleAsset.SOURCE_UTILITIES to Triple("https://abema.tv/assets/compat/0cd5cdea59a111cf.9328.js",
            "6dbcc2679b647e2da0c9e267b493556fae87b222b48fa0c3d1f37f3835dd74b6", 186_516),
        AbemaPublicBundleAsset.CSAI_SUPPORT to Triple("https://abema.tv/assets/compat/591e4af74f5bcfac.youboralib.js",
            "c7f2709ec505da89e3252aa88726bdf8a83f40afbce9dc1eefc80e84940bf98f", 160_733),
    )
    // abema-bundles:end android-test-pins
    private val bytes = "synthetic public module registration".toByteArray()
    private fun identity() = AbemaPublicBundleIdentity(
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }, bytes.size)
    private fun failure(category: AbemaBundleFailure, operation: () -> Unit) {
        val error = assertThrows(AbemaBundleException::class.java, operation)
        assertEquals(category, error.category)
        assertNull(error.message)
        assertNull(error.cause)
        assertEquals(0, error.stackTrace.size)
    }

    @Test fun `only reviewed public URI is admitted`() {
        assertTrue(allowedAbemaPublicBundleUri(identity().uri))
        val application = pinned.getValue(AbemaPublicBundleAsset.APPLICATION).first
        listOf(application.replace("https://", "http://"),
            "$application?token=fixture",
            "$application#fragment",
            application.replace("https://", "https://user@"),
            application.replace("https://abema.tv/", "https://abema.tv:443/"),
            application.replace("https://abema.tv/", "https://other.abema.tv/"),
            "https://abema.tv/assets/compat/new.9627.js",
            // A superseded pin is not admitted once replaced.
            "https://abema.tv/assets/compat/3850f3e68c3aa3c0.5206.js").forEach {
            assertFalse(allowedAbemaPublicBundleUri(java.net.URI(it)))
        }
    }

    @Test fun `production pin and strict fixture policy remain explicit`() {
        val production = AbemaPublicBundleIdentity()
        val (applicationUri, applicationSha256, applicationBytes) = pinned.getValue(AbemaPublicBundleAsset.APPLICATION)
        assertEquals(applicationUri, production.uri.toString())
        assertEquals(applicationSha256, production.sha256)
        assertEquals(applicationBytes, production.expectedBytes)
        assertEquals(2 * 1024 * 1024, production.maximumBytes)
        failure(AbemaBundleFailure.POLICY_REFUSED) { AbemaPublicBundleIdentity("../fixture", 1) }
        failure(AbemaBundleFailure.POLICY_REFUSED) { AbemaPublicBundleIdentity(identity().sha256, 0) }
        failure(AbemaBundleFailure.POLICY_REFUSED) { AbemaPublicBundleIdentity(identity().sha256, 2 * 1024 * 1024 + 1) }
    }

    @Test fun `legacy selector is a separate reviewed identity not a discovered update`() {
        val legacy = AbemaPublicBundleIdentity.legacySource()
        val (uri, sha256, size) = pinned.getValue(AbemaPublicBundleAsset.LEGACY_SOURCE)
        assertEquals(uri, legacy.uri.toString())
        assertEquals(sha256, legacy.sha256)
        assertEquals(size, legacy.expectedBytes)
        assertTrue(allowedAbemaPublicBundleUri(legacy.uri))
        assertNotEquals(AbemaPublicBundleIdentity.bootstrapSupport().fileName, legacy.fileName)
        assertFalse(allowedAbemaPublicBundleUri(java.net.URI(legacy.uri.toString() + "?version=other")))
    }

    @Test fun `source utility dependency has its own fixed hash and cache file`() {
        val utilities = AbemaPublicBundleIdentity.sourceUtilities()
        val (uri, sha256, size) = pinned.getValue(AbemaPublicBundleAsset.SOURCE_UTILITIES)
        assertEquals(uri, utilities.uri.toString())
        assertEquals(sha256, utilities.sha256)
        assertEquals(size, utilities.expectedBytes)
        assertTrue(allowedAbemaPublicBundleUri(utilities.uri))
        assertNotEquals(AbemaPublicBundleIdentity.legacySource().fileName, utilities.fileName)
        assertFalse(allowedAbemaPublicBundleUri(java.net.URI(utilities.uri.toString() + "#fragment")))
    }

    @Test fun `bootstrap support is a separate reviewed identity not a discovered update`() {
        val support = AbemaPublicBundleIdentity.bootstrapSupport()
        val (uri, sha256, size) = pinned.getValue(AbemaPublicBundleAsset.BOOTSTRAP_SUPPORT)
        assertEquals(uri, support.uri.toString())
        assertEquals(sha256, support.sha256)
        assertEquals(size, support.expectedBytes)
        assertTrue(allowedAbemaPublicBundleUri(support.uri))
        assertNotEquals(AbemaPublicBundleIdentity().fileName, support.fileName)
        listOf("?version=new", "#fragment", "/extra").forEach {
            assertFalse(allowedAbemaPublicBundleUri(java.net.URI(support.uri.toString() + it)))
        }
        assertFalse(allowedAbemaPublicBundleUri(java.net.URI(support.uri.toString().replace("https:", "HTTPS:"))))
    }

    @Test fun `CSAI support is a distinct pinned public asset with no discovered variants`() {
        val asset = AbemaPublicBundleAsset.CSAI_SUPPORT
        val support = AbemaPublicBundleIdentity(asset.sha256, asset.expectedBytes, asset)
        val (uri, sha256, size) = pinned.getValue(AbemaPublicBundleAsset.CSAI_SUPPORT)
        assertEquals(uri, support.uri.toString())
        assertEquals(sha256, support.sha256)
        assertEquals(size, support.expectedBytes)
        assertTrue(allowedAbemaPublicBundleUri(support.uri))
        assertEquals(5, AbemaPublicBundleAsset.entries.map { it.uri }.toSet().size)
        assertNotEquals(AbemaPublicBundleIdentity.sourceUtilities().fileName, support.fileName)
        listOf("?version=new", "#fragment", "/extra").forEach {
            assertFalse(allowedAbemaPublicBundleUri(java.net.URI(support.uri.toString() + it)))
        }
    }

    @Test fun `verified download commits then cache hit avoids fetching`() {
        val directory = File(temporary.root, "public-cache")
        val cache = AbemaPublicBundleCache(directory, identity = identity())
        val first = cache.prepare { bytes }
        assertEquals(AbemaBundleOrigin.DOWNLOADED_VERIFIED, first.origin)
        assertArrayEquals(bytes, first.bytes)
        val second = cache.prepare { throw AssertionError("cache hit fetched") }
        assertEquals(AbemaBundleOrigin.CACHE_HIT, second.origin)
        assertArrayEquals(bytes, second.bytes)
        assertEquals(listOf(identity().fileName), directory.listFiles()!!.map { it.name })
    }

    @Test fun `cache is rehashed and corrupt bytes are replaced explicitly`() {
        val directory = temporary.newFolder("public-cache")
        val destination = File(directory, identity().fileName)
        destination.writeBytes(ByteArray(bytes.size))
        val unrelated = File(directory, "unrelated").apply { writeText("preserve") }
        var calls = 0
        val result = AbemaPublicBundleCache(directory, identity = identity()).prepare {
            calls++
            assertArrayEquals(ByteArray(bytes.size), destination.readBytes())
            bytes
        }
        assertEquals(1, calls)
        assertEquals(AbemaBundleOrigin.REPLACED_VERIFIED, result.origin)
        assertArrayEquals(bytes, destination.readBytes())
        assertEquals("preserve", unrelated.readText())
        assertEquals(2, directory.listFiles()!!.size)
    }

    @Test fun `oversized cached file is bounded and refetched`() {
        val directory = temporary.newFolder()
        File(directory, identity().fileName).writeBytes(ByteArray(identity().maximumBytes + 1))
        val result = AbemaPublicBundleCache(directory, identity = identity()).prepare { bytes }
        assertEquals(AbemaBundleOrigin.REPLACED_VERIFIED, result.origin)
        assertArrayEquals(bytes, result.bytes)
    }

    @Test fun `download pin and size failures leave old cache intact`() {
        val directory = temporary.newFolder()
        val original = "old corrupt public bytes".toByteArray()
        val destination = File(directory, identity().fileName).apply { writeBytes(original) }
        val cache = AbemaPublicBundleCache(directory, identity = identity())
        failure(AbemaBundleFailure.PIN_REFUSED) { cache.prepare { ByteArray(bytes.size) } }
        failure(AbemaBundleFailure.SIZE_REFUSED) { cache.prepare { ByteArray(bytes.size + 1) } }
        assertArrayEquals(original, destination.readBytes())
        assertEquals(1, directory.listFiles()!!.size)
    }

    @Test fun `network exception is sanitized and no uncached result is returned`() {
        val directory = temporary.newFolder()
        val cache = AbemaPublicBundleCache(directory, identity = identity())
        failure(AbemaBundleFailure.DOWNLOAD_FAILED) { cache.prepare { throw IOException("PRIVATE_SENTINEL") } }
        assertEquals(0, directory.listFiles()!!.size)
        failure(AbemaBundleFailure.HTTP_REFUSED) { cache.prepare { throw AbemaBundleException(AbemaBundleFailure.HTTP_REFUSED) } }
    }

    @Test fun `cancellation before fetch and after download prevents commit`() {
        val directory = temporary.newFolder()
        var allowed = false
        val cache = AbemaPublicBundleCache(directory, canRun = { allowed }, identity = identity())
        failure(AbemaBundleFailure.CANCELLED) { cache.prepare { throw AssertionError("cancelled fetch") } }
        allowed = true
        failure(AbemaBundleFailure.CANCELLED) { cache.prepare { allowed = false; bytes } }
        assertEquals(0, directory.listFiles()!!.size)
    }

    @Test fun `cancelled atomic replacement cleans only its own temp and preserves old file`() {
        val directory = temporary.newFolder()
        val old = "old corrupt public bytes".toByteArray()
        val destination = File(directory, identity().fileName).apply { writeBytes(old) }
        val cache = AbemaPublicBundleCache(directory,
            canRun = { directory.listFiles()!!.none { it.name.startsWith(".bundle-") } }, identity = identity())
        failure(AbemaBundleFailure.CANCELLED) { cache.prepare { bytes } }
        assertArrayEquals(old, destination.readBytes())
        assertEquals(listOf(identity().fileName), directory.listFiles()!!.map { it.name })
    }

    @Test fun `invalid directory and special cache targets refuse without fetching`() {
        val parent = temporary.newFile()
        failure(AbemaBundleFailure.CACHE_READ_FAILED) {
            AbemaPublicBundleCache(File(parent, "cache"), identity = identity()).prepare { throw AssertionError("invalid directory fetched") }
        }
        val directory = temporary.newFolder()
        File(directory, identity().fileName).mkdir()
        failure(AbemaBundleFailure.CACHE_READ_FAILED) {
            AbemaPublicBundleCache(directory, identity = identity()).prepare { throw AssertionError("directory target fetched") }
        }
    }

    @Test fun `symlink cache never follows external files`() {
        val directory = temporary.newFolder()
        val unrelated = temporary.newFile().apply { writeText("preserve") }
        Files.createSymbolicLink(File(directory, identity().fileName).toPath(), unrelated.toPath())
        failure(AbemaBundleFailure.CACHE_READ_FAILED) {
            AbemaPublicBundleCache(directory, identity = identity()).prepare { throw AssertionError("symlink fetched") }
        }
        assertEquals("preserve", unrelated.readText())
    }

    @Test fun `failed atomic commit refuses and removes attempt temp`() {
        val directory = temporary.newFolder()
        val cache = AbemaPublicBundleCache(directory, identity = identity())
        failure(AbemaBundleFailure.CACHE_WRITE_FAILED) {
            cache.prepare {
                // A directory occupying the destination cannot be replaced by a file.
                File(directory, identity().fileName).mkdir()
                bytes
            }
        }
        assertTrue(File(directory, identity().fileName).isDirectory)
        assertEquals(1, directory.listFiles()!!.size)
    }
}
