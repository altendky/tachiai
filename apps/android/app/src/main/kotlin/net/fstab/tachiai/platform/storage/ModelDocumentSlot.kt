package net.fstab.tachiai.platform.storage

import net.fstab.tachiai.model.DocumentException

// One shared-model document in its own encrypted slot, replacing a legacy
// binary record once (#991, core-data-model.md "Migration"). Callers hold the
// owning store's lock for every call here, in every process that opens the
// store, so a migration runs once and never races another process.
//
// | Document | Legacy | Action                                                        |
// | absent   | absent | No record                                                     |
// | absent   | present| Migrate, write, read back and verify, then delete the legacy  |
// | present  | present| An interrupted migration: a valid document deletes the legacy;|
// |          |        | an invalid one is deleted and the legacy migrated again       |
// | present  | absent | Normal operation                                              |
//
// A legacy record that cannot be migrated is left untouched and the read
// fails; nothing is reset. The legacy format is not written again. Only a
// document the model refuses is invalid: a failure to read or decrypt the
// document propagates and changes nothing, so a transient failure can never
// replace a newer document with the legacy record.
internal class ModelDocumentSlot<T>(
    private val current: PrivateSecretStore,
    private val legacy: PrivateSecretStore?,
    private val parse: (ByteArray) -> T,
    private val encode: (T) -> ByteArray,
    private val migrate: (ByteArray) -> T,
    // Whether a read-back equals the migrated value; opaque values compare otherwise.
    private val same: (T, T) -> Boolean = { stored, migrated -> stored == migrated },
) {
    // A document read under the lock, decrypted and parsed by open() (#771).
    // A document migrated by this read is already open.
    inner class Sealed internal constructor(private val sealed: SealedPrivateSecret?, private val migrated: T?,
        val revision: PrivateSecretRevision?) {
        val absent get() = migrated == null && (sealed == null || sealed.absent)
        fun open(): T? = migrated ?: sealed?.open()?.let(parse)
        override fun toString() = "ModelDocumentSlot.Sealed(redacted)"
    }

    fun read(): T? = readSealed().open()

    fun readSealed(): Sealed {
        val sealed = current.readSealed()
        if (!sealed.absent) {
            if (legacy == null || legacy.readSealed().absent) return Sealed(sealed, null, sealed.revision)
            // An interrupted migration: keep a valid document, retry from the legacy record otherwise.
            val plaintext = checkNotNull(sealed.open())
            val stored = try { Result.success(parse(plaintext)) } catch (error: DocumentException) { Result.failure(error) }
            if (stored.isSuccess) {
                legacy.delete()
                return Sealed(null, stored.getOrThrow(), sealed.revision)
            }
            current.delete()
        }
        // Nothing to migrate: an absent document keeps the revision of that same read.
        val migrated = migrateLegacy()
            ?: return if (sealed.absent) Sealed(sealed, null, sealed.revision) else Sealed(null, null, current.revision())
        return Sealed(null, migrated, current.revision())
    }

    fun write(value: T) = current.write(encode(value))

    // After writing a document that supersedes every earlier record (Forget,
    // instance removal), whether or not anything was read first: no later read
    // may come to finish the migration, so the legacy record goes now.
    fun deleteLegacy() { legacy?.delete() }

    // Removes the document and any legacy record it replaced, so a later read
    // finds neither (a removed provider instance's data).
    fun delete() {
        current.delete()
        deleteLegacy()
    }

    private fun migrateLegacy(): T? {
        val plaintext = legacy?.read() ?: return null
        val migrated = migrate(plaintext)
        val bytes = encode(migrated)
        try {
            current.write(bytes)
            val stored = checkNotNull(current.read())
            try { check(stored.contentEquals(bytes) && same(parse(stored), migrated)) } finally { stored.fill(0) }
        } catch (error: Exception) {
            runCatching(current::delete)
            throw error
        } finally { bytes.fill(0) }
        legacy.delete()
        return migrated
    }
}
