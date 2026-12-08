# Shared text

Status: **decided** for Phase 4 of
[#991](https://github.com/altendky/tachiai/issues/991). On 2026-12-04 the user
chose a slim design over the full catalog this page first proposed: the shared
Rust core writes the English for its own messages once, and each platform
renders what the core returns. A catalog, generated platform files and
translation wait until translations are wanted. The implementation is in
[#1076](https://github.com/altendky/tachiai/pull/1076) (core and Android) and
[#1077](https://github.com/altendky/tachiai/pull/1077) (web and desktop).

This page builds on the [shared Rust core](shared-rust-core.md), whose
conformance vectors pin English in `text`, and keeps its principle 8: where
the platforms' English disagrees, the shared text is Android's.

## Decision

- **The core owns its messages' English.** For each structured message the
  core exports a text function that returns a `Text`: English literals with
  typed holes. This covers feed failures, recovery actions and waiting panes,
  route startup, Status and pane notices, the viewer's transport, skip, Live,
  resume, Start over, building delay and Mark lines, the pair offset session's
  status line and the picker's selection and status lines. The account
  schedules return no messages, so they have no text. Catalog paging's
  listing end has its text: "No more items." or the 500-result notice
  (`catalog_page_end_text`, #1179). The settings, connection, Routes and
  picker screens' labels, help, dialogs and accessibility names follow
  (#1317): `settings_text`, `route_settings_text`, `picker_text` and
  `catalog_entry_details_text`.
- **Locale-dependent pieces stay native.** Local times, weekdays, the
  same-local-day test and the decimal separator are holes that each platform
  fills with its own formatters. Counts and codes stay ASCII digits and the
  playback clock keeps its fixed `h:mm:ss` rule, as today, so the core writes
  them as literals.
- **One small generic renderer per platform** fills the holes. The platforms
  delete their hand copies of the core's English.
- **Text stays identical.** The mixed straight and typographic apostrophes
  are kept exactly (Q3). Where web text differs from Android's, the web adopts
  Android's and the pull request names each change.
- **Vectors keep their English `text`** (Q6), and Rust, Kotlin and Node
  render it through the core and the platform renderer.

Not now: no TOML catalog, no generator crate, no Android string resources, no
key and argument indirection, no migration of UI-only strings and no lint
enforcement. When translations are wanted, the core's English moves out into
a catalog. That move is mechanical because the English is already in one
place, `packages/core/src/text`.

## Starting point

Surveyed at `ad3a19b` (`main` on 2026-12-03):

- **Android** kept the core's English in Kotlin: `PrototypeFailureReason`'s
  messages and `FeedCore.kt` (feed), `FeedRecovery.kt` (action labels),
  `providerStartupStatus` and `FeedRouteRecovery.kt` (routes),
  `ViewerTransport.kt`, `ReplayPositions.kt`, `TimingCore.kt`,
  `NativeDelayBuild.kt` and `PairOffsetSession.kt` (timing) and
  `PrototypeSourcePicker.kt` (picker). Four `:app` tests rendered the vectors
  with those tables.
- **The web and desktop** had hand copies: `apps/web/src/feed-text.ts`,
  `app-route-text.ts`, `timing-text.ts` and the picker table, now in
  `app-picker.ts`. Electron's main process renders none of the core's
  messages. The web's route text had no vector test.
- **Vectors.** 471 cases in 21 suites pinned English. The Rust runner only
  checked that `text` was a string or `null`.
- **Differences.** The web picker lacked two of Android's nine selection
  messages and wrote the Mark estimate's decimal with a full stop. Both were
  closed on `main` before this change: the web picker adopted the core's
  rules with all nine messages (#1045), and the web's Mark line follows the
  locale's decimal separator (#1058).

UI-only text (labels, help, headings, accessibility descriptions that no core
message decides) is out of scope. It is about 910 distinct sentences and
labels on Android and 530 on the web (*heuristic counts*).

## The `Text` value

```text
Text { parts: [TextPart] }
TextPart = Literal { text }
         | Time { epochMs }             short local time
         | TimeWithSeconds { epochMs }  local time with seconds
         | Weekday { epochMs }          short local weekday
         | DateTime { epochMs }         medium local date and time
         | Tenths { tenths }            one fraction digit, locale's separator, no grouping
         | LocalDay { epochMs, nowEpochMs, sameDay: [TextDayPart], otherDay: [TextDayPart] }
TextDayPart = Literal { text } | Time { epochMs } | Weekday { epochMs }
```

- `LocalDay` carries both wordings, for example `at 9:30 PM` and
  `Sat 9:30 PM`; the renderer picks one with the native local-day test. Its
  branches use a separate, non-recursive part type, so the value crosses
  UniFFI and wasm-bindgen without recursive types.
- `Tenths` is already rounded by the core (half up, as Android's `%.1f` of
  whole milliseconds); the platform only writes the decimal.
- Host text enters as data: a route's name is in the message, and a waiting
  program's title is an argument (`feed_waiting_text(message, title)`). A pair
  offset message the host words itself (`HostReason`) has no core text
  (`pair_offset_message_text` returns `None`), and the host shows its own.
- Adjacent literals are joined, so a message without holes is one literal.

The structured messages stay: hosts still decide on them, and the vectors
still pin them. Only the step from message to English moved.

## Platform renderers

| Platform | Renderer | Formats |
| --- | --- | --- |
| Android | `Text.render(formats)` in `:core` (`TextRendering.kt`) | `LocalTextFormats`: `DateTimeFormatter` short and medium times, `EEE` weekdays, `DateFormat` medium dates and times, `ZoneId` local dates, `String.format(locale, "%.1f")` |
| Web and desktop | `renderText(text, formats)` in `apps/web/src/core-text.ts` | `localTextFormats`: `Intl.DateTimeFormat` short and medium times, short weekdays and medium dates and times, `en-CA` local dates, `Intl.NumberFormat` with one fraction digit and no grouping |
| Swift (later) | The same small renderer | Foundation formatters |

These are the formatters each platform already used, so rendered text is
unchanged on every device, except one: the web wrote a catalog rate limit's
retry time with `toLocaleString()` and now writes Android's medium date and
time, as it now does for a catalog item's scheduled start (#1317).

## Verification

- **Suites name their text function.** A text-bearing suite's `text` field
  names the export that renders its `expected` value, or the field of it named
  by `textOf` (`null` or a missing field has no text). Further parameters of
  that function are host text, passed as `{parameter}`, as the vectors write
  it (`{title}`).
- **Every runner renders.** The Rust runner
  (`packages/core/tests/conformance.rs`), Android's `TextConformanceTest` in
  `:core` and the Node binding test (`packages/core-web/tests`, through the
  browser and Node modules and the web's renderer) render each case with the
  vectors' fixed formats: time tokens, UTC days and a full stop before
  tenths. The export check counts a suite's text
  function as covered, so every text function has vectors.
- **Retired.** Android's `FeedTextConformanceTest`,
  `RouteTextConformanceTest`, `TimingTextConformanceTest` and
  `PickerTextConformanceTest` (their enum-parity and constants checks moved to
  other tests), and the web's per-table text tests in `app-feed-states.spec.ts`,
  `app-transport.spec.ts` and `app-picker.spec.ts`, with
  `TEXT_FUNCTIONS` in `packages/core-web/tests/text-vectors.mjs`.
- **New coverage.** The web's route text is now checked against
  `conformance/routes`, and the position row's spoken form has its own suite
  (`transport-position-description.json`).

UI tests that assert English stay; they show that nothing visible changed.

## Remaining copies

- The web's pair offset session (`pair-offset.ts`) still uses its own port and
  English. It renders the core's text once the web adopts the core's session.
- `apps/desktop/tests/abema-account.test.mjs` still checks the ABEMA sign-in
  window's texts against Android's Kotlin source. They are UI-only text.
- UI text that wraps a core message (for example `"$feed route: $route"` in
  Status or "Building delay… 1:30") stays in each platform.

## Effect on approvals

No approval rule changes. A wording change to a core message is a diff of
`packages/core/src/text` and of the vectors that show it, and it applies to
every platform at once. A text that should differ between implementations
still needs the user's approval under
[common UX](../../../AGENTS.md#common-ux-across-implementations).

## Questions

| # | Question | Outcome |
| --- | --- | --- |
| Q1 | Core-composed text or per-platform renderers | **Resolved (2026-12-04):** the core composes, in English rather than catalog keys |
| Q2 | Move UI-only strings | **Deferred** until translations are wanted |
| Q3 | Mixed apostrophes | **Resolved:** kept exactly; a house style is a separate decision |
| Q4 | A second language | **Deferred:** none planned now; counts stay ASCII digits and times follow the device's locale |
| Q5 | Generated files built or committed | **Not needed:** nothing is generated |
| Q6 | Vectors keep English `text` | **Resolved:** yes |
| Q7 | Catalog location | **Not needed** until a catalog exists |
| Q8 | The web picker's two missing messages | **Resolved** on `main` by #1045 |

## When translations come

The full design this page first proposed remains a starting point: one
catalog file with keys following the core's serde names, typed placeholders,
generated Android resources and web modules, catalog checks and a migration of
UI-only text screen by screen. With the core's English already in
`packages/core/src/text`, the first step is to move those literals into the
catalog and have the text functions return keys.
