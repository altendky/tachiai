package net.fstab.tachiai.platform.diagnostics

import android.util.Log
import java.util.concurrent.ConcurrentHashMap
import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.DiagnosticValue
import net.fstab.tachiai.core.diagnosticLine

// Structured diagnostic lines (#1316): the shared core's diagnosticLine (#1206)
// writes every field and redacts any value that is not a closed name, a
// bounded number or a flag. Logcat carries the tag apart from the message, so
// the message is the core's line after its tag.

// An enum's name, a name, a number or a flag; null leaves the field out, and
// any other value reaches the core as an empty name, which it redacts.
internal fun diagnosticFields(vararg entries: Pair<DiagnosticKey, Any?>): List<DiagnosticField> =
    entries.mapNotNull { (key, input) -> diagnosticValue(input)?.let { DiagnosticField(key, it) } }

private fun diagnosticValue(input: Any?): DiagnosticValue? = when (input) {
    null -> null
    is Boolean -> DiagnosticValue.Flag(input)
    is Int -> DiagnosticValue.Number(input.toLong())
    is Long -> DiagnosticValue.Number(input)
    is Enum<*> -> DiagnosticValue.Name(input.name)
    is String -> DiagnosticValue.Name(input)
    else -> DiagnosticValue.Name("")
}

private val tagNames = ConcurrentHashMap<DiagnosticTag, String>()

// The tag as logcat's tag: the core's line with no fields is the tag alone.
internal val DiagnosticTag.logTag: String get() = tagNames.getOrPut(this) { diagnosticLine(this, emptyList()) }

internal fun diagnosticMessage(tag: DiagnosticTag, fields: List<DiagnosticField>): String =
    diagnosticLine(tag, fields).removePrefix(tag.logTag).removePrefix(" ")

internal fun diagnosticMessage(tag: DiagnosticTag, vararg entries: Pair<DiagnosticKey, Any?>): String =
    diagnosticMessage(tag, diagnosticFields(*entries))

// Writes one line to logcat at priority (Log.INFO, Log.DEBUG, …); never throws.
internal fun logDiagnostic(priority: Int, tag: DiagnosticTag, fields: List<DiagnosticField>) {
    runCatching { Log.println(priority, tag.logTag, diagnosticMessage(tag, fields)) }
}

internal fun logDiagnostic(priority: Int, tag: DiagnosticTag, vararg entries: Pair<DiagnosticKey, Any?>) =
    logDiagnostic(priority, tag, diagnosticFields(*entries))
