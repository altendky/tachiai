package net.fstab.tachiai.feature.presentation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class InitialSpikePresentationTest {
    @Test
    fun `single-pane ABEMA diagnostic preserves the supplied public resource`() {
        val url = "https://abema.tv/video/episode/394-72_s10_p176"
        val presentation = createAbemaDiagnosticPresentation(url)

        assertEquals(1, presentation.panes.size)
        assertEquals("abema", presentation.panes.single().providerId.value)
        assertEquals(url, presentation.panes.single().resource.value)
        assertTrue(presentation.panes.single().initiallyMuted)
    }

    @Test
    fun `single-pane ABEMA diagnostic rejects a non-playback route`() {
        assertThrows(IllegalArgumentException::class.java) {
            createAbemaDiagnosticPresentation("https://abema.tv/account")
        }
    }
}
