package net.fstab.tachiai.platform.storage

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
// fails; nothing is reset. The legacy format is not written again.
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
            val stored = runCatching { parse(checkNotNull(sealed.open())) }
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

    private fun migrateLegacy(): T? {
        val plaintext = legacy?.read() ?: return null
        val migrated = migrate(plaintext)
        val bytes = encode(migrated)
        try {
            current.write(bytes)
            val stored = checkNotNull(current.read())
            check(stored.contentEquals(bytes) && same(parse(stored), migrated))
        } catch (error: Exception) {
            runCatching(current::delete)
            throw error
        }
        legacy.delete()
        return migrated
    }
}
