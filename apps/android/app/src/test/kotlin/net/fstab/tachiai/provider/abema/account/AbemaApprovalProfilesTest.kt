package net.fstab.tachiai.provider.abema.account

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import java.nio.file.Files
import net.fstab.tachiai.core.AbemaApprovalHome
import net.fstab.tachiai.core.AbemaApprovalProfileChoice
import net.fstab.tachiai.core.abemaApprovalProfilesEncode
import org.junit.Assert.*
import org.junit.Test

class AbemaApprovalProfilesTest {
    private val a = "0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60"
    private val b = "00000000-0000-4000-8000-000000000002"
    private val c = "00000000-0000-4000-8000-000000000003"
    private fun at(instance: String, slot: Int) = AbemaApprovalHome(instance, slot.toUInt())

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

    // The record as #1467 wrote it, with the JDK's DataOutputStream: one approval process, no slots.
    private fun versionOne(vararg instances: String): ByteArray {
        val bytes = ByteArrayOutputStream()
        DataOutputStream(bytes).use { out ->
            out.writeInt(1); out.writeInt(instances.size)
            for (instance in instances) out.writeUTF(instance)
        }
        return bytes.toByteArray()
    }

    @Test fun theFormatBeforeTheRecordExistedReadsAsNothingMoved() {
        // Before #1467 no record was written: every instance keeps the shared profile.
        assertEquals(emptyList<AbemaApprovalHome>(), AbemaApprovalProfileRecord(MemoryStorage()).homes())
        assertEquals(emptyList<AbemaApprovalHome>(), AbemaApprovalProfileRecord(MemoryStorage(ByteArray(0))).homes())
    }

    @Test fun theOneProcessRecordReadsAsEveryInstanceAtHomeInSlotZero() {
        // #1467's version 1 record: its profiles are in the original approval process, slot 0.
        val storage = MemoryStorage(versionOne(a, b))
        val record = AbemaApprovalProfileRecord(storage)
        assertEquals(listOf(at(a, 0), at(b, 0)), record.homes())
        // A later move rewrites it at the current version and keeps the earlier homes.
        record.move(c, 1)
        assertEquals(listOf(at(a, 0), at(b, 0), at(c, 1)), record.homes())
        assertEquals(2, storage.bytes!![3].toInt())
    }

    @Test fun movesAreRecordedOnceInOrderAndReadBack() {
        val storage = MemoryStorage()
        val record = AbemaApprovalProfileRecord(storage)
        record.move(a, 1); record.move(b, 0); record.move(a, 1)
        assertEquals(listOf(at(a, 1), at(b, 0)), record.homes())
        assertEquals(2, storage.writes)
        assertEquals(listOf(at(a, 1), at(b, 0)), AbemaApprovalProfileRecord(MemoryStorage(storage.bytes)).homes())
        assertEquals("AbemaApprovalProfileRecord(redacted)", record.toString())
        assertThrows(IllegalArgumentException::class.java) { record.move("not-an-instance", 0) }
        assertThrows(IllegalArgumentException::class.java) { record.move(c, AbemaApprovalSlots.COUNT) }
    }

    @Test fun aNewHomeReplacesTheInstancesEarlierOne() {
        val record = AbemaApprovalProfileRecord(MemoryStorage())
        record.move(a, 0); record.move(b, 0); record.move(a, 1)
        assertEquals(listOf(at(b, 0), at(a, 1)), record.homes())
    }

    @Test fun anUnreadableDocumentRecordsNoMoveAndAMoveReplacesIt() {
        val storage = MemoryStorage(byteArrayOf(0, 0, 0, 9))
        val record = AbemaApprovalProfileRecord(storage)
        assertEquals(emptyList<AbemaApprovalHome>(), record.homes())
        record.move(b, 1)
        assertEquals(listOf(at(b, 1)), record.homes())
    }

    @Test fun aFailedReadThrowsAndWritesNothing() {
        val storage = MemoryStorage(abemaApprovalProfilesEncode(listOf(at(a, 0))))
        storage.failRead = true
        val record = AbemaApprovalProfileRecord(storage)
        assertThrows(IOException::class.java) { record.homes() }
        assertThrows(IOException::class.java) { record.move(b, 0) }
        assertEquals(0, storage.writes)
    }

