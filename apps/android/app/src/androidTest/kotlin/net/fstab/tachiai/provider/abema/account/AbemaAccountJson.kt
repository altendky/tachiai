package net.fstab.tachiai.provider.abema.account

// The device observations' own strict reader. The app reads account JSON
// through the shared core (#991).
// Provider JSON is fully checked before projection, including ignored fields.
// Duplicate keys, relaxed syntax, invalid Unicode and trailing input are refused.
internal object AbemaAccountJson {
    fun objectValue(text: String, limit: Int): Map<String, Any?> {
        if (text.length > limit || text.toByteArray(Charsets.UTF_8).size > limit) accountRefused()
        val parser = Parser(text)
        val value = parser.value(0)
        parser.space()
        if (!parser.done() || value !is Map<*, *>) accountRefused()
        @Suppress("UNCHECKED_CAST") return value as Map<String, Any?>
    }
    private class Parser(private val text: String) {
        private var at = 0
        private var nodes = 0
        fun done() = at == text.length
        fun space() { while (text.getOrNull(at) in listOf(' ', '\t', '\r', '\n')) at++ }
        private fun take(c: Char) = (text.getOrNull(at) == c).also { if (it) at++ }
        fun value(depth: Int): Any? {
            if (depth > 16 || ++nodes > 4096) accountRefused()
            space()
            return when (text.getOrNull(at)) {
                '{' -> {
                    at++; space(); val result = linkedMapOf<String, Any?>()
                    if (!take('}')) while (true) {
                        space(); val key = string(); if (result.containsKey(key)) accountRefused()
                        space(); if (!take(':')) accountRefused(); result[key] = value(depth + 1); space()
                        if (take('}')) break; if (!take(',')) accountRefused()
                    }; result
                }
                '[' -> {
                    at++; space(); val result = arrayListOf<Any?>()
                    if (!take(']')) while (true) {
                        if (result.size >= 1000) accountRefused(); result.add(value(depth + 1)); space()
                        if (take(']')) break; if (!take(',')) accountRefused()
                    }; result
                }
                '"' -> string()
                't' -> literal("true", true)
                'f' -> literal("false", false)
                'n' -> literal("null", null)
                '-', in '0'..'9' -> {
                    val start = at; take('-')
                    if (!take('0')) { if (text.getOrNull(at) !in '1'..'9') accountRefused(); while (text.getOrNull(at) in '0'..'9') at++ }
                    if (take('.')) digits()
                    if (take('e') || take('E')) { if (!take('+')) take('-'); digits() }
                    val number = text.substring(start, at)
                    number.toLongOrNull() ?: number.toDoubleOrNull()?.takeIf { it.isFinite() } ?: accountRefused()
                }
                else -> accountRefused()
            }
        }
        private fun digits() { if (text.getOrNull(at) !in '0'..'9') accountRefused(); while (text.getOrNull(at) in '0'..'9') at++ }
        private fun literal(word: String, value: Any?): Any? { if (!text.startsWith(word, at)) accountRefused(); at += word.length; return value }
        private fun string(): String {
            if (!take('"')) accountRefused()
            val out = StringBuilder()
            while (at < text.length) {
                val c = text[at++]
                if (c == '"') {
                    var i = 0
                    while (i < out.length) {
                        val current = out[i++]
                        if (Character.isHighSurrogate(current)) { if (i == out.length || !Character.isLowSurrogate(out[i++])) accountRefused() }
                        else if (Character.isLowSurrogate(current)) accountRefused()
                    }; return out.toString()
                }
                if (c.code < 32) accountRefused()
                if (c != '\\') { out.append(c); continue }
                when (val escape = text.getOrNull(at++)) {
                    '"', '\\', '/' -> out.append(escape)
                    'b' -> out.append('\b'); 'f' -> out.append('\u000c'); 'n' -> out.append('\n'); 'r' -> out.append('\r'); 't' -> out.append('\t')
                    'u' -> { val hex = text.substring(at, minOf(at + 4, text.length)); if (hex.length != 4 || !hex.matches(Regex("[0-9A-Fa-f]{4}"))) accountRefused(); out.append(hex.toInt(16).toChar()); at += 4 }
                    else -> accountRefused()
                }
            }; accountRefused()
        }
    }
}
