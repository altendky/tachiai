package net.fstab.tachiai.feature.presentation

import android.content.ClipData
import android.content.ClipboardManager
import android.content.res.Configuration
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.PlayerView
import androidx.test.core.app.ActivityScenario
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.RootMatchers.isPlatformPopup
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

// UI contract only (#908): phone and tablet copy the Status panel's text; TV
// has no Copy button. No provider, storage or network.
@UnstableApi
@RunWith(AndroidJUnit4::class)
class NativePairViewerStatusCopyTest {
    private class Fixture(activity: ComponentActivity, television: Boolean) {
        val context = activity.createConfigurationContext(Configuration(activity.resources.configuration).apply {
            uiMode = uiMode and Configuration.UI_MODE_TYPE_MASK.inv() or
                if (television) Configuration.UI_MODE_TYPE_TELEVISION else Configuration.UI_MODE_TYPE_NORMAL
        })
        val viewer = NativePairViewer(context, PlayerView(context), PlayerView(context), "Alpha", "Beta", { null },
            {}, {}, {}, {}, {}, {}, {})
        init { activity.setContentView(viewer); viewer.open() }
        fun copyButtons() = descendants(viewer).filterIsInstance<Button>().filter {
            it.contentDescription == "Copy playback status"
        }
        fun details() = descendants(viewer).filterIsInstance<TextView>().single {
            it.contentDescription?.toString()?.startsWith("Playback status:") == true
        }
        fun note() = descendants(viewer).filterIsInstance<TextView>().single {
            it.text.startsWith("Requested offsets are not measured synchronization.")
        }
    }

    @Test fun phoneCopiesExactlyThePanelText() = withFixture(television = false) { scenario, fixture ->
        openStatus()
        scenario.onActivity { activity ->
            val clipboard = checkNotNull(activity.getSystemService(ClipboardManager::class.java))
            clipboard.setPrimaryClip(ClipData.newPlainText("", "before"))
            val copy = fixture.copyButtons().single()
            assertEquals("Copy", copy.text.toString())
            // It sits at the top of the panel's content, above the status text.
            val children = (copy.parent as ViewGroup).let { parent -> (0 until parent.childCount).map(parent::getChildAt) }
            assertTrue(children.indexOf(copy) < children.indexOf(fixture.details()))
            val shown = "${fixture.details().text}\n${fixture.note().text}"
            copy.performClick()
            assertEquals(shown, clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        }
    }

    @Test fun televisionShowsStatusWithoutCopy() = withFixture(television = true) { scenario, fixture ->
        openStatus()
        scenario.onActivity {
            assertTrue(fixture.details().isShown)
            assertTrue(fixture.copyButtons().isEmpty())
        }
    }

    private fun openStatus() {
        onView(withContentDescription("More")).perform(click())
        onView(withText("Playback status")).inRoot(isPlatformPopup()).perform(click())
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
    }

    private fun withFixture(television: Boolean, test: (ActivityScenario<ComponentActivity>, Fixture) -> Unit) {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            lateinit var fixture: Fixture
            scenario.onActivity { fixture = Fixture(it, television) }
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            try { test(scenario, fixture) } finally { scenario.onActivity { fixture.viewer.endSession() } }
        }
    }

    private companion object {
        fun descendants(view: View): List<View> = listOf(view) + if (view is ViewGroup)
            (0 until view.childCount).flatMap { descendants(view.getChildAt(it)) } else emptyList()
    }
}