    @Test fun theChoiceFollowsTheRecordedHomeAndAFailedReadThrows() {
        val storage = MemoryStorage(abemaApprovalProfilesEncode(listOf(at(a, 2), at(b, 0))))
        val record = AbemaApprovalProfileRecord(storage)
        assertEquals(AbemaApprovalProfileChoice(own = true, moves = false, slot = 2u),
            abemaApprovalProfileChoice(true, record, a, interactive = true, slots = 3))
        assertEquals(AbemaApprovalProfileChoice(own = true, moves = true, slot = 1u),
            abemaApprovalProfileChoice(true, record, c, interactive = true, slots = 3))
        assertEquals(ABEMA_SHARED_APPROVAL_PROFILE, abemaApprovalProfileChoice(false, record, a, interactive = true, slots = 3))
        // A failed read never picks another slot: the caller falls back to the shared profile.
        storage.failRead = true
        assertThrows(IOException::class.java) { abemaApprovalProfileChoice(true, record, a, interactive = true, slots = 3) }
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

    @Test fun slotZeroKeepsTheOneProcessDeletionMarksAndEachOtherSlotHasItsOwn() {
        assertEquals(ABEMA_APPROVAL_PROFILE_DELETIONS_DIRECTORY, abemaApprovalProfileDeletionsDirectory(0))
        val names = (0 until AbemaApprovalSlots.COUNT).map(::abemaApprovalProfileDeletionsDirectory)
        assertEquals(names.size, names.toSet().size)
        assertThrows(IllegalArgumentException::class.java) { abemaApprovalProfileDeletionsDirectory(AbemaApprovalSlots.COUNT) }
    }

    private class Removal(root: File, homes: List<AbemaApprovalHome>?, val supported: Boolean = true, slots: Int = 1) {
        val storage = MemoryStorage(homes?.let(::abemaApprovalProfilesEncode))
        val record = AbemaApprovalProfileRecord(storage)
        val deletions = (0 until slots).map { AbemaApprovalProfileDeletions(File(root, "deletions-$it")) }
        val shared = AbemaApprovalProfileResetMarker(File(root, ABEMA_APPROVAL_PROFILE_RESET_FILE))
        val steps = AbemaApprovalProfileRemovalSteps({ supported }, record, { deletions[it] }, shared, slots)
    }

    @Test fun removingAMovedInstanceDeletesItsProfileAndKeepsTheSharedOneForUnmovedInstances() = directory { root ->
        val f = Removal(root, listOf(at(a, 0), at(c, 0)))
        assertTrue(f.steps.remove(a, listOf(b, c)))
        assertEquals(listOf(a), f.deletions[0].pending())
        // b has not moved, so it still renews from the shared profile.
        assertFalse(f.shared.pending())
        assertEquals(listOf(at(c, 0)), f.record.homes())
    }

    @Test fun aRemovedInstancesProfileIsMarkedForDeletionInEverySlot() = directory { root ->
        // An unfinished sign-in may have created it in a slot that is not its home.
        val f = Removal(root, listOf(at(a, 2), at(b, 1)), slots = 3)
        assertTrue(f.steps.remove(a, listOf(b)))
        for (deletions in f.deletions) assertEquals(listOf(a), deletions.pending())
        assertEquals(listOf(at(b, 1)), f.record.homes())
        assertTrue(f.shared.pending())
    }

    @Test fun theSharedProfileIsResetOnceNoRemainingInstanceUsesIt() = directory { root ->
        val f = Removal(root, listOf(at(b, 0), at(c, 0)))
        // a had not moved; every remaining instance has.
        assertTrue(f.steps.remove(a, listOf(b, c)))
        assertTrue(f.shared.pending())
        assertEquals(listOf(a), f.deletions[0].pending())
        assertEquals(listOf(at(b, 0), at(c, 0)), f.record.homes())
        assertEquals(0, f.storage.writes)
    }

    @Test fun withoutProfilesTheSharedProfileIsResetOnlyWithTheLastInstance() = directory { root ->
        val f = Removal(root, listOf(at(b, 0)), supported = false)
        assertTrue(f.steps.remove(a, listOf(b)))
        assertFalse(f.shared.pending())
        assertTrue(f.steps.remove(b, emptyList()))
        assertTrue(f.shared.pending())
        assertEquals(listOf(a, b).sorted(), f.deletions[0].pending())
        assertEquals(emptyList<AbemaApprovalHome>(), f.record.homes())
    }

    @Test fun anUnreadableRecordKeepsTheSharedProfileAndIsNotOverwritten() = directory { root ->
        val f = Removal(root, listOf(at(b, 0), at(c, 0)))
        f.storage.failRead = true
        assertTrue(f.steps.remove(a, listOf(b)))
        assertFalse(f.shared.pending())
        assertEquals(listOf(a), f.deletions[0].pending())
        assertEquals(0, f.storage.writes)
        f.storage.failRead = false
        assertEquals(listOf(at(b, 0), at(c, 0)), f.record.homes())
    }

    @Test fun aFailedStepIsReportedWhileTheOthersStillRun() = directory { root ->
        val f = Removal(root, listOf(at(a, 0), at(b, 0)))
        f.storage.failWrite = true
        assertFalse(f.steps.remove(a, emptyList()))
        assertEquals(listOf(a), f.deletions[0].pending())
        assertTrue(f.shared.pending())
    }

    @Test fun theSharedChoiceIsTheDefault() {
        assertEquals(AbemaApprovalProfileChoice(own = false, moves = false, slot = 0u), ABEMA_SHARED_APPROVAL_PROFILE)
    }

    @Test fun slotsMatchTheManifestsProcessesAndKeepTheOriginalForSlotZero() {
        val pkg = "net.fstab.tachiai"
        assertEquals(":abema_approval_browser", AbemaApprovalSlots.process(0))
        assertEquals(AbemaApprovalBrowserPolicy.PROFILE_SUFFIX, AbemaApprovalSlots.dataSuffix(0))
        for (slot in 0 until AbemaApprovalSlots.COUNT) {
            assertEquals(slot, AbemaApprovalSlots.of(pkg + AbemaApprovalSlots.process(slot), pkg))
            assertEquals("slot-$slot", AbemaApprovalSlots.key(slot))
        }
        assertEquals(AbemaApprovalSlots.COUNT, (0 until AbemaApprovalSlots.COUNT).map(AbemaApprovalSlots::dataSuffix).toSet().size)
        assertEquals(AbemaApprovalSlots.COUNT, (0 until AbemaApprovalSlots.COUNT).map(AbemaApprovalSlots::service).toSet().size)
        assertEquals(AbemaApprovalSlots.COUNT, (0 until AbemaApprovalSlots.COUNT).map(AbemaApprovalSlots::activity).toSet().size)
        for (name in listOf(null, pkg, "$pkg:abema_approval_browser_${AbemaApprovalSlots.COUNT}", "other:abema_approval_browser"))
            assertNull(AbemaApprovalSlots.of(name, pkg))
        assertThrows(IllegalArgumentException::class.java) { AbemaApprovalSlots.process(AbemaApprovalSlots.COUNT) }
        assertThrows(IllegalArgumentException::class.java) { AbemaApprovalSlots.process(-1) }
    }
}
