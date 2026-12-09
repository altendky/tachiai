package net.fstab.tachiai.provider.abema

// Test APK only. The metadata page is a fetch wrapper (#1300), so an opt-in
// observation reads its one discovery answer in the page as it arrives and
// returns the old closed projection, with its marker, in place of the
// operation's completion. The observation strips it back to "true"; the
// production page and Kotlin never see the marker.
internal object AbemaMetadataObservationHook {
    const val DECLARATION = "  const fetchChunk = 262144;"
    const val ANSWER = "if (replies.has(handle) && !stopped) replies.set(handle, Object.freeze({ state: 'DONE', text }));"
    const val COMPLETE = "replies.clear(); guest = undefined; state = fetchResults[operation];\n        return true;"

    // The timetable rows as the page projected them before #1300: exact
    // identities, then the first 501 rows. A malformed answer gives no marker.
    val SCHEDULE = """
        const reply = parseBoundedJsonText(text, true, { depth: 24, nodes: 300000, array: 20000 });
        const tachiaiId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
        if (!reply || typeof reply !== 'object' || Array.isArray(reply) || !Array.isArray(reply.slots) ||
          !Array.isArray(reply.channels) || !Array.isArray(reply.availableDates)) throw new Error();
        const tachiaiIds = new Set();
        for (const item of reply.slots) {
          if (!item || typeof item !== 'object' || Array.isArray(item) || !tachiaiId(item.id) || !tachiaiId(item.channelId) ||
            tachiaiIds.has(item.id) || typeof item.title !== 'string') throw new Error();
          tachiaiIds.add(item.id);
        }
        const slots = reply.slots.slice(0, 501).map(item => Object.freeze({ id: item.id, channelId: item.channelId,
          title: item.title.trim() }));
    """.trimIndent()
    val SLOT = """
        const raw = parseBoundedJsonText(text, true);
        const value = raw?.slot;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !value || typeof value !== 'object' || Array.isArray(value))
          throw new Error();
    """.trimIndent()

    fun decorate(source: String, prelude: String, projection: String): String {
        for (anchor in listOf(DECLARATION, ANSWER, COMPLETE)) check(source.split(anchor).size == 2)
        return source.replace(DECLARATION, "$DECLARATION\n  let tachiaiTestProjection = null;")
            .replace(ANSWER, "tachiaiTestProjection = (() => { try {\n$prelude\n$projection\n} catch { return {}; } })();\n$ANSWER")
            .replace(COMPLETE, "replies.clear(); guest = undefined; state = fetchResults[operation];\n" +
                "        return tachiaiTestProjection === null ? true : stringify(tachiaiTestProjection);")
    }
}
