package net.fstab.tachiai.core

import java.util.Locale
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// The core's English through the Kotlin binding and this platform's renderer,
// against each vector's `text`. A suite's `text` names the function that
// renders its `expected` value, or that value's field named by `textOf`; null
// or a missing field has no text. Its further parameters are host text, given
// as `{parameter}` as the vectors write it.
class TextConformanceTest {
    // Times as tokens, the local day in UTC and a full stop before tenths.
    private object VectorFormats : TextFormats {
        private const val DAY_MS = 86_400_000L
        override fun time(epochMs: Long) = "{time:$epochMs}"
        override fun timeWithSeconds(epochMs: Long) = "{timeSeconds:$epochMs}"
        override fun weekday(epochMs: Long) = "{weekday:$epochMs}"
        override fun date(epochMs: Long) = "{date:$epochMs}"
        override fun dateTime(epochMs: Long) = "{dateTime:$epochMs}"
        override fun sameDay(epochMs: Long, nowEpochMs: Long) =
            Math.floorDiv(epochMs, DAY_MS) == Math.floorDiv(nowEpochMs, DAY_MS)
        override fun tenths(tenths: Long) = LocalTextFormats(locale = Locale.US).tenths(tenths)
    }

    // Lines join with a line break; no text is null.
    private fun english(value: Any?): String? = when (value) {
        null -> null
        is Text -> value.render(VectorFormats)
        is List<*> -> value.joinToString("\n") { (it as Text).render(VectorFormats) }.ifEmpty { null }
        else -> error("a text function returns Text, a list of Text or null, not $value")
    }

    @Test fun `every vector's text renders through the core`() {
        val functions = ConformanceVectors.exports().functions.associateBy { it.rust }
        val failures = mutableListOf<String>()
        var checked = 0
        for ((file, suite) in ConformanceVectors.suites()) {
            if (!suite.has("text")) continue
            val name = suite.getString("text")
            val function = ConformanceVectors.function(functions[name] ?: error("$name is not exported"))
            val field = suite.optString("textOf").takeIf { suite.has("textOf") }
            val cases = suite.getJSONArray("cases")
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val where = "${file.name}: ${case.getString("name")}"
                val expected = case.get("expected").let { value ->
                    if (field == null) value else (value as? JSONObject)?.opt(field)
                }
                val actual = try {
                    english(if (expected == null || expected == JSONObject.NULL) null else function.call(
                        ConformanceVectors.decode(expected, function.parameters.first().type),
                        *function.parameters.drop(1).map { "{${it.name}}" }.toTypedArray()))
                } catch (error: Exception) {
                    failures += "$where: $error"; continue
                }
                val text = case.get("text").takeUnless { it == JSONObject.NULL } as String?
                if (actual != text) failures += "$where: expected <$text>, got <$actual>"
                checked++
            }
        }
        assertTrue("only $checked text cases", checked > 400)
        assertEquals(emptyList<String>(), failures)
    }

    @Test fun `local formats follow the locale's decimal separator without grouping`() {
        assertEquals("1.3", LocalTextFormats(locale = Locale.US).tenths(13))
        assertEquals("1,3", LocalTextFormats(locale = Locale.GERMANY).tenths(13))
        assertEquals("1234,5", LocalTextFormats(locale = Locale.GERMANY).tenths(12_345))
        assertEquals("0.0", LocalTextFormats(locale = Locale.US).tenths(0))
    }
}
