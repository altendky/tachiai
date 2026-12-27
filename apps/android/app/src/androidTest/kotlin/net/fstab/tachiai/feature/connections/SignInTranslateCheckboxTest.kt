package net.fstab.tachiai.feature.connections

import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import androidx.activity.ComponentActivity
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import net.fstab.tachiai.feature.presentation.nativePageHeading
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

// The sign-in header's Translate checkbox (#1936).
@RunWith(AndroidJUnit4::class)
class SignInTranslateCheckboxTest {
    @Test fun translateFollowsTheTitleAndReportsOnlyTheUsersChoice() {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario -> scenario.onActivity { activity ->
            val choices = mutableListOf<Boolean>()
            val checkbox = SignInTranslateCheckbox(activity) { choices += it }
            val heading = nativePageHeading(activity, "Sign in to ABEMA", "Return to Tachiai") { }
            heading.addView(checkbox.view, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT))
            activity.setContentView(heading)
            fun dp(value: Int) = (value * activity.resources.displayMetrics.density).toInt()
            heading.measure(View.MeasureSpec.makeMeasureSpec(dp(360), View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
            heading.layout(0, 0, heading.measuredWidth, heading.measuredHeight)
            val title = heading.getChildAt(1)
            assertEquals("Translate", checkbox.view.text.toString())
            assertFalse(checkbox.view.isChecked)
            assertTrue(title.right <= checkbox.view.left)
            assertTrue(checkbox.view.right <= heading.width)
            assertTrue(checkbox.view.height >= dp(48))
            // The stored state shows without counting as a choice.
            checkbox.setStored(true)
            assertTrue(checkbox.view.isChecked)
            assertTrue(choices.isEmpty())
            assertTrue(checkbox.view.performClick())
            assertFalse(checkbox.view.isChecked)
            assertEquals(listOf(false), choices)
        } }
    }
}
