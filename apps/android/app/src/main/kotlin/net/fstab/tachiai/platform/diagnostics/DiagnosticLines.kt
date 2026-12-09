package net.fstab.tachiai.platform.diagnostics

import android.util.Log
import androidx.media3.common.Player
import java.util.concurrent.ConcurrentHashMap
import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.DiagnosticValue
import net.fstab.tachiai.core.diagnosticEventLine
import net.fstab.tachiai.core.diagnosticLine
import net.fstab.tachiai.core.ViewerDiagnostic
import net.fstab.tachiai.core.viewerDiagnosticLine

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

// A line led by a bare event name (#1320), `BROWSER_STALL lateMs=…`: the
// event is an enum's name or a name, written REDACTED when it is not closed.
internal fun diagnosticEventMessage(tag: DiagnosticTag, event: Any, fields: List<DiagnosticField>): String =
    diagnosticEventLine(tag, eventName(event), fields).removePrefix(tag.logTag).removePrefix(" ")

internal fun diagnosticEventMessage(tag: DiagnosticTag, event: Any, vararg entries: Pair<DiagnosticKey, Any?>): String =
    diagnosticEventMessage(tag, event, diagnosticFields(*entries))

internal fun logDiagnosticEvent(priority: Int, tag: DiagnosticTag, event: Any, fields: List<DiagnosticField>) {
    runCatching { Log.println(priority, tag.logTag, diagnosticEventMessage(tag, event, fields)) }
}

internal fun logDiagnosticEvent(priority: Int, tag: DiagnosticTag, event: Any, vararg entries: Pair<DiagnosticKey, Any?>) =
    logDiagnosticEvent(priority, tag, event, diagnosticFields(*entries))

// The viewer's line for an event, chosen by the core (#1380); never throws.
internal fun logViewerDiagnostic(diagnostic: ViewerDiagnostic) {
    runCatching {
        val tag = DiagnosticTag.VIEWER.logTag
        Log.d(tag, viewerDiagnosticLine(diagnostic).removePrefix(tag).removePrefix(" "))
    }
}

// A sealed value's variant as a closed name, `feedPrepared` for
// ViewerStatus.FeedPrepared, without the values it carries; null for null.
internal fun diagnosticVariant(value: Any?): String? =
    value?.let { it::class.simpleName?.replaceFirstChar(Char::lowercaseChar) ?: "" }

// Media3's playback state as a closed name rather than its number.
internal fun playerStateName(state: Int?): String? = when (state) {
    null -> null
    Player.STATE_IDLE -> "IDLE"
    Player.STATE_BUFFERING -> "BUFFERING"
    Player.STATE_READY -> "READY"
    Player.STATE_ENDED -> "ENDED"
    else -> "UNKNOWN"
}

// Media3's position discontinuity reason as a closed name rather than its number.
internal fun discontinuityReasonName(reason: Int): String = when (reason) {
    Player.DISCONTINUITY_REASON_AUTO_TRANSITION -> "AUTO_TRANSITION"
    Player.DISCONTINUITY_REASON_SEEK -> "SEEK"
    Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT -> "SEEK_ADJUSTMENT"
    Player.DISCONTINUITY_REASON_SKIP -> "SKIP"
    Player.DISCONTINUITY_REASON_REMOVE -> "REMOVE"
    Player.DISCONTINUITY_REASON_INTERNAL -> "INTERNAL"
    Player.DISCONTINUITY_REASON_SILENCE_SKIP -> "SILENCE_SKIP"
    else -> "OTHER"
}

private fun eventName(event: Any): String = when (event) {
    is Enum<*> -> event.name
    is String -> event
    else -> ""
}
