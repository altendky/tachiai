# Shared text catalog

Status: **design proposal** for Phase 4 of
[#991](https://github.com/altendky/tachiai/issues/991). Nothing here is
implemented. The questions this proposal raises (**Q1**–**Q8**) are listed
under [open questions](#open-questions); recommendations that depend on them
cite them.

Phase 4 puts every user-visible English string in one data file and generates
it for each platform: Android resources, a TypeScript module for the web page
and Electron's main process, and later Swift. It carries out principle 5
of #991: the core returns a reason plus data, never English, and text comes from
one shared catalog while local time and number formatting stays native. It
replaces the per-platform English tables that render the core's structured
messages, and the tests that compare web text against Kotlin source.

The rules are Android's. Where the platforms' English disagrees today, the
shared text is Android's (principle 8). Moving text into the catalog changes
no approval rule: a wording change, or a text that differs between
implementations, still needs the user's approval
([common UX](../../../AGENTS.md#common-ux-across-implementations)).

This page builds on the [shared Rust core](shared-rust-core.md), whose
conformance vectors already pin English in `text`, and follows the
[core data model](core-data-model.md) and the
[route ownership engine](core-route-ownership.md) designs.

## Citations

Line numbers refer to `ad3a19b242784d6820d1548900a4a4a5d585fcf5` (`main` when
this was written). Paths are abbreviated:

| Prefix | Path |
| --- | --- |
| `A/` | `apps/android/app/src/main/kotlin/net/fstab/tachiai/` |
| `AT/` | `apps/android/app/src/test/kotlin/net/fstab/tachiai/` |
| `W/` | `apps/web/src/` |
| `WT/` | `apps/web/tests/` |
| `D/` | `apps/desktop/src/` |
| `DT/` | `apps/desktop/tests/` |

Counts marked *heuristic* come from regular-expression searches of string
literals (a capitalized word followed by more text, excluding lines that throw,
check, assert or log). They include some diagnostic labels and miss some short
labels, so they are estimates of size, not inventories.

## Scope

In scope:

- the catalog's format, location, keys, placeholders and plurals;
- how the core's structured messages turn into catalog text;
- generation for Android, the web page, Electron's main process and later Swift;
- what formatting stays native;
- verification: catalog checks, text vectors through the catalog on each
  platform, retiring the tests that read Kotlin source, and key usage;
- migration engine by engine, then the remaining user interface;
- how the catalog makes text differences visible for approval.

Out of scope:

- translation. The catalog is designed so a second language could be added
  later (**Q4**), but this phase ships English only and adds no locale;
- developer-only text: the `debug` variant's experiments
  (`apps/android/app/src/debug/res/values/strings.xml`, 57 strings), the
  `diagnostic` and `inspect` variants' names, `A/feature/diagnostic/`, and the
  web's proof pages (`W/*-proof*.ts`, `W/twitch-pair-proof-entry.ts`);
- exception messages, log lines and diagnostic `toString` output, which are
  not user-visible text;
- provider text (titles, descriptions, schedules) and route or provider names
  the user typed. These are data inserted into catalog text, never catalog
  entries;
- `scripts/failure-diagnostics.py`, which reads enum *names* from
  `A/presentation/PrototypeFeedFailure.kt` and strips their string literals.
  It checks a diagnostic vocabulary, not text.

## Decisions at a glance

| # | Topic | Recommendation | Basis |
| --- | --- | --- | --- |
| T1 | Format | TOML, one file per language: `packages/text/en.toml` | Comments, multi-line strings, readable diffs; see [format](#format) |
| T2 | Keys | Dotted camelCase segments matching the core's serde names, for example `feed.failure.loginMissing` | One spelling from Rust to TypeScript; mechanical Android names |
| T3 | Placeholders | Named and typed, `{route}`; types declared per entry | Generated code checks names and types at compile time |
| T4 | Plurals | Supported by the format (`one`/`other`), unused at first | No current English string varies by count |
| T5 | Structured messages | The core returns a `Text` value (catalog keys plus typed arguments); each platform has one generic renderer | Composition is defined once; Swift needs no hand-ported renderers (**Q1**) |
| T6 | Android | Generated string resources with `{name}` placeholders, plus a generated key map, in the `:core` library | Resources for localization tooling and Compose/Views; shrink-safe references |
| T7 | Web and desktop | A generated ES module for the page and a CommonJS module for Electron main | Same shape as the core's wasm modules |
| T8 | Generator | A Rust crate, `tachiai-text`, run by the existing core build scripts and the core's `build.rs` | No new toolchain: every build already runs Cargo |
| T9 | Generated files | Built into ignored `build/core/text/`, not committed | Precedent of `build/core/`; the catalog diff is the one review surface (**Q5**) |
| T10 | Native formatting | Times, weekdays, the local-day test and decimal separators stay native; counts and codes are ASCII digits | Principle 5; behaviour-identical in English |
| T11 | Vectors | Keep `text` in vectors; every platform renders it through the catalog; Rust checks it too | One oracle for English on every platform |
| T12 | Platform-specific text | Separate keys restricted to platforms or families, each naming an approved UX variation | Approvals stay explicit and visible |
| T13 | Migration | Feed, routes, timing, picker, accounts, catalog paging, then the remaining UI in screen order; each step identical | #991 phase order; vectors and UI tests as oracles |

## Current state

### Android

Android keeps almost all its English in Kotlin string literals.

| Where | Count | Notes |
| --- | --- | --- |
| `apps/android/app/src/main/res/values/strings.xml` | 5 strings | `app_name` and four sign-in popup strings, used by `A/platform/web/RestrictedBrowserPopupHost.kt` |
| Variant resources | 57 (`debug`), 1 (`diagnostic`), 1 (`inspect`) | Developer experiments and per-variant app names; out of scope |
| Kotlin literals in `A/`, excluding `feature/diagnostic` | about 910 distinct sentences and labels (*heuristic*), plus about 25 one-word labels such as `Text("Cancel")` and `Button("Retry")` | Largest files: `feature/presentation/NativePairViewer.kt`, `platform/media/NativeMixedPair.kt`, `feature/connections/StreamManagementScreen.kt`, `feature/presentation/PrototypeActivity.kt`, `feature/connections/ProvidersScreen.kt` |
| `res/layout` | 0 `android:text` attributes | Views set their text from Kotlin |

The tables that render the core's structured messages are Kotlin:

- feed: `A/presentation/PrototypeFeedFailure.kt:16` (`PrototypeFailureReason`,
  one message per core reason), `A/presentation/FeedRecovery.kt:7` (action
  labels) and `A/presentation/FeedCore.kt:91-143` (failure and waiting lines);
- routes: `A/platform/network/AndroidProviderRouteStartup.kt:36`
  (`providerStartupStatus`) and `A/presentation/FeedRouteRecovery.kt:111-134`;
- timing: `A/presentation/ViewerTransport.kt`, `A/presentation/ReplayPositions.kt`,
  `A/platform/media/TimingCore.kt` and `A/presentation/PairOffsetSession.kt`;
- picker: `A/feature/presentation/PrototypeSourcePicker.kt:304-319`
  (`configuredSelectionMessage`, `pickerStatusLines`).

Lint's text checks are suppressed where English is set directly, with the
note "Preliminary English UX; localization is deferred"
(`A/feature/presentation/PrototypeActivity.kt:228`; also `NativePairViewer.kt:102`).
There are no `values-*` language folders and no plurals resources. The
JVM unit tests do not use Robolectric (`apps/android/app/build.gradle.kts:181`
only sets `isReturnDefaultValues`), so today's text functions are plain
Kotlin that JVM tests call without a `Context`.

### Web and desktop

| Where | Count | Notes |
| --- | --- | --- |
| `W/*.ts` | about 530 distinct sentences and labels (*heuristic*) | Largest: `app-main.ts` (picker, providers, help), `feed-text.ts`, `shared-viewer.ts`, `app-discovery.ts`, `pair-offset.ts`, `app-route-settings.ts`, `viewer-status.ts`, `timing-text.ts` |
| `apps/web/app.html` | 28 distinct text nodes and 18 `aria-label` values | Screen titles, viewer controls, Audio and Timing panels |
| `D/*.ts` (Electron main) | about 14 (*heuristic*) | ABEMA sign-in window (`D/abema-account-policy.ts:294-306`, `APPROVAL_TEXT`), error dialogs |

The engine tables are hand copies of Android's English:
`W/feed-text.ts` (`FEED_FAILURE_TEXT` at line 10 with 36 reasons,
`FEED_RECOVERY_LABEL` at 51, the failure and waiting lines at 86-136),
`W/app-route-text.ts` (startup status, status line and pane notice) and
`W/timing-text.ts` (transport, skip refusals, resume and Mark lines). The web
picker keeps its own rules and its own copy of Android's messages
(`W/app-main.ts:49-58`). Other screens copy Android's text with comments naming
the Kotlin file, for example `W/app-route-settings.ts:7`,
`W/app-abema-account-desktop.ts:157` and `W/pair-offset.ts:424`.

Electron main compiles selected web files as `#shared/*`
(`apps/desktop/tsconfig.shared.json`) and loads the core's CommonJS wasm
module from `build/core/node`.

### Conformance text vectors

A text-bearing case gives the exact English as `text`
([shared Rust core](shared-rust-core.md#conformance-vectors)). Times are
tokens (`{time:N}`, `{timeSeconds:N}`, `{weekday:N}`), "another local day"
compares UTC days, and `{title}` and `{reason}` stand for host-supplied text.

| Engine | Suites with `text` | Text cases | Other cases |
| --- | --- | --- | --- |
| Feed | `failure-message`, `recovery-action`, `waiting-message`, `waiting-remaining` | 158 | 573 |
| Routes | `pane-notice`, `startup-status`, `status-line` | 29 | 380 |
| Timing | 12 suites, from `transport/playback-clock` to `pair-offset/pair-offset-session-view` | 131 | 1,290 |
| Picker | `selection`, `status` | 153 | 53 |
| Account schedules | none | 0 | 307 |
| Catalog paging | none | 0 | 63 |

In all, 471 cases in 21 suites pin English. The account schedules and catalog
paging engines return no messages, so their visible text (account status
lines, Find streams feedback) is not pinned by vectors today.

The Rust runner only checks that `text` is a string or `null`
(`packages/core/tests/conformance.rs:385-395`). Each platform renders the
vectors with its own table:

| Platform | Test | Suites rendered |
| --- | --- | --- |
| Android | `AT/presentation/FeedTextConformanceTest.kt` | Feed |
| Android | `AT/presentation/RouteTextConformanceTest.kt` | Routes |
| Android | `AT/presentation/TimingTextConformanceTest.kt` | Timing |
| Android | `AT/presentation/PickerTextConformanceTest.kt` | Picker |
| Web | `WT/app-feed-states.spec.ts` | Feed |
| Web | `WT/app-transport.spec.ts` | Timing, except building delay, the oldest-resume notice and the pair offset session, which the web does not take from the core yet |

`packages/core-web/tests/text-vectors.mjs:9` lists the 16 text functions by
hand; it omits the route and picker functions. The web's route text
(`W/app-route-text.ts`) is not checked against `conformance/routes`, only
through UI specs.

### Tests that compare text across platforms

One test still reads Kotlin source:
`DT/abema-account.test.mjs:571-574`, "the sign-in window's texts are Android's,
verbatim", which reads `A/feature/connections/AbemaApprovalBrowserActivity.kt`
and `AbemaApprovalBrowserRuntime.kt` and checks that each of the 11
`APPROVAL_TEXT` values appears there as a quoted literal. The feed equivalent
was replaced by the vector test in `WT/app-feed-states.spec.ts` when the web
adopted the core's feed engine (#991 comment of 2026-12-03).

Many UI tests also assert English directly (*heuristic*): about 880
Playwright text matchers in `apps/web/tests`, 37 in `apps/desktop/tests`,
about 680 `onNodeWithText`/`onNodeWithContentDescription` calls in Android's
`androidTest`, and about 300 English `assertEquals` in 97 Android unit-test
files. They are not cross-platform checks, but they pin today's English and
serve as oracles during migration.

### Differences found while surveying

These are recorded for the migration, not settled here.

1. **Picker messages.** The web has 7 of Android's 9 selection messages; it
   lacks "A selected provider instance was removed…" and "A selected item does
   not belong to its provider…" (`W/app-main.ts:51-58` against
   `A/feature/presentation/PrototypeSourcePicker.kt:304-313`). The web picker's
   switch to the core settles this.
2. **Mark estimate decimal.** Android formats the estimate with
   `String.format(Locale.getDefault(), "%.1f")`
   (`A/platform/media/TimingCore.kt:114`), so a comma locale shows "1,3". The
   web always writes "1.3" (`W/timing-text.ts:107`). They agree in English.
3. **Apostrophes and punctuation.** Product text mixes straight and
   typographic apostrophes, sometimes on one screen: "isn't" in the feed
   reasons, "Twitch’s" and "instance’s" in provider help (`W/app-main.ts`
   around line 61). Both platforms carry the same mix. Migration keeps each
   string exactly (**Q3**).
4. **Web route text has no vector test** (above).

## Format

### Location

`packages/text/` holds the catalog and its tooling:

```text
packages/text/
  en.toml              the catalog: every user-visible English string
  Cargo.toml           tachiai-text: parser, checks, emitters, reference renderer
  src/
    lib.rs             Catalog, Entry, ArgType; parse and validate
    check.rs           catalog rules and key usage
    emit/{android,kotlin,typescript,rust,json,swift}.rs
    render.rs          reference renderer for Rust tests
  src/bin/text-catalog.rs   CLI used by build scripts and CI
```

It sits beside the core packages because the core's `build.rs` and its
conformance runner use the crate, and because Rust is already required by every
platform build. A top-level `text/` folder would work as well (**Q7**).

### Entries

```toml
# Feed failures (#991 phase 3). One entry per FeedFailureReason.

[feed.failure.loginMissing]
text = "No saved Twitch login is available. Connect in Providers → Twitch."

[feed.failure.routeFailedNamed]
text = "The route {route} could not be prepared."
args = { route = "text" }
note = "A feed whose imported route could not be prepared. {route} is the user's route name."

[feed.failure.httpStatus]
text = "HTTP {status}."
args = { status = "code" }
note = "Appended to a failure line. {status} is an HTTP status number."

[feed.waiting.startsAt]
text = "Not live yet. Starts {moment} (in {remaining})."
args = { moment = "moment", remaining = "text" }

[picker.watch]
text = "Watch"
note = "Button that opens the viewer for the chosen A/B feeds."

[settings.updates.check]
text = "Check for updates"
platforms = ["desktop"]
variation = "UX-015"
```

- `text` is required: the exact English, including punctuation, typographic
  characters and line breaks (`\n` in TOML strings).
- `args` declares each placeholder's name and [type](#placeholders). Every
  declared argument must appear in `text` and every placeholder must be
  declared.
- `note` gives context for reviewers and, later, translators. It is required
  for entries with arguments and for one-word labels, whose meaning is
  ambiguous out of context.
- `platforms` (`android`, `web`, `desktop`, later `ios`) or `families`
  (`phone`, `tv`, `desktop`) restrict an entry. Either requires `variation`,
  the ID of a row in the [UX variation register](ux-variations.md). Unrestricted
  entries are shared by every implementation.
- `plural` replaces `text` for count-dependent wording (below).

TOML gives comments and section headings for grouping, multi-line strings for
the long help texts, duplicate-key errors from the parser, and diffs that show
one changed line per changed string. The repository already validates TOML in
pre-commit (`check-toml`).

Alternatives considered:

| Format | Why not |
| --- | --- |
| JSON | No comments or notes beside entries; every quote and line break escaped; noisier diffs. Its one advantage, no new parser, is small: `toml` is a pinned build-time dependency of `tachiai-text` only |
| Android `strings.xml` as the source | Android-centred, XML escaping rules (apostrophes, `@`, `?`, `%`), no typed placeholders; the web would need an XML reader |
| Fluent (`.ftl`) or ICU MessageFormat | Expressive selectors, but Android resources and Apple String Catalogs cannot hold them, so each platform would need a runtime library. The selection they offer is done by the core instead ([T5](#structured-messages)) |
| XLIFF | A translation interchange format: verbose for authoring, and can be exported from TOML if translation ever starts |

### Keys

A key is two or more dot-separated segments, each lowerCamelCase ASCII
(`[a-z][A-Za-z0-9]*`). The first segment is the area: an engine (`feed`,
`routes`, `timing`, `picker`, `accounts`, `catalog`), a screen (`providers`,
`streams`, `viewer`, `settings`, `licenses`) or `common` for shared labels
and joiners. For engine messages the remaining segments follow the core's
serde spelling of the variant, so `FeedFailureReason::LoginMissing` (serialized
`loginMissing`) is `feed.failure.loginMissing`, and a test can check that every
variant has an entry.

Generated names are mechanical: Android `feed_failure_login_missing`,
TypeScript and Kotlin `feedFailureLoginMissing`, Rust
`FEED_FAILURE_LOGIN_MISSING`. The generator refuses two keys that map to the
same name on any platform.

A key names a meaning, not a wording. Changing the English of an entry keeps
its key; using the same words for two meanings uses two keys.

### Placeholders

Placeholders are `{name}`; `{{` and `}}` write literal braces. Each has a
type, which decides how the renderer turns the value into text:

| Type | Value | Rendered as |
| --- | --- | --- |
| `text` | Plain text from data (route, provider and program names, titles) or a nested catalog text | Inserted as is; a nested text is rendered first |
| `count` | Integer quantity | ASCII digits, no grouping (`Trying 2 of 3`) |
| `code` | Identifying number (HTTP status, player error code) | ASCII digits, never localized |
| `time` | Epoch milliseconds | Native short local time |
| `timeSeconds` | Epoch milliseconds | Native local time with seconds |
| `weekday` | Epoch milliseconds | Native short weekday |
| `moment` | Epoch milliseconds and "now" | `common.moment.sameDay` ("at {time}") or `common.moment.otherDay` ("{weekday} {time}"), chosen by the native local-day test |
| `clock` | Hours, minutes and seconds of a playback position | `h:mm:ss`, or `m:ss` under an hour, ASCII digits |
| `tenths` | Signed tenths of a unit, already rounded by the core | Native decimal with one fraction digit, no sign |
| `list` | Several values of one type | Joined with `common.join.list` (", ") |

`count` and `code` stay ASCII digits because that is what both platforms show
today, so the migration is identical; whether counts should follow the
device's digits belongs with translation (**Q4**). `tenths` follows Android's
native decimal ([below](#formatting-that-stays-native)).

### Plurals and selection

No current English string varies by count: the product writes "Trying 2 of 3",
"5 s", "2 h 5 min" (*heuristic search; none found*). The format still reserves
plurals so a later string does not force a format change:

```toml
[streams.selected]
plural = { one = "{count} stream selected", other = "{count} streams selected" }
args = { count = "count" }
```

The categories are CLDR's; English needs `one` and `other`. Android emits
`<plurals>`, TypeScript selects with `Intl.PluralRules`, Swift with String
Catalog variations. Nothing uses it until a string needs it.

There is no general select syntax. Which sentence applies (named feed or
not, same day or not) is a decision, and decisions are the core's
([T5](#structured-messages)). Each variant is its own key.

## Structured messages

### Recommendation: the core composes, platforms render generically

Today the core returns structured messages (`FeedFailureMessage`,
`RouteNotice`, `SkipRefusal`, …) and each platform renders them with its own
code: which sentence, which optional parts, separators, nested durations and
lists. That rendering code is hand-ported twice (`A/presentation/FeedCore.kt`
and `W/feed-text.ts` are line-for-line equivalents) and would be ported a third
time for Swift.

Recommended (**Q1**): for each structured message type the core exports a
text function, for example `feed_failure_text(message) -> Text`, that returns
which catalog entries to show and with which arguments. The core still contains
no English; it contains keys. Each platform has one generic renderer, about a
hundred lines, that turns any `Text` into a string with the catalog and the
native formatters. The structured messages stay: hosts still use them for
decisions, actions and tests, and the vectors keep pinning them.

`Text` in canonical JSON, for a failure with an HTTP status and a check time:

```json
{
  "parts": [
    { "key": "feed.failure.networkFailed", "args": [] },
    { "key": "common.join.sentence", "args": [] },
    { "key": "feed.failure.httpStatus", "args": [{ "name": "status", "value": { "kind": "code", "value": 503 } }] },
    { "key": "common.join.line", "args": [] },
    { "key": "feed.failure.checkedAt", "args": [{ "name": "time", "value": { "kind": "timeSeconds", "epochMs": 1763690400000 } }] }
  ]
}
```

rendered as "A playback network request failed. Check your connection. HTTP
503.\nLast checked at {timeSeconds:1763690400000}." under the vectors' token
clock.

- **Separators are entries.** `common.join.sentence` (" "), `common.join.line`
  ("\n") and `common.join.list` (", ") are catalog text, because another
  language may join sentences differently.
- **Arguments are typed values** from the [placeholder table](#placeholders),
  tagged by `kind`. A `text` value is either plain data or one nested text
  whose own arguments are plain values. One level of nesting covers every
  current message: "System network" inside a route sentence, "2 h 5 min" inside
  "Starts … (in …)", "A at 2:14:05" inside "Resumed …". The shape avoids
  recursive types, so it does not depend on whether UniFFI and tsify accept
  them (*not checked*); the exact Rust types are settled in step 1.
- **Keys are checked at compile time in Rust.** The core's `build.rs` runs
  `tachiai-text` to generate a module with one constructor per entry, taking
  that entry's arguments by name and type. A key the catalog lacks, or a wrong
  argument, does not compile.
- **Host-supplied text** enters as arguments. The waiting line's program title
  is passed to `feed_waiting_text` as plain text (titles are provider metadata,
  not secrets). A pair offset message the host wrote itself (`HostReason`,
  `{reason}` in vectors) becomes a catalog key the host owns, passed in as a
  nested text.

### Alternative: catalog-backed platform renderers

Each platform keeps its message-specific renderers and replaces literals with
catalog lookups. This is the smaller first change, needs no new core exports
and adds nothing to the WebAssembly module. It keeps two (later three) copies
of the composition rules, kept equal only by the vectors. That is the drift
that #991 exists to remove.

A middle path is possible: platform renderers first, the core's `Text` later.
It costs a second migration of every engine; the recommendation is to go
straight to `Text`.

The cost of `Text` is size: each text function and the `Text` type add serde
code to the WebAssembly module, which already grew from 675,836 to 1,548,099
bytes with the route engine ([shared Rust core](shared-rust-core.md#route-ownership)).
`Text` is one small type shared by every function, so the growth is expected
to be modest (*guess; measure in step 1*).

### Rejected: the core renders English

The core could embed the catalog and return strings. That keeps English out of
Android resources (no localization tooling, no per-app language), puts English
into the Android native library and the WebAssembly module, and needs native
time formatting as callbacks into the core. Principle 5 asks for a catalog
generated per platform.

### UI-only strings

Labels, headings, help and status lines that no engine decides are referenced
directly from platform code through the generated accessors (below). They
share the same catalog, keys and checks. A screen whose text depends on a
decision in the core uses a text function instead.

## Generation

### Outputs

| Output | Path under `build/core/text/` | Consumer |
| --- | --- | --- |
| Android resources | `android/res/values/text_catalog.xml` | `:core` library, through `variant.sources.res` |
| Android key map and renderer types | `android/kotlin/net/fstab/tachiai/core/text/TextCatalog.kt` | `:core`, through `variant.sources.kotlin` |
| Web module | `web/text_catalog.js`, `web/text_catalog.d.ts` | The page (Vite), as it imports `build/core/web` |
| Node module | `node/text_catalog.js`, `node/text_catalog.d.ts` | Electron main, packaged like `build/core/node` |
| Canonical JSON | `catalog.json` | Rust reference renderer, JVM tests, Node tests |
| Rust keys | Cargo `OUT_DIR` (from `packages/core/build.rs`) | `tachiai-core` |
| Swift (later) | `swift/Localizable.xcstrings`, `swift/TextCatalog.swift` | The Apple apps |

### Where it runs

The generator is the `text-catalog` binary of `tachiai-text`, run by the
scripts that already produce `build/core/`: `scripts/build-android-core.sh`
(which Gradle's `prepareCore` task runs before `:core` builds),
`scripts/build-web-core.sh` (run by the web's `prepare:assets` and CI's web
job) and `scripts/check-core.sh` (`mise run core`). The core's `build.rs`
reads the same catalog for the Rust keys.

| Option | Assessment |
| --- | --- |
| **Cargo binary from the existing build scripts** (recommended) | Every Android, web and desktop build already runs Cargo for the core. One parser serves the generator, the core's `build.rs` and the Rust tests. Follows the `tools/core-exports` and `build/core` pattern |
| Gradle task plus an npm script | Two generators in two languages to keep equal: the drift this phase removes |
| A `uv` Python script checked in CI, like `scripts/abema-bundle-manifest.py` | Fits committed outputs and pre-commit, but adds Python to the Android and web builds and still needs a Rust-side key list |

### Committed or built

Recommended: built, not committed (**Q5**).

- The catalog diff is the review surface. Committed outputs would repeat each
  change in three or four generated files.
- `build/core/` already holds generated Kotlin, Swift, TypeScript and native
  outputs; the Android and web builds already generate before compiling.
- The cost: an IDE needs one build before generated resources and accessors
  resolve, as it does today for the core bindings.

Committing the outputs with a CI check (the `abema-bundle-manifest.py --check`
pattern) would let Android Studio's translation editor and code navigation
work on a fresh checkout. If the user prefers that, the generator gains
`--check` and pre-commit runs it.

### Android

- **Resources in `:core`.** The generated `text_catalog.xml` joins `:core`'s
  resources (namespace `net.fstab.tachiai.core`), next to the generated
  bindings the text functions belong to. `:app` reads them through the key map
  or `net.fstab.tachiai.core.R`. Hand-written `:app` resources stay for
  per-variant identity (`app_name`); the four popup strings move into the
  catalog.
- **Placeholders stay `{name}`.** Each placeholder is wrapped as
  `<xliff:g id="route">{route}</xliff:g>` so translation tools protect it.
  Android's `%1$s` formatting is not used: one substitution rule then serves
  every platform, and `%` needs no escaping. The cost is that Compose's
  `stringResource(id, args)` and lint's format-argument checks are not used
  for these strings; the generated accessors replace them.
- **Escaping** of apostrophes, quotes, backslashes, leading `@` and `?`, `<`,
  `&` and line breaks is the generator's job, covered by its own tests. aapt2
  refuses malformed resources at build time.
- **Key map, not `getIdentifier`.** `TextCatalog.kt` maps each key to its
  `R.string` (or `R.plurals`) ID with direct references. That keeps resource
  shrinking from removing strings referenced only by the core's keys, and
  avoids reflection. It also gives typed accessors for UI-only strings, for
  example `text.pickerWatch()` or `text.feedFailureRouteFailedNamed(route =
  name)`, usable from Compose and Views.
- **Rendering needs `Resources`.** The generic renderer takes a `TextSource`:
  in the app it reads `Resources`; in JVM tests it reads `catalog.json`. Call
  sites that render text today without a `Context` (for example
  `feedFailureText` in `A/presentation/FeedCore.kt:93`) receive a renderer
  from their Activity or screen. This is the largest Android cost of the
  phase.
- **Generated Kotlin constants instead of resources** were weighed. They are
  simpler (no `Context`, JVM tests unchanged, identical English today) but
  give up resource-based localization, per-app language settings and
  pseudolocales, and leave Compose and Views with what are, in effect,
  hard-coded strings. Rejected, because the catalog is meant to be the one
  place a language could be added.
- Debug builds can enable Android's pseudolocales (`en-XA`, `ar-XB`) once text
  is in resources, a cheap check for clipped or mirrored layouts (*optional*).

### Web and desktop

The generated module exports the English by key, a `TextKey` union type, the
argument types of each key, typed accessors for UI-only strings and the
generic `renderText(text, formats)`. The web page imports it like the core's
browser module. Electron main imports the CommonJS copy; `electron-builder.yml`
packages it beside `build/core/node`. Static labels in `apps/web/app.html` are
filled from the catalog at start-up (`data-text` attributes naming keys), so
the HTML holds no English.

### Swift (later)

The generator gains a String Catalog (`Localizable.xcstrings`) and a key map,
and Swift gains the same generic renderer. String Catalogs are JSON, so they
can be generated on Linux; building and checking them needs macOS and Xcode,
as for the Swift bindings.

## Formatting that stays native

| Value | Android | Web and desktop | Shared rule |
| --- | --- | --- | --- |
| Short local time | `DateTimeFormatter.ofLocalizedTime(SHORT)` (`A/presentation/FeedCore.kt`) | `Intl.DateTimeFormat`, `timeStyle: 'short'` (`W/feed-text.ts:70`) | Unchanged |
| Time with seconds | `MEDIUM` | `timeStyle: 'medium'` | Unchanged |
| Short weekday | pattern `EEE` | `weekday: 'short'` | Unchanged |
| Same local day | `ZoneId` dates | `Intl` dates in `en-CA` form | Unchanged |
| Mark estimate decimal | `String.format(Locale.getDefault(), "%.1f")` | always `.` | Native decimal separator (Android). The core rounds half up to tenths; platforms only format. Identical in English; a comma locale on the web would now see "1,3" |
| Counts and codes | Kotlin `toString` | `String(n)` | ASCII digits, as today (**Q4**) |
| Playback clock | `playbackClockText` (`A/presentation/ViewerTransport.kt:47`) | `playbackClockText` (`W/timing-text.ts`) | Fixed `h:mm:ss` rule in each generic renderer, checked by the `playback-clock` vectors |

Times follow the device's locale while the words are English, as today: a
German device reads "Starts at 21:30". Whether times should instead follow the
text's language is part of **Q4**.

The renderer takes the formatters as an interface (`TextFormats`), as today's
`FeedClockText` does, so tests substitute the token clock.

## Verification

### Catalog checks

`text-catalog check`, run by `mise run core` and in CI's core job, refuses:

- unknown entry fields, empty text, leading or trailing white space, text not
  in Unicode NFC, and control characters other than line feed;
- an undeclared placeholder, a declared argument the text does not use, an
  unknown type, and unbalanced braces;
- keys that are malformed or collide after mapping to any platform's name;
- a `platforms` or `families` restriction without `variation`, or a
  `variation` that names no row of [the register](ux-variations.md). The check
  confirms the row exists; whether it is approved stays a human record;
- plural entries without `other`.

The generator's own tests cover Android escaping, `xliff:g` wrapping and
TypeScript string escaping with round trips of awkward strings.

### Text vectors on every platform

The vectors keep their English `text` (**Q6**). It duplicates the catalog on
purpose: a wording change then shows in the catalog and in the examples where
it appears, and every platform's rendering is checked against one oracle.

- **Rust.** For each suite with `text`, the runner calls the message type's
  text function on `expected`, renders it with `tachiai-text`'s reference
  renderer and the token clock, and compares. A table of message functions and
  their text functions sits beside the `functions!` table in
  `packages/core/tests/conformance.rs`. A text function also gets its own
  suites, whose `expected` is the `Text` value.
- **Kotlin.** One `TextConformanceTest` in `:core` renders every text case
  through the binding's text function and the generic renderer, with a
  `TextSource` read from `catalog.json`. An instrumentation test checks once
  that `Resources.getString` returns the `catalog.json` English for every key,
  which proves the generated XML and its escaping on a device.
- **TypeScript.** One Node test in `packages/core-web/tests` renders every
  text case through the Node module and the generated catalog module; the web
  page uses the same renderer.
- `TEXT_FUNCTIONS` (`packages/core-web/tests/text-vectors.mjs:9`) is replaced
  by the list of text functions from `build/core/exports.json`, so a new text
  function cannot be left out of a runner.

### Tests retired

| Test | Replaced by |
| --- | --- |
| `DT/abema-account.test.mjs:571-574` (reads Kotlin source) | The sign-in window's strings become catalog entries used by both Android and Electron main |
| `AT/presentation/FeedTextConformanceTest.kt`, `RouteTextConformanceTest.kt`, `TimingTextConformanceTest.kt`, `PickerTextConformanceTest.kt` | `TextConformanceTest` in `:core` |
| The text halves of `WT/app-feed-states.spec.ts` and `WT/app-transport.spec.ts` | The Node text test |
| Enum-equality checks such as "Android's tables name every core reason and action" (`FeedTextConformanceTest`) | The Rust key constructors: a variant without an entry does not compile |

UI tests that assert English stay. During migration they show that nothing
visible changed; afterwards they pin the screens as they do now.

### Keys defined and used

- **Defined.** References cannot name a missing key: Rust uses generated
  constructors, Kotlin the generated map and `R` IDs, TypeScript the `TextKey`
  union. Each fails to compile on a missing key.
- **Used.** `text-catalog check --usage` fails when a key has no reference in
  the core, `apps/android/app/src/main`, `apps/android/core`, `apps/web/src`,
  `apps/web/app.html` or `apps/desktop/src`. It searches for each key's
  generated name in each language's form, as `scripts/abema-bundle-manifest.py`
  sweeps tracked files for pins. Keys used by the core count for every
  platform.
- **Restricted keys** must be referenced only from their platforms.
- **Parity report** (*optional*). The same scan can list keys referenced on
  Android but not on the web, or the reverse. It does not fail: the web lags
  Android in places the [implementation difference
  ledger](implementation-differences.md) records. It makes those gaps visible.
- **New literals.** After a platform's UI has moved, lint's `SetTextI18n` and
  `HardcodedText` can be made errors on Android and the suppressions removed.
  The web has no equivalent lint; a check for string literals passed to
  `textContent`, `node(…)` or `aria-label` is possible (*guess at the cost;
  not designed here*).

## Migration plan

Every step keeps the visible text identical, byte for byte, on every
platform. The vectors' `text`, the UI tests and the catalog check are the
oracles. Where the web's English differs from Android's, the step adopts
Android's (principle 8) and names each such change in its pull request, as the
feed engine's switch did.

| Step | Work | Oracle |
| --- | --- | --- |
| 1 | `tachiai-text`, `en.toml` with the joiners and `moment` entries, emitters, `build.rs` keys, the `Text` type, the three generic renderers and the Rust/Kotlin/Node text runners; wired into `build/core` and `:core` | Generator tests; no product change |
| 2 | **Feed**: entries for every `FeedFailureReason`, recovery action, failure and waiting line; `feed_failure_text`, `feed_waiting_text`, `waiting_remaining_text`, `feed_recovery_action_text`. Android drops `PrototypeFailureReason.message`, `FeedRecoveryAction.label` and the `FeedCore.kt` tables; the web drops `W/feed-text.ts`'s tables. Retire `FeedTextConformanceTest` and the web feed text test | 158 feed text cases |
| 3 | **Routes**: startup status, status line, pane notice and the route-named failure lines; Android's `providerStartupStatus` and `FeedRouteRecovery.kt` text; `W/app-route-text.ts`, which gains vector coverage for the first time | 29 route text cases |
| 4 | **Timing**: transport, skip refusals, Live notices, resume and Start over, building delay, the oldest-resume notice, Mark and the pair offset session view; `ViewerTransport.kt`, `ReplayPositions.kt`, `TimingCore.kt`, `PairOffsetSession.kt`; `W/timing-text.ts` and the readback text in `W/pair-offset.ts` | 131 timing text cases |
| 5 | **Picker**: selection and status messages; `configuredSelectionMessage` and `pickerStatusLines`; the web's `SELECTION` table in `W/app-main.ts`. If the web picker has not switched to the core by then, it renders the two missing messages only once it does | 153 picker text cases |
| 6 | **Accounts**: the account screens' status and error lines. Lines that follow from an account-schedule outcome (device authorization expired or rejected, reconnect required) get text functions and new vectors; the rest move as UI strings. Includes the ABEMA sign-in window, retiring `DT/abema-account.test.mjs:571-574` | New account text vectors; Compose and Playwright account tests |
| 7 | **Catalog paging**: Find streams feedback (truncation, failures, Retry catalog), `W/app-discovery.ts` around line 267 and `StreamManagementController`; text functions where an outcome decides the line | New catalog text vectors; Find streams UI tests |
| 8 | **Remaining shared UI**, one screen per change in this order: picker screen, Providers and provider detail (help texts), Routes, Manage streams, the viewer (controls, More menu, Audio, Timing, Status), licenses, the static labels of `apps/web/app.html`. Accessibility descriptions move with their screens | UI tests on both platforms |
| 9 | **Single-platform UI**: Android-only and desktop-only product screens, with `platforms` and their register IDs where restricted | UI tests |
| 10 | Make Android's hard-coded-text lint checks errors, remove the suppressions, update [shared Rust core](shared-rust-core.md), [platforms](platforms.md) and the ledger | Lint |

UI-only strings move too (**Q2**): the common UX is defined by text as much
as by layout, and a label that lives in two code bases can drift as engine
text did. They move after the engines because the engines have vectors and
the most duplication, and screen by screen so each change can be checked on
its screen.

A mechanical check helps steps 8 and 9 (*optional*): for the pull request's
diff, every catalog value added must equal a string literal removed from
Kotlin or TypeScript in the same diff, except entries the pull request lists
as alignments to Android.

### Risks

- **Android call sites without `Resources`.** Text rendered deep in
  presentation code needs a renderer passed down. The renderer interface keeps
  JVM tests free of Robolectric.
- **Escaping.** Android resource escaping is easy to get wrong; the generator
  tests and the instrumentation key check guard it, and aapt2 refuses malformed
  XML.
- **WebAssembly size**, from the text functions (above).
- **Two moves of one string.** If the web adopts a core engine after its
  strings moved to the catalog, the strings stay; only the composition moves.
- **Approved wording.** Some strings were approved word for word (for
  example the two configuration-change notices of 2026-12-03 in
  `W/app-route-text.ts`). Migration copies them exactly; `note` records the
  approval.

## Effect on approvals

The catalog changes no approval rule. A new or changed user-visible text, or a
text that differs between implementations, still needs the user's explicit
approval under AGENTS.md. What changes is that differences become visible:

- **One English per meaning.** A shared key has one text for every platform. A
  platform cannot show different wording without a separate, restricted key.
- **Restrictions name their approval.** A restricted key must name a row in the
  [UX variation register](ux-variations.md), so a platform-specific text is a
  reviewable line pointing at its approval record. An unapproved row is still
  unapproved.
- **One review surface.** A wording change is a diff of `packages/text/en.toml`
  and of the vectors that show it in context. It cannot hide in a Kotlin or
  TypeScript change.
- **Migration is not a wording change.** Steps that move text keep it identical;
  any alignment of the web to Android is listed in its pull request under
  principle 8.
- A CI summary of changed entries (old and new English) on each pull request
  would make review easier still (*optional*).

## Open questions

- **Q1. Core-composed `Text`.** Should the core return `Text` (keys and typed
  arguments) for every structured message, with one generic renderer per
  platform, as recommended? The alternative keeps message-specific renderers on
  each platform, backed by the catalog: less core change now, a third port for
  Swift later.
- **Q2. Scope of UI-only strings.** Move all product UI text, including
  Android-only and desktop-only screens and accessibility descriptions, as
  recommended? Developer-only variants and the web proof pages are excluded.
- **Q3. Typography.** Keep today's mix of straight and typographic
  apostrophes exactly, as recommended for the migration, and decide a house
  style separately? Normalizing would change visible text and needs approval.
- **Q4. Localization intent.** Is a second language planned? If so: should
  counts use the device's digits, should times follow the text's language
  rather than the device's locale, and should plural support be built in step 1
  rather than when first needed? If not, the catalog still pays for itself as
  the one source of English.
- **Q5. Generated files.** Build them into `build/core/text/` (recommended) or
  commit them with a CI check, for code navigation and Android Studio's
  translation editor on a fresh checkout?
- **Q6. English in vectors.** Keep `text` in the vectors although it repeats
  the catalog (recommended), or pin only `Text` values and test English
  through the catalog alone?
- **Q7. Location.** `packages/text/en.toml` (recommended) or a top-level
  `text/`?
- **Q8. Picker messages on the web.** Should the web picker show Android's two
  missing selection messages in step 5 even if it has not yet adopted the
  core's picker rules, or wait for that switch?
