package net.fstab.tachiai.provider.twitch.catalog

import org.json.JSONArray
import org.json.JSONObject

// Device-test fixtures write Helix answers as maps; the core reads JSON bodies.
internal fun helixJson(value: Any?): String = when (value) {
    null -> "null"
    is Map<*, *> -> "{" + value.entries.joinToString(",") { (key, item) -> JSONObject.quote(key as String) + ":" + helixJson(item) } + "}"
    is List<*> -> "[" + value.joinToString(",") { helixJson(it) } + "]"
    is String -> JSONObject.quote(value)
    is Number, is Boolean -> value.toString()
    else -> JSONArray(listOf(value)).toString().removeSurrounding("[", "]")
}

internal fun helixResponse(status: Int, fields: Map<String, Any?>) = TwitchHelixResponse(status, helixJson(fields))

// A bounded diagnostic count of a body's `data` rows, or null when it has none.
internal fun helixRowCount(body: String): Int? =
    try { JSONObject(body).optJSONArray("data")?.length() } catch (_: Exception) { null }
