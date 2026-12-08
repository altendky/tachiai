package net.fstab.tachiai.provider.abema

// Test APK only. The metadata page is a fetch wrapper (#1300), so an opt-in
// observation reads its one discovery answer in the page as it arrives and
// returns the old closed projection, with its marker, in place of the
// operation's completion. The observation strips it back to "true"; the
// production page and Kotlin never see the marker.
internal object AbemaMetadataObservationHook {
    const val DECLARATION = "  const fetchChunk = 262144;"
    const val ANSWER = "if (replies.has(handle) && !stopped) { replies.set(handle, Object.freeze({ state: 'DONE', text, ...detail })); done(); }"
    const val COMPLETE = "replies.clear(); guest = undefined; state = fetchResults[operation];\n        return true;"

    // The page's bounded JSON reader before #1300, for these projections only:
    // since the account operations moved to the core (#1300) the page has none.
    val PARSER = """
        function parseBoundedJsonText(text, unicode = false, limits = { depth: 16, nodes: 4096, array: 1000 }) {
          let at = 0, nodes = 0;
          const whitespace = () => { while (at < text.length && /[\x20\t\r\n]/.test(text[at])) at++; };
          const string = () => {
            const match = /^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(text.slice(at));
            if (!match) throw new Error();
            at += match[0].length;
            const result = parse(match[0]);
            if (unicode) for (let index = 0; index < result.length; index++) {
              const code = result.charCodeAt(index);
              if (code >= 0xd800 && code <= 0xdbff) {
                const low = result.charCodeAt(++index);
                if (!(low >= 0xdc00 && low <= 0xdfff)) throw new Error();
              } else if (code >= 0xdc00 && code <= 0xdfff) throw new Error();
            }
            return result;
          };
          const value = depth => {
            whitespace();
            if (depth > limits.depth || ++nodes > limits.nodes) throw new Error();
            if (text[at] === '"') return string();
            if (text[at] === '{' || text[at] === '[') {
              const object = text[at++] === '{', end = object ? '}' : ']';
              const result = object ? Object.create(null) : [];
              whitespace();
              if (text[at] !== end) for (;;) {
                whitespace();
                let key;
                if (object) {
                  key = string(); whitespace();
                  if (Object.hasOwn(result, key) || text[at++] !== ':') throw new Error();
                } else if (result.length >= limits.array) throw new Error();
                const item = value(depth + 1);
                if (object) result[key] = item; else result.push(item);
                whitespace();
                if (text[at] !== ',') break;
                at++;
              }
              if (text[at++] !== end) throw new Error();
              return result;
            }
            const match = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(at));
            if (!match) throw new Error();
            at += match[0].length;
            const result = parse(match[0]);
            if (typeof result === 'number' && !Number.isFinite(result)) throw new Error();
            return result;
          };
          const reply = value(0); whitespace();
          if (at !== text.length) throw new Error();
          return reply;
        }
    """.trimIndent()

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
        return source.replace(DECLARATION, "$DECLARATION\n  let tachiaiTestProjection = null;\n$PARSER")
            .replace(ANSWER, "tachiaiTestProjection = (() => { try {\n$prelude\n$projection\n} catch { return {}; } })();\n$ANSWER")
            .replace(COMPLETE, "replies.clear(); guest = undefined; state = fetchResults[operation];\n" +
                "        return tachiaiTestProjection === null ? true : stringify(tachiaiTestProjection);")
    }
}
