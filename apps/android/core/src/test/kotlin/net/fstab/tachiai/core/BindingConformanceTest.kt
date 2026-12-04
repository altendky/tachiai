package net.fstab.tachiai.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// Host JVM tests load the actual Rust library through the generated bindings.
class BindingConformanceTest {
    @Test fun `every Rust export is reachable from Kotlin`() {
        val exports = ConformanceVectors.exports()
        assertTrue("exports.json lists no functions", exports.functions.isNotEmpty())
        val unreachable = exports.functions.mapNotNull { export ->
            runCatching { ConformanceVectors.function(export) }.exceptionOrNull()?.message
        } + exports.types.mapNotNull { type ->
            runCatching { ConformanceVectors.type(type) }.exceptionOrNull()?.let { "${type.name}: $it" }
        }
        assertEquals(emptyList<String>(), unreachable)
    }

    @Test fun `every conformance vector passes through the Kotlin binding`() {
        assertEquals(emptyList<String>(), ConformanceVectors.run())
    }
}
