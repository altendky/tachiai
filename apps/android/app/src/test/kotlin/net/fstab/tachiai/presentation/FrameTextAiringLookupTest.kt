package net.fstab.tachiai.presentation

import net.fstab.tachiai.provider.catalog.*
import org.junit.Assert.*
import org.junit.Test

// A live channel's airing programme for the glossary (#1752).
class FrameTextAiringLookupTest {
    private val epoch = 1_800_000_000_000L
    private val hour = 3_600_000L
    private val channel = listOf("ABEMA SPORTS", "sports-channel")
    private fun program(title: String, start: Long, end: Long) = CatalogScheduledProgram(title, start, end)
    private fun value(current: CatalogScheduledProgram?, next: CatalogScheduledProgram?) =
        CatalogResult.Value(CatalogAiring(current, next))
    private val failed = CatalogResult.Failure(CatalogFailure.TEMPORARY)
    private val sumo = program("大相撲LIVE 十一月場所", epoch, epoch + 2 * hour)
    private val soccer = program("サッカー ハイライト", epoch + 2 * hour, epoch + 3 * hour)
    private fun glossary(lookup: FrameTextAiringLookup) = frameTextGlossaryFor(lookup.names)

    @Test fun theAiringProgrammeChoosesTheGlossaryUntilItEnds() {
        val lookup = FrameTextAiringLookup(channel, epoch + hour)
        assertNull(glossary(lookup))
        val token = checkNotNull(lookup.begin(epoch + hour))
        // One lookup at a time.
        assertNull(lookup.begin(epoch + hour))
        assertTrue(lookup.complete(token, value(sumo, soccer), epoch + hour))
        assertSame(recognizedTextGlossary, glossary(lookup))
        // Looked up again only when the programme ends; the names stay until that answer.
        assertNull(lookup.begin(sumo.endEpochMs - 1))
        val next = checkNotNull(lookup.begin(sumo.endEpochMs))
        assertSame(recognizedTextGlossary, glossary(lookup))
        assertTrue(lookup.complete(next, value(soccer, null), sumo.endEpochMs))
        assertNull(glossary(lookup))
        assertNull(lookup.begin(soccer.endEpochMs - 1))
        assertNotNull(lookup.begin(soccer.endEpochMs))
    }

    @Test fun aStreamNamedForSumoNeedsNoLookup() {
        val lookup = FrameTextAiringLookup(listOf("大相撲LIVE", "abema-sumo"), epoch)
        assertSame(recognizedTextGlossary, glossary(lookup))
        assertNull(lookup.begin(epoch))
        assertNull(lookup.begin(epoch + 10 * hour))
    }

    @Test fun aFailedLookupKeepsWhatIsKnownAndNeverRetriesSooner() {
        // A first failure: the names alone decide, and the schedule is not asked again.
        val lookup = FrameTextAiringLookup(channel, epoch)
        assertTrue(lookup.complete(checkNotNull(lookup.begin(epoch)), failed, epoch))
        assertNull(glossary(lookup))
        assertNull(lookup.begin(epoch + 10 * hour))
        // A failure at a programme's end uses the next programme already known.
        val known = FrameTextAiringLookup(channel, epoch)
        val news = program("ニュース", epoch - hour, epoch + hour)
        val makuuchi = program("大相撲 幕内の取組", epoch + hour, epoch + 3 * hour)
        known.complete(checkNotNull(known.begin(epoch)), value(news, makuuchi), epoch)
        assertNull(glossary(known))
        assertTrue(known.complete(checkNotNull(known.begin(news.endEpochMs)), failed, news.endEpochMs))
        assertSame(recognizedTextGlossary, glossary(known))
        assertNull(known.begin(makuuchi.endEpochMs - 1))
        assertNotNull(known.begin(makuuchi.endEpochMs))
    }

    @Test fun aSupersededOrDuplicateResultIsDropped() {
        val lookup = FrameTextAiringLookup(channel, epoch + hour)
        val token = checkNotNull(lookup.begin(epoch + hour))
        assertFalse(lookup.complete(FrameTextAiringToken(), value(sumo, null), epoch + hour))
        assertNull(glossary(lookup))
        assertTrue(lookup.complete(token, value(null, null), epoch + hour))
        assertFalse(lookup.complete(token, value(sumo, null), epoch + hour))
        assertNull(glossary(lookup))
    }
}
