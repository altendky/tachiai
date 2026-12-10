package net.fstab.tachiai.provider.abema.account

import android.content.Context
import android.util.AtomicFile
import androidx.webkit.WebViewFeature
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import net.fstab.tachiai.core.AbemaApprovalProfileChoice
import net.fstab.tachiai.core.abemaApprovalProfile
import net.fstab.tachiai.core.abemaApprovalProfileRemoval
import net.fstab.tachiai.core.abemaApprovalProfilesDecode
import net.fstab.tachiai.core.abemaApprovalProfilesEncode
import net.fstab.tachiai.presentation.validProviderInstanceId

// Per-instance approval-browser profiles (#1467). The main process decides,
// with the shared core, which WebView profile each approval browser uses and
// records which instances have moved to their own; the approval process only
// performs the WebView calls. Browser data never moves between profiles.
// Every profile lives in the one approval process's WebView data directory
// (suffix AbemaApprovalBrowserPolicy.PROFILE_SUFFIX); a profile cannot move to
// another directory, so several approval processes (#1483) must keep each
// instance with the process whose directory holds its profile. Deletion marks
// name no process: today that one process consumes them all.

internal val ABEMA_SHARED_APPROVAL_PROFILE = AbemaApprovalProfileChoice(own = false, moves = false)

internal interface AbemaApprovalProfileStorage {
    // Null when nothing was ever written, the state before #1467.
    fun read(): ByteArray?
    fun write(bytes: ByteArray)
}

// Main-process only. Instance identities, never account data.
internal class AbemaApprovalProfileRecord(private val storage: AbemaApprovalProfileStorage) {
    // A read failure throws. An unreadable document records no move, as
    // before #1467, so those instances renew from the shared profile again.
    @Synchronized fun moved(): List<String> {
        val bytes = storage.read() ?: return emptyList()
        return runCatching { abemaApprovalProfilesDecode(bytes) }.getOrDefault(emptyList())
    }
    @Synchronized fun move(instance: String) {
        require(validProviderInstanceId(instance))
        val current = moved()
        if (instance !in current) storage.write(abemaApprovalProfilesEncode(current + instance))
    }
    @Synchronized fun replace(moved: List<String>) { storage.write(abemaApprovalProfilesEncode(moved)) }
    override fun toString() = "AbemaApprovalProfileRecord(redacted)"
}

// The main process marks a deleted instance's own profile here; the approval
// process deletes the profile before its next browser and drops the mark.
internal class AbemaApprovalProfileDeletions(private val directory: File) {
    fun mark(instance: String) {
        require(validProviderInstanceId(instance))
        check(directory.isDirectory || directory.mkdirs())
        FileOutputStream(File(directory, instance)).use { it.write(1); it.fd.sync() }
    }
    // An unreadable directory throws: it cannot prove no deletion is pending.
    fun pending(): List<String> {
        if (!directory.exists()) return emptyList()
        val names = checkNotNull(directory.list())
        return names.filter(::validProviderInstanceId).sorted()
    }
    fun clear(instance: String): Boolean {
        val file = File(directory, instance)
        file.delete()
        return !file.exists()
    }
    override fun toString() = "AbemaApprovalProfileDeletions(redacted)"
}

// What deleting an ABEMA instance does to the approval profiles, as the shared
// core decides it. The instance's own profile is always marked for deletion; the
// shared profile's reset marker only once no remaining instance uses it.
internal class AbemaApprovalProfileRemovalSteps(
    private val supported: () -> Boolean,
    private val record: AbemaApprovalProfileRecord,
    private val deletions: AbemaApprovalProfileDeletions,
    private val sharedReset: AbemaApprovalProfileResetMarker,
) {
    // Each step runs even if an earlier one failed; any failure is reported once.
    fun remove(instance: String, remaining: List<String>): Boolean {
        var ok = true
        val moved = runCatching(record::moved).getOrNull()
        // An unreadable record counts every remaining instance as on the shared profile.
        val removal = abemaApprovalProfileRemoval(instance, runCatching(supported).getOrDefault(false),
            moved ?: emptyList(), remaining)
        if (runCatching { deletions.mark(instance) }.isFailure) ok = false
        if (removal.resetShared && runCatching(sharedReset::mark).isFailure) ok = false
        // An unreadable record is left as it is rather than overwritten.
        if (moved != null && removal.moved != moved && runCatching { record.replace(removal.moved) }.isFailure) ok = false
        return ok
    }
    override fun toString() = "AbemaApprovalProfileRemovalSteps(redacted)"
}

internal class AndroidAbemaApprovalProfileStorage(context: Context) : AbemaApprovalProfileStorage {
    private val file = AtomicFile(File(context.noBackupFilesDir, ABEMA_APPROVAL_PROFILES_FILE))
    override fun read(): ByteArray? {
        val input = try { file.openRead() } catch (error: FileNotFoundException) {
            if (file.baseFile.parentFile?.canRead() == true && listOf(file.baseFile,
                    File(file.baseFile.path + ".bak"), File(file.baseFile.path + ".new")).none { it.exists() }) return null
            throw error
        }
        return input.use {
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(1024)
            while (true) {
                val count = it.read(buffer)
                if (count < 0) break
                check(output.size() + count <= MAX_BYTES)
                output.write(buffer, 0, count)
            }
            output.toByteArray()
        }
    }
    override fun write(bytes: ByteArray) {
        require(bytes.size <= MAX_BYTES)
        val output = file.startWrite()
        try { output.write(bytes); file.finishWrite(output) }
        catch (error: Throwable) { file.failWrite(output); throw error }
    }
    override fun toString() = "AndroidAbemaApprovalProfileStorage(redacted)"
    private companion object { const val MAX_BYTES = 1024 }
}

internal object AndroidAbemaApprovalProfiles {
    @Volatile private var record: AbemaApprovalProfileRecord? = null
    private fun record(context: Context) = record ?: synchronized(this) {
        record ?: AbemaApprovalProfileRecord(AndroidAbemaApprovalProfileStorage(context.applicationContext)).also { record = it }
    }
    // The device's WebView keeps several profiles. Both processes read the
    // same installed WebView; the approval process refuses a mismatch.
    fun supported(): Boolean = runCatching { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }.getOrDefault(false)
    // A failed read leaves a renewal on the shared profile, as before #1467.
    fun choice(context: Context, instance: String, interactive: Boolean): AbemaApprovalProfileChoice {
        val supported = supported()
        val moved = supported && !interactive && runCatching { instance in record(context).moved() }.getOrDefault(false)
        return abemaApprovalProfile(supported, interactive, moved)
    }
    fun moved(context: Context, instance: String) = record(context).move(instance)
    fun deletions(context: Context) = AbemaApprovalProfileDeletions(File(context.applicationContext.noBackupFilesDir,
        ABEMA_APPROVAL_PROFILE_DELETIONS_DIRECTORY))
    fun removal(context: Context) = AbemaApprovalProfileRemovalSteps(::supported, record(context), deletions(context),
        AbemaApprovalProfileResetMarker(File(context.applicationContext.noBackupFilesDir, ABEMA_APPROVAL_PROFILE_RESET_FILE)))
}

internal const val ABEMA_APPROVAL_PROFILES_FILE = "abema-approval-profiles-v1.bin"
internal const val ABEMA_APPROVAL_PROFILE_DELETIONS_DIRECTORY = "abema-approval-profile-deletions"
