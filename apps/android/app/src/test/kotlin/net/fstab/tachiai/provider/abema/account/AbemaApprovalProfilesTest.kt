package net.fstab.tachiai.provider.abema.account

import java.io.File
import java.io.IOException
import java.nio.file.Files
import net.fstab.tachiai.core.AbemaApprovalProfileChoice
import net.fstab.tachiai.core.abemaApprovalProfilesEncode
import org.junit.Assert.*
import org.junit.Test

class AbemaApprovalProfilesTest {
    private val a = "0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60"
    private val b = "00000000-0000-4000-8000-000000000002"
    private val c = "00000000-0000-4000-8000-000000000003"

    private class MemoryStorage(var bytes: ByteArray? = null) : AbemaApprovalProfileStorage {
        var failRead = false
        var failWrite = false
        var writes = 0
        override fun read(): ByteArray? { if (failRead) throw IOException("unreadable"); return bytes }
        override fun write(bytes: ByteArray) { if (failWrite) throw IOException("unwritable"); writes++; this.bytes = bytes }
    }

    private fun <T> directory(block: (File) -> T): T {
        val directory = Files.createTempDirectory("abema-approval-profiles").toFile()
        try { return block(directory) } finally { directory.deleteRecursively() }
    }

    @Test fun theFormatBeforeTheRecordExistedReadsAsNothingMoved() {
        // Before #1467 no record was written: every instance keeps the shared profile.
        assertEquals(emptyList<String>(), AbemaApprovalProfileRecord(MemoryStorage()).moved())
        assertEquals(emptyList<String>(), AbemaApprovalProfileRecord(MemoryStorage(ByteArray(0))).moved())
    }

    @Test fun movesAreRecordedOnceInOrderAndReadBack() {
        val storage = MemoryStorage()
        val record = AbemaApprovalProfileRecord(storage)
        record.move(a); record.move(b); record.move(a)
        assertEquals(listOf(a, b), record.moved())
        assertEquals(2, storage.writes)
        assertEquals(listOf(a, b), AbemaApprovalProfileRecord(MemoryStorage(storage.bytes)).moved())
        assertEquals("AbemaApprovalProfileRecord(redacted)", record.toString())
        assertThrows(IllegalArgumentException::class.java) { record.move("not-an-instance") }
    }

    @Test fun anUnreadableDocumentRecordsNoMoveAndAMoveReplacesIt() {
        val storage = MemoryStorage(byteArrayOf(0, 0, 0, 9))
        val record = AbemaApprovalProfileRecord(storage)
        assertEquals(emptyList<String>(), record.moved())
        record.move(b)
        assertEquals(listOf(b), record.moved())
    }

    @Test fun aFailedReadThrowsAndWritesNothing() {
        val storage = MemoryStorage(abemaApprovalProfilesEncode(listOf(a)))
        storage.failRead = true
        val record = AbemaApprovalProfileRecord(storage)
        assertThrows(IOException::class.java) { record.moved() }
        assertThrows(IOException::class.java) { record.move(b) }
        assertEquals(0, storage.writes)
    }

    @Test fun deletionsAreDurableMarksUntilCleared() = directory { root ->
        val deletions = AbemaApprovalProfileDeletions(File(root, ABEMA_APPROVAL_PROFILE_DELETIONS_DIRECTORY))
        assertEquals(emptyList<String>(), deletions.pending())
        deletions.mark(b); deletions.mark(a); deletions.mark(b)
        assertEquals(listOf(a, b).sorted(), deletions.pending())
        // Anything that is not an instance identity is ignored.
        File(root, "$ABEMA_APPROVAL_PROFILE_DELETIONS_DIRECTORY/abema-$a").writeText("x")
        assertEquals(listOf(a, b).sorted(), AbemaApprovalProfileDeletions(File(root, ABEMA_APPROVAL_PROFILE_DELETIONS_DIRECTORY)).pending())
        assertTrue(deletions.clear(a)); assertTrue(deletions.clear(a))
        assertEquals(listOf(b), deletions.pending())
        assertThrows(IllegalArgumentException::class.java) { deletions.mark("../$a") }
        assertEquals("AbemaApprovalProfileDeletions(redacted)", deletions.toString())
    }

    private class Removal(root: File, moved: List<String>?, val supported: Boolean = true) {
        val storage = MemoryStorage(moved?.let(::abemaApprovalProfilesEncode))
        val record = AbemaApprovalProfileRecord(storage)
        val deletions = AbemaApprovalProfileDeletions(File(root, ABEMA_APPROVAL_PROFILE_DELETIONS_DIRECTORY))
        val shared = AbemaApprovalProfileResetMarker(File(root, ABEMA_APPROVAL_PROFILE_RESET_FILE))
        val steps = AbemaApprovalProfileRemovalSteps({ supported }, record, deletions, shared)
    }

    @Test fun removingAMovedInstanceDeletesItsProfileAndKeepsTheSharedOneForUnmovedInstances() = directory { root ->
        val f = Removal(root, listOf(a, c))
        assertTrue(f.steps.remove(a, listOf(b, c)))
        assertEquals(listOf(a), f.deletions.pending())
        // b has not moved, so it still renews from the shared profile.
        assertFalse(f.shared.pending())
        assertEquals(listOf(c), f.record.moved())
    }

    @Test fun theSharedProfileIsResetOnceNoRemainingInstanceUsesIt() = directory { root ->
        val f = Removal(root, listOf(b, c))
        // a had not moved; every remaining instance has.
        assertTrue(f.steps.remove(a, listOf(b, c)))
        assertTrue(f.shared.pending())
        assertEquals(listOf(a), f.deletions.pending())
        assertEquals(listOf(b, c), f.record.moved())
        assertEquals(0, f.storage.writes)
    }

    @Test fun withoutProfilesTheSharedProfileIsResetOnlyWithTheLastInstance() = directory { root ->
        val f = Removal(root, listOf(b), supported = false)
        assertTrue(f.steps.remove(a, listOf(b)))
        assertFalse(f.shared.pending())
        assertTrue(f.steps.remove(b, emptyList()))
        assertTrue(f.shared.pending())
        assertEquals(listOf(a, b).sorted(), f.deletions.pending())
        assertEquals(emptyList<String>(), f.record.moved())
    }

    @Test fun anUnreadableRecordKeepsTheSharedProfileAndIsNotOverwritten() = directory { root ->
        val f = Removal(root, listOf(b, c))
        f.storage.failRead = true
        assertTrue(f.steps.remove(a, listOf(b)))
        assertFalse(f.shared.pending())
        assertEquals(listOf(a), f.deletions.pending())
        assertEquals(0, f.storage.writes)
        f.storage.failRead = false
        assertEquals(listOf(b, c), f.record.moved())
    }

    @Test fun aFailedStepIsReportedWhileTheOthersStillRun() = directory { root ->
        val f = Removal(root, listOf(a, b))
        f.storage.failWrite = true
        assertFalse(f.steps.remove(a, emptyList()))
        assertEquals(listOf(a), f.deletions.pending())
        assertTrue(f.shared.pending())
    }

    @Test fun theSharedChoiceIsTheDefault() {
        assertEquals(AbemaApprovalProfileChoice(own = false, moves = false), ABEMA_SHARED_APPROVAL_PROFILE)
    }
}
