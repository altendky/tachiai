package net.fstab.tachiai.provider.abema

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.URI
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

internal enum class AbemaBundleFailure {
    POLICY_REFUSED, PIN_REFUSED, SIZE_REFUSED, CACHE_READ_FAILED, CACHE_WRITE_FAILED,
    DOWNLOAD_FAILED, NETWORK_FAILED, HTTP_REFUSED, COOKIE_HANDLER_REFUSED,
    CANCELLED, TIME_LIMIT_REACHED, ASSET_TYPE_REFUSED,
}

// No provider exception message, cause, response or stack can escape this boundary.
internal class AbemaBundleException(val category: AbemaBundleFailure) : Exception(null, null, false, false)

internal enum class AbemaBundleOrigin { CACHE_HIT, DOWNLOADED_VERIFIED, REPLACED_VERIFIED }

internal class AbemaBundlePrepared(val bytes: ByteArray, val origin: AbemaBundleOrigin)

// abema-bundles:begin android-enum (generated from providers/abema/bundles.json by scripts/abema-bundle-manifest.py --write)
internal enum class AbemaPublicBundleAsset(val uri: URI, val sha256: String, val expectedBytes: Int) {
    APPLICATION(URI("https://abema.tv/assets/compat/5083be6bba2108a9.5031.js"),
        "066627ea685c0a14613a5c12c3ef6477dab7ae9cc61c08e88783e75b28192641", 1_802_688),
    BOOTSTRAP_SUPPORT(URI("https://abema.tv/assets/compat/103d5ac8e799b1bd.framework.js"),
        "54467577627909bc5a1ab44416eeb70d7a969c0545f5fac7ae4c4c6e9e044ca1", 326_358),
    LEGACY_SOURCE(URI("https://abema.tv/assets/compat/5c29cc3de2059175.8204.bundle.js"),
        "14357253b476d07fa9fa06e81cc8718375a2f79dfe022c0dc06af898dcd690e2", 18_618),
    SOURCE_UTILITIES(URI("https://abema.tv/assets/compat/7a062232a0d42935.9328.js"),
        "712796e9983a77f4271ecbaa64172fc7eb04f562e9d792b44b7a7a01ca600482", 186_518),
    CSAI_SUPPORT(URI("https://abema.tv/assets/compat/7459be98c1074c5c.youboralib.js"),
        "c7c1b2c250b5f526ebefc7085a54b50e338d636421729d5a2ead3d5315640fea", 160_733),
}
// abema-bundles:end android-enum

internal fun allowedAbemaPublicBundleUri(uri: URI): Boolean = AbemaPublicBundleAsset.entries.any { it.uri.toString() == uri.toString() }

// Alternate hash/size are injectable for synthetic tests, never discovered from
// provider HTML. New provider revisions require review before execution.
internal class AbemaPublicBundleIdentity(
    val sha256: String = AbemaPublicBundleAsset.APPLICATION.sha256,
    val expectedBytes: Int = AbemaPublicBundleAsset.APPLICATION.expectedBytes,
    val asset: AbemaPublicBundleAsset = AbemaPublicBundleAsset.APPLICATION,
) {
    val uri: URI = asset.uri
    companion object {
        private fun pinned(asset: AbemaPublicBundleAsset) = AbemaPublicBundleIdentity(asset.sha256, asset.expectedBytes, asset)
        fun bootstrapSupport() = pinned(AbemaPublicBundleAsset.BOOTSTRAP_SUPPORT)
        fun legacySource() = pinned(AbemaPublicBundleAsset.LEGACY_SOURCE)
        fun sourceUtilities() = pinned(AbemaPublicBundleAsset.SOURCE_UTILITIES)
        fun csaiSupport() = pinned(AbemaPublicBundleAsset.CSAI_SUPPORT)
    }
    val maximumBytes = 2 * 1024 * 1024
    val fileName: String
        get() = "application-$sha256.js"

    init {
        if (!Regex("[0-9a-f]{64}").matches(sha256) || expectedBytes !in 1..maximumBytes)
            throw AbemaBundleException(AbemaBundleFailure.POLICY_REFUSED)
    }

    fun verify(bytes: ByteArray) {
        if (bytes.size != expectedBytes || bytes.size > maximumBytes)
            throw AbemaBundleException(AbemaBundleFailure.SIZE_REFUSED)
        val actual = MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }
        if (actual != sha256) throw AbemaBundleException(AbemaBundleFailure.PIN_REFUSED)
    }
}

