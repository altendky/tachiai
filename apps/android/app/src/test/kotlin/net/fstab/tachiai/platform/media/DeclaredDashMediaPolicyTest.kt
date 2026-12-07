package net.fstab.tachiai.platform.media

import java.io.IOException
import java.net.URI
import net.fstab.tachiai.provider.abema.AbemaNewsMediaUriPolicy
import net.fstab.tachiai.provider.abema.abemaNewsCdnUriPolicy
import org.junit.Assert.*
import org.junit.Test

class DeclaredDashMediaPolicyTest {
    private val manifest = URI("https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd")
    private fun media(name: String) = URI("https://linear-abematv.akamaized.net/declared/news/$name")
    private fun policy() = DeclaredDashMediaPolicy(manifest) { abemaNewsCdnUriPolicy(it) == AbemaNewsMediaUriPolicy.ALLOWED }

    @Test fun admitsExactDeclaredFilesOutsideGuessedRootButNotNeighbours() {
        val policy = policy()
        assertTrue(policy.allows(manifest))
        assertFalse(policy.allows(media("init.mp4")))
        policy.publish(listOf(media("init.mp4"), media("123.m4s")))
        assertTrue(policy.allows(media("init.mp4")))
        assertTrue(policy.allows(media("123.m4s")))
        assertFalse(policy.allows(media("124.m4s")))
        assertFalse(policy.allows(URI(manifest.toString().replace("manifest", "other"))))
    }

    @Test fun refreshRetainsOnePriorSnapshotNotAnUnboundedUnion() {
        val policy = policy()
        policy.publish(listOf(media("1.m4s")))
        policy.publish(listOf(media("2.m4s")))
        assertTrue(policy.allows(media("1.m4s")))
        assertTrue(policy.allows(media("2.m4s")))
        policy.publish(listOf(media("3.m4s")))
        assertFalse(policy.allows(media("1.m4s")))
        assertTrue(policy.allows(media("2.m4s")))
        assertTrue(policy.allows(media("3.m4s")))
    }

    @Test fun invalidSnapshotCannotPartiallyPublishOrErasePriorValidState() {
        val policy = policy()
        policy.publish(listOf(media("safe.m4s")))
        for (bad in listOf("https://evil.invalid/init.mp4", "http://linear-abematv.akamaized.net/init.mp4",
            "${media("init.mp4")}?fixture=1", "${media("init.mp4")}#fixture",
            "https://user@linear-abematv.akamaized.net/init.mp4",
            "https://linear-abematv.akamaized.net:444/init.mp4",
            "https://linear-abematv.akamaized.net/../init.mp4",
            "https://linear-abematv.akamaized.net/%2e/init.mp4")) {
            assertThrows(IOException::class.java) { policy.publish(listOf(media("next.m4s"), URI(bad))) }
            assertTrue(policy.allows(media("safe.m4s")))
            assertFalse(policy.allows(media("next.m4s")))
        }
    }

    @Test fun closedPolicyIsTerminalAndDropsAllUrls() {
        val policy = policy()
        policy.publish(listOf(media("safe.m4s")))
        policy.close()
        assertFalse(policy.allows(manifest))
        assertFalse(policy.allows(media("safe.m4s")))
        assertThrows(IOException::class.java) { policy.publish(listOf(media("next.m4s"))) }
    }

    @Test fun snapshotSizeAndUriLengthAreBounded() {
        assertThrows(IOException::class.java) { policy().publish(emptyList()) }
        assertThrows(IOException::class.java) { policy().publish(List(DASH_ADMISSION.files + 1) { media("x.m4s") }) }
        assertThrows(IOException::class.java) { policy().publish(listOf(media("a".repeat(2049)))) }
    }

    // #1276: the core's limits admit 8 h of 2 s segments in five video
    // representations and one audio, each initialization file once.
    @Test fun longReplayWithinTheCoreLimitsIsAdmitted() {
        assertEquals(listOf(43_200, 172_812, 33_179_904), listOf(DASH_ADMISSION.segments, DASH_ADMISSION.files, DASH_ADMISSION.urlChars))
        val files = (0 until 6).flatMap { representation ->
            listOf(media("$representation/init.mp4")) + (1..14_400).map { media("$representation/$it.m4s") }
        }
        val policy = policy()
        policy.publish(files)
        assertTrue(policy.allows(media("5/14400.m4s")))
        assertTrue(policy.allows(media("0/init.mp4")))
        assertFalse(policy.allows(media("5/14401.m4s")))
    }

    @Test fun declaredFilesAndTheirUrlCharactersAreBoundedByTheCore() {
        val files = (1..DASH_ADMISSION.files).map { "https://linear-abematv.akamaized.net/declared/news/$it.m4s" }
        policy().publishDeclared(files)
        assertThrows(IOException::class.java) { policy().publishDeclared(files + "https://linear-abematv.akamaized.net/declared/news/0.m4s") }
        fun long(number: Int) = "https://linear-abematv.akamaized.net/declared/news/" + "a".repeat(1900) + "%05d.m4s".format(number)
        val within = DASH_ADMISSION.urlChars / long(0).length
        policy().publishDeclared((1..within).map(::long))
        assertThrows(IOException::class.java) { policy().publishDeclared((1..within + 1).map(::long)) }
    }

    // The core's document and load bounds (#1276), which the browser's
    // player reads too; conformance/feed/dash-manifest-limits.json states them.
    @Test fun manifestLimitsAreTheCores() {
        assertEquals(listOf(11_322_112, 181_004, 32, 64, 16, 64, 16, 64, 16, 7, 60), with(DASH_MANIFEST) {
            listOf(bytes, elements, depth, attributes, periods, representations, baseUrls, baseUrlElements, keyIds,
                staticLoads, liveLoadsPerMinute)
        })
    }

    @Test fun aReplayManifestLoadsAtMostTheCoresCount() {
        val loads = DashManifestLoads(dynamic = false)
        repeat(DASH_MANIFEST.staticLoads) { assertTrue(loads.admit()) }
        assertFalse(loads.admit())
    }

    @Test fun aLiveManifestRefreshesAtMostTheCoresRate() {
        var now = 1_000_000L
        val loads = DashManifestLoads(dynamic = true) { now }
        repeat(DASH_MANIFEST.liveLoadsPerMinute) { assertTrue(loads.admit()); now += 100 }
        assertFalse(loads.admit())
        // A minute after the first load, one more fits; refreshes continue for the session.
        now = 1_060_000L
        assertTrue(loads.admit())
        assertFalse(loads.admit())
        repeat(1_000) { now += 1_000; assertTrue(loads.admit()) }
    }

    @Test fun declaredSegmentWindowsAreFiniteAndOverflowSafe() {
        assertEquals(7L..9L, declaredDashSegmentNumbers(7, 3))
        assertTrue(declaredDashSegmentNumbers(0, 0).isEmpty())
        assertEquals(1L..14_400L, declaredDashSegmentNumbers(1, 14_400))
        assertEquals(DASH_ADMISSION.segments.toLong(), declaredDashSegmentNumbers(0, DASH_ADMISSION.segments.toLong()).count().toLong())
        for ((first, count) in listOf(-1L to 1L, 0L to -1L, 0L to DASH_ADMISSION.segments + 1L, Long.MAX_VALUE to 2L)) {
            assertThrows(IOException::class.java) { declaredDashSegmentNumbers(first, count) }
        }
    }
}
