package net.fstab.tachiai.presentation

import kotlin.reflect.full.createType
import net.fstab.tachiai.core.ConformanceVectors
import net.fstab.tachiai.core.PickerSelection
import net.fstab.tachiai.core.PickerSelectionFailure
import net.fstab.tachiai.core.PickerStatus
import net.fstab.tachiai.feature.presentation.configuredSelectionMessage
import net.fstab.tachiai.feature.presentation.pickerStatusLines
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

// Android's English for the core's picker results, checked against each
// vector's `text` (conformance/picker) until the shared text catalog replaces
// the platforms' tables.
class PickerTextConformanceTest {
    private val renderers: Map<String, (Any?) -> String?> = mapOf(
        "picker_selection" to { value ->
            (value as PickerSelection).let { it as? PickerSelection.Failed }?.let { configuredSelectionMessage(it.reason.native()) }
        },
        "picker_status" to { value -> pickerStatusLines(value as PickerStatus).joinToString("\n").ifEmpty { null } },
    )
    private val types = mapOf(
        "picker_selection" to PickerSelection::class.createType(),
        "picker_status" to PickerStatus::class.createType(),
    )

    @Test fun `every picker result renders its pinned English`() {
        val failures = mutableListOf<String>()
        val checked = mutableSetOf<String>()
        for ((file, suite) in ConformanceVectors.suites()) {
            val function = suite.getString("function")
            val render = renderers[function] ?: continue
            checked += function
            val cases = suite.getJSONArray("cases")
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val where = "${file.name}: ${case.getString("name")}"
                if (!case.has("text")) { failures += "$where: no text"; continue }
                val expected = case.get("text").takeUnless { it == JSONObject.NULL } as String?
                val actual = render(ConformanceVectors.decode(case.opt("expected"), types.getValue(function)))
                if (actual != expected) failures += "$where: expected <$expected>, got <$actual>"
            }
        }
        assertEquals(renderers.keys, checked)
        assertEquals(emptyList<String>(), failures)
    }

    @Test fun `Android's reasons are the core's`() {
        assertEquals(PickerSelectionFailure.entries.map { it.name }, ConfiguredPrototypeSelectionFailure.entries.map { it.name })
    }
}