// Caller supplies only a dedicated child of Context.cacheDir. This cache holds
// public provider code, never credentials, authorization or license responses.
internal class AbemaPublicBundleCache(
    private val directory: File,
    private val canRun: () -> Boolean = { true },
    private val identity: AbemaPublicBundleIdentity = AbemaPublicBundleIdentity(),
    // Closed phase observation only; never receives bytes, paths or failures.
    private val observe: (AbemaPreparationPhase) -> Unit = {},
) {
    companion object { private val cacheLock = Any() }

    private fun checkActive() {
        if (!canRun() || Thread.currentThread().isInterrupted)
            throw AbemaBundleException(AbemaBundleFailure.CANCELLED)
    }

    fun prepare(fetch: () -> ByteArray): AbemaBundlePrepared = synchronized(cacheLock) {
        checkActive()
        val destination = File(directory, identity.fileName)
        try {
            if (Files.isSymbolicLink(directory.toPath()) ||
                (!directory.isDirectory && !directory.mkdirs()) ||
                Files.isSymbolicLink(destination.toPath()) ||
                (destination.exists() && !destination.isFile))
                throw AbemaBundleException(AbemaBundleFailure.CACHE_READ_FAILED)
        } catch (error: AbemaBundleException) { throw error }
        catch (_: Exception) { throw AbemaBundleException(AbemaBundleFailure.CACHE_READ_FAILED) }

        val replacing = destination.exists()
        if (replacing) {
            val cached = readBounded(destination)
            if (cached != null) {
                try {
                    identity.verify(cached)
                    checkActive()
                    observe(AbemaPreparationPhase.BUNDLE_CACHE_HIT)
                    return@synchronized AbemaBundlePrepared(cached, AbemaBundleOrigin.CACHE_HIT)
                } catch (error: AbemaBundleException) {
                    if (error.category !in setOf(AbemaBundleFailure.SIZE_REFUSED, AbemaBundleFailure.PIN_REFUSED)) throw error
                }
            }
        }
        checkActive()
        observe(AbemaPreparationPhase.BUNDLE_CACHE_MISS)
        val downloaded = try { fetch() }
        catch (error: AbemaBundleException) { throw error }
        catch (_: Exception) { throw AbemaBundleException(AbemaBundleFailure.DOWNLOAD_FAILED) }
        checkActive()
        observe(AbemaPreparationPhase.BUNDLE_DOWNLOADED)
        identity.verify(downloaded)
        writeVerified(destination, downloaded)
        // Verify committed bytes, rather than silently returning an uncached copy.
        val committed = readBounded(destination)
            ?: throw AbemaBundleException(AbemaBundleFailure.CACHE_WRITE_FAILED)
        identity.verify(committed)
        checkActive()
        observe(AbemaPreparationPhase.BUNDLE_VERIFIED)
        AbemaBundlePrepared(committed, if (replacing) AbemaBundleOrigin.REPLACED_VERIFIED else AbemaBundleOrigin.DOWNLOADED_VERIFIED)
    }

    private fun readBounded(file: File): ByteArray? {
        try {
            checkActive()
            if (file.length() > identity.maximumBytes) return null
            return file.inputStream().use { input ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    checkActive()
                    val count = input.read(buffer)
                    checkActive()
                    if (count < 0) break
                    if (output.size() + count > identity.maximumBytes) return null
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            }
        } catch (error: AbemaBundleException) { throw error }
        catch (_: Exception) { throw AbemaBundleException(AbemaBundleFailure.CACHE_READ_FAILED) }
    }

    private fun writeVerified(destination: File, bytes: ByteArray) {
        var temporary: File? = null
        try {
            checkActive()
            temporary = File.createTempFile(".bundle-", ".tmp", directory)
            FileOutputStream(temporary).use { output ->
                var offset = 0
                while (offset < bytes.size) {
                    checkActive()
                    val count = minOf(8192, bytes.size - offset)
                    output.write(bytes, offset, count)
                    offset += count
                }
                output.fd.sync()
            }
            checkActive()
            if (Files.isSymbolicLink(directory.toPath()) || Files.isSymbolicLink(destination.toPath()) ||
                (destination.exists() && !destination.isFile))
                throw AbemaBundleException(AbemaBundleFailure.CACHE_WRITE_FAILED)
            Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            temporary = null
        } catch (error: AbemaBundleException) { throw error }
        catch (_: Exception) { throw AbemaBundleException(AbemaBundleFailure.CACHE_WRITE_FAILED) }
        finally {
            // Only this attempt's own temporary public-code file is removed.
            temporary?.let { if (it.exists() && !it.delete()) throw AbemaBundleException(AbemaBundleFailure.CACHE_WRITE_FAILED) }
        }
    }
}
