package net.fstab.tachiai.model

import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Differential run of the shared model's conformance vectors
 * (`conformance/model/`) against Android's existing Kotlin implementations,
 * the rules the shared core replaces (#991 phase 2, core-data-model.md
 * "Differential runs"). Nothing here calls the Rust bindings.
 *
 * Each covered suite has an adapter in [ModelDifferentialAdapters] that feeds a
 * case's input to the legacy function and projects both the legacy outcome
 * and the vector's expected value to one comparable shape (exact where the
 * legacy code produces the same information, otherwise accepted/refused plus
 * the fields both sides know). Every disagreement must be listed in
 * `differential-register.tsv` beside this class with its reason; the test
 * fails when the actual set differs from the register in either direction,
 * so new drift and resolved drift both surface. The full comparison is
 * written to `build/reports/model-differential.tsv`.
 */
class ModelDifferentialTest {
    private class Disagreement(val suite: String, val case: String, val detail: String) {
        val key get() = "$suite\t$case"
    }

    @Test fun `legacy Android rules agree with the model except for the registered drift`() {
        val root = File(checkNotNull(System.getProperty("tachiai.conformance.model")) {
            "System property tachiai.conformance.model is set by :app's test task"
        })
        val files = root.walkTopDown().filter { it.isFile && it.extension == "json" }.sorted().toList()
        check(files.isNotEmpty()) { "No model vectors under $root" }
        val adapters = ModelDifferentialAdapters.all
        val disagreements = mutableListOf<Disagreement>()
        val covered = sortedMapOf<String, String>()
        val skipped = sortedSetOf<String>()
        for (file in files) {
            val suite = file.relativeTo(root).invariantSeparatorsPath
            val adapter = adapters[suite]
            if (adapter == null) { skipped += suite; continue }
            val cases = JSONObject(file.readText()).getJSONArray("cases")
            var compared = 0; var notApplicable = 0
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val name = case.getString("name")
                val expected = norm(case.opt("expected"))
                val outcome = try { adapter(case.getJSONObject("input"), expected) }
                catch (_: NotApplicable) { notApplicable++; continue }
                catch (error: Throwable) { Compared("adapter threw ${error.javaClass.simpleName}", expected) }
                compared++
                if (outcome.actual != outcome.expected) {
                    disagreements += Disagreement(suite, name, "legacy ${outcome.actual} model ${outcome.expected}")
                }
            }
            covered[suite] = "$compared compared, $notApplicable not applicable"
        }
        val registerText = checkNotNull(javaClass.getResource("differential-register.tsv")) { "differential-register.tsv is missing" }
            .readText()
        val register = registerText.lineSequence().filter { it.isNotBlank() && !it.startsWith("#") }.associate { line ->
            val fields = line.split('\t')
            check(fields.size == 3 && fields[2].isNotBlank()) { "Register lines are suite<TAB>case<TAB>reason: $line" }
            "${fields[0]}\t${fields[1]}" to fields[2]
        }
        val report = File("build/reports/model-differential.tsv")
        report.parentFile.mkdirs()
        report.writeText(buildString {
            appendLine("# Covered suites"); covered.forEach { (suite, counts) -> appendLine("$suite\t$counts") }
            appendLine("# Skipped suites (no legacy Android equivalent)"); skipped.forEach(::appendLine)
            appendLine("# Disagreements"); disagreements.forEach { appendLine("${it.key}\t${register[it.key] ?: "UNREGISTERED"}\t${it.detail}") }
        })
        val actual = disagreements.map { it.key }.toSortedSet()
        assertEquals("Duplicate case names", disagreements.size, actual.size)
        val unregistered = disagreements.filter { it.key !in register }.map { "${it.key}: ${it.detail}" }
        val resolved = register.keys.filter { it !in actual }
        assertTrue("Unregistered disagreements (see ${report.absolutePath}):\n" + unregistered.joinToString("\n"), unregistered.isEmpty())
        assertTrue("Registered disagreements that no longer occur:\n" + resolved.joinToString("\n"), resolved.isEmpty())
    }
}

internal class NotApplicable : Exception()
internal class Compared(val actual: Any?, val expected: Any?)

/** JSON values as plain Kotlin values with every integer as Long, for comparison. */
internal fun norm(value: Any?): Any? = when (value) {
    null, JSONObject.NULL -> null
    is JSONObject -> value.keys().asSequence().toList().associateWith { norm(value.get(it)) }
    is JSONArray -> (0 until value.length()).map { norm(value.get(it)) }
    is Int, is Long, is Short, is Byte -> (value as Number).toLong()
    is java.math.BigInteger -> value.toLong()
    is java.math.BigDecimal -> value.toDouble()
    is Float -> value.toDouble()
    is Map<*, *> -> value.entries.associate { (key, item) -> key as String to norm(item) }
    is List<*> -> value.map(::norm)
    else -> value
}
