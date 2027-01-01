# Shared Rust core

The Cargo workspace separates reusable product rules from application hosts.
The first extracted behavior is playback timing: absolute and relative seek
planning, live-default recovery planning and checked content-clock arithmetic.
It is used by the Android application's existing HLS and DASH hosts through a
separate Android library module, and by the web interface's owned-media seek
commands. The second is the [feed-failure engine](#feed-failures), which
Android uses for its feed failures, waiting, automatic feed recovery and ended
feeds, and the web viewer for its feed failures and waiting. The third is the
[timing engine](#timing): Advance, building delay, skip/Live/Start over, the
pair offset session and remembered replay positions. The fourth is
[catalog paging](#catalog-paging), which Android's and the web's Find streams
use. The fifth is the [route ownership engine](#route-ownership), which
Android, web and desktop use. The [picker](#picker) holds A/B selection and
episode resolution for the Android and web source pickers. The core does not
own players, accounts, route transports, networking, secrets, persistence or a
user interface.

The [account schedules](#account-schedules) engine decides when Android renews
ABEMA grants and validates or refreshes Twitch grants, and how Twitch device
authorization is paced; the accounts, their secrets, requests and storage
stay native.

## Direction

On 2026-12-03 the user decided to grow the core so that behavior is defined
once and each platform keeps only its native UI and effects
([#991](https://github.com/altendky/tachiai/issues/991)). Phase 1, the binding
infrastructure described here, makes adding a shared type or function cheap and
safe; later phases move data models, decision engines and the English for the
core's own messages into the core. The principles for everything that moves in:

1. **Decisions and data in the core; effects stay native.** Players, DRM,
   WebViews, sockets, route processes, storage, keystore/`safeStorage`,
   lifecycle, rendering and input remain platform code. Platforms send events
   in and carry out the returned effects.
2. **Typed data models** with one canonical serialized form: stored documents
   use `tachiai-model`'s canonical JSON; values crossing the bindings use the
   serde form below. Each platform keeps its own storage location and
   encryption.
3. **Secrets are redacting typed values** inside the core: no `Display`, a
   `Debug` that prints only `Secret(<redacted>)` (decision Q6 of the
   [data model](core-data-model.md)), no serde, never inside error values,
   zeroized where possible. The core never
   logs, persists or sends them; encryption and storage stay native. Protected
   media and DRM keys never reach app code. Generated Kotlin data classes and
   Swift structs print every field (`toString`, `description`), so a secret
   is never a field of an exported record: records holding secrets cross the
   bindings as opaque handles, and named `reveal_*` functions return a value
   only for the native effect that needs it.
4. **Hosts pass in what the core needs.** The core is the application, and
   information passing into it is not a concern (user decision, 2026-12-08):
   provider bodies, URLs and tokens go in as they are. Some hosts still map
   platform specifics, such as Media3 player codes, Shaka errors and Electron
   details, to the core's neutral categories; that mapping is logic and can
   move into the core.
5. **Structured messages.** The core returns a reason plus data (for example
   `{ kind, routeNames, atMs }`). The English for its own messages is written
   once in the core and rendered by each platform, with local times, weekdays,
   the local day and the decimal separator formatted natively
   ([core text](#core-text); user decision 2026-12-04).
6. **Approved differences are capability flags** passed in by the host, never
   per-platform branches inside the core.
7. **Conformance vectors**: shared input/expected JSON files run by the Rust
   tests and by the Kotlin and TypeScript suites through each binding.
8. **Common UX still applies.** Moving logic changes no approval rule. Where
   the platforms disagree today, the shared rule is Android's; any new visible
   difference still needs user approval.

## Packages and consumers

| Item | Purpose | Consumer |
| --- | --- | --- |
| `packages/core` / `tachiai-core` | Domain library: typed snapshots, plans and functions, each with one `#[export]` definition. Depends on `serde`; `uniffi` and `wasm` features add the bindings | Other Rust applications and the binding libraries |
| `packages/model` / `tachiai-model` | Typed setup and account records with one canonical JSON form, validation, public-link parsing, route profiles, grants and legacy migrations ([design](core-data-model.md)); its own UniFFI namespace. Depends on `tachiai-core` for the playback kind, the pair-offset preference and identity and the key derivations, which it does not redefine | The binding libraries and `tachiai-sync` |
| `packages/core-macros` | The `#[export]` attribute that derives the serde form and generates the UniFFI and wasm-bindgen exports | `tachiai-core` and `tachiai-model` |
| `packages/core-ffi` | Links `tachiai-core` and `tachiai-model` with their `uniffi` features into the `tachiai_core_ffi` shared/static library; its `translator` feature, which only the Apple build enables, adds `tachiai-translator` | Generated Kotlin and Swift bindings |
| `packages/core-web` | Links `tachiai-core` with its `wasm` feature into the `tachiai_core_web` WebAssembly module, generated as a browser ES module and a Node CommonJS module | The web interface and Electron's main process |
| `packages/model-web` | Links `tachiai-model` with its `wasm` feature into a separate `tachiai_model_web` module, generated the same way, so loading the playback core never loads the model. It is built without the core's exports (in its own Cargo invocation) and its declarations import the core types it names from `tachiai_core_web` beside it | Web and desktop setup code: public links, the setup bundle, route import and the saved route inventory, pair offsets and replay positions; desktop's ABEMA grant |
| `packages/sync` / `tachiai-sync` | Canonical setup sync schema and merge engine ([design](setup-sync.md)); validates fields with `tachiai-model`'s rules | Platform sync adapters, through bindings added with them |
| `packages/translator` / `tachiai-translator` | The shared translator (#1751): Mozilla's Bergamot, compiled from pinned C++ sources, behind `TextTranslator` (load a model's files, translate a batch of strings, unload); its own UniFFI namespace, `TachiaiTranslator` in Swift. [Shared translator](#shared-translator) | The Apple library (`core-ffi`'s `translator` feature); later desktop and web |
| `packages/ocr` / `tachiai-ocr` | The shared text recognizer (#1751): PaddleOCR's PP-OCRv5 mobile models through a pinned prebuilt ONNX Runtime, behind `TextRecognizer` (load the two models, read one BGRA or RGBA frame into lines with corners, boxes and confidence, unload); its own UniFFI namespace, `TachiaiOcr` in Swift. [Shared text recognizer](#shared-text-recognizer) | The Apple library (`core-ffi`'s `ocr` feature; unsupported on tvOS); later desktop |
| `tools/core-bindgen` | UniFFI generator pinned to the native runtime version | Local builds and CI |
| `tools/core-exports` | Lists the `#[export]` items from the Rust source and checks every generated binding and the vectors against it | Local builds and CI |
| `conformance/` | Shared input/expected vectors | Rust, Kotlin and TypeScript test runners |
| `apps/android/core` / `:core` | Reusable Android library containing Kotlin bindings and native runtime dependencies | Android applications, including `:app` |
| `apps/web/src/app-model.ts`, `app-model-loader.ts` | The page's wrapper for the model: loads `tachiai_model_web` on first use, refuses strings that are not well-formed, frees handles | Web and desktop setup code |
| `apps/desktop/src/core.ts` | Loads the Node modules in Electron's main process | The route manager and ABEMA account renewal (`abema-account.ts`) use the core; the route, pair-offset, replay-position and ABEMA account stores use the model |

The core has no Android, Media3, JVM or JavaScript dependency; UniFFI,
wasm-bindgen and tsify are optional and only enabled by the binding libraries.
There are no hand-written binding mirrors: the binding libraries contain no
code beyond re-exporting the core. The Rust consumer example and the
JavaScript tests illustrate use without Tachiai's Android app. The generated
Android library has its own namespace and no dependency on the app's
activities, Compose UI, saved configuration or provider code.

Generated bindings and libraries are one versioned unit. UniFFI's generated
compatibility checks remain enabled; there is no duplicate Kotlin algorithm or
silent fallback if the native library is missing or incompatible. This is an
initial `0.1` API, not a promise of stable Rust/native ABI or saved-data format.

### Dependencies

`serde` (with `derive`) is a normal dependency of `tachiai-core`. The data
models of phase 2 need one canonical serialized form shared by storage
migration, sync and the conformance vectors, and the web binding marshals
through serde, so the earlier "dependency-free" goal no longer applies.
`sha2` computes route proofs byte for byte with Android's
([D7](https://github.com/altendky/tachiai/pull/993)). `serde_json` reads
provider response bodies. `quick-xml`, without default features, reads
protected manifests for their audits (#1375): the core refuses document types
and entities before reading, bounds the input by the manifest's byte, element
and depth limits and never recurses, and checks the namespace well-formedness
Android's parsers check. RustCrypto's `aes` and `ctr`, without default
features, decrypt `cenc` fMP4 segments in memory for a player without Clear
Key (#1733). `ruzstd`, with only its `std` feature, decompresses the
shared translator's models as they download (#1751); the SHA-256 of both
forms checks them, so its frame checksum is not computed. `whatlang`,
without default features, identifies a provider text's language for the
Auto Source language where the translator has no identification (#1751); its
crate archive leaves out its MIT license text, so `packages/core-ffi/licenses/`
keeps a copy from its repository at the release's tag. RustCrypto's
`spake2` (without default features, so without system randomness),
`hkdf`, `hmac` and `chacha20poly1305`, with `rand_chacha` as the generator
a host's seed starts, carry out [route transfers](#route-transfer) (#2041).
The core still has no I/O, networking, platform or binding dependency in its
default build. New core dependencies are pinned exactly (`=x.y.z`), at least
two weeks old, with licenses compatible with MIT OR Apache-2.0; the binding
build retains their notices (`packages/core-ffi/collect-licenses.py`). The
Apple build collects them again for the Apple targets and the FFI library
alone, and both apps bundle the tree as `tachiai-core-licenses/`, Android's
asset path; the iPhone and iPad app lists it under Open-source licenses, and
the Apple TV app shares those pages.

The core's release build is optimized for size in one codegen unit
(`[profile.release.package.tachiai-core]`): its exported types'
(de)serialization is most of the WebAssembly module the viewer loads, and none
of it is hot.

## Bindings from one definition

Each exported struct, enum and function in `tachiai-core` carries
`#[export]` (from `tachiai-core-macros`). The attribute adds:

- **Always:** `serde` derives in the canonical form: struct fields in
  camelCase; fieldless enums as camelCase strings; enums with data as objects
  tagged by `kind` (`{ "kind": "clamped", "targetMs": 0 }`), with camelCase
  fields. Absent values (`None`) are `null`.
- **Feature `uniffi`:** `uniffi::Record`/`uniffi::Enum` derives and
  `uniffi::export`, built with macro scaffolding
  ([#800](https://github.com/altendky/tachiai/issues/800)). `uniffi.toml` in
  `packages/core` keeps the Kotlin package `net.fstab.tachiai.core`, the Swift
  module `TachiaiCore` and the library name `tachiai_core_ffi`.
- **Feature `wasm`:** `tsify` TypeScript declarations for each type and, for
  each function, a wasm-bindgen export named in camelCase whose parameters and
  result are plain JavaScript values converted with `serde-wasm-bindgen`. The
  declarations give the real types, so `planAbsoluteSeek(context:
  SeekContext | null | undefined, targetMs: number): SeekPlan` and `SeekPlan`
  is a discriminated union. Results are plain objects: there is nothing to
  `free()`.

| Rust | Kotlin | Swift | TypeScript / JSON |
| --- | --- | --- | --- |
| `i64` (and other integers) | `Long` (`Int`, …) | `Int64` (…) | `number` |
| `bool`, `String`, `f64` | `Boolean`, `String`, `Double` | `Bool`, `String`, `Double` | `boolean`, `string`, `number` |
| `Option<T>` | `T?` | `T?` | `T \| null` (arguments may also be `undefined`) |
| `Vec<T>` | `List<T>` | `[T]` | `T[]` |
| `#[export] struct` | `data class` | `struct` | `interface` |
| `#[export] enum` (fieldless) | `enum class` | `enum` | string union |
| `#[export] enum` (with data) | `sealed class` | `enum` with associated values | union tagged by `kind` |

Integers cross into JavaScript as `number`. Every clock in Tachiai is
milliseconds well inside the safe-integer range, so the bindings refuse rather
than round: an argument that is not a safe integer (`Number.isSafeInteger`,
or an in-range `bigint`) throws `TypeError`, and a result outside the range
throws `RangeError`. Any argument of the wrong shape throws `TypeError` naming
the function and parameter; messages never quote the rejected value. Kotlin
and Swift keep the full signed 64-bit range.

`#[export]` accepts owned values of the types above and other `#[export]`
types, plus three kinds of top-level value that phase 2 needed:

| Rust | Kotlin | Swift | TypeScript |
| --- | --- | --- | --- |
| `Vec<u8>` parameter or result | `ByteArray` | `Data` | `Uint8Array` |
| `#[export(opaque)] struct`, taken as `&T` and returned as `Arc<T>` | class (`AutoCloseable`) | class | class with `free()` |
| `Result<T, E>` with an `#[export(error)] enum E` | throws `EException` (`…Error` becomes `…Exception`) | `throws` `E` | throws an `Error` whose `name` is `E` and whose `detail` is the canonical value |

- **Errors** (`#[export(error)]`) are always tagged by `kind` in their
  canonical form, so every binding sees the same classes. The attribute
  implements `Display` as `Type.variant`, never a field value, and errors
  carry no input values.
- **Opaque handles** (`#[export(opaque)]`) have no serialized form and print
  no fields in any binding: a Kotlin or Swift class wrapping a pointer, a
  JavaScript class holding only `__wbg_ptr`. Records that hold secrets cross
  the bindings this way (generated Kotlin data classes and Swift structs
  print every field, so a secret is never a record field). So does the
  model's provider-data store (#1995), so that a lookup or merge does not
  copy up to 5,000 records across the binding. Their fields stay
  private to the crate. Release Kotlin handles with `close()` and JavaScript
  handles with `free()`; Kotlin also releases them on garbage collection.
- Each crate that uses `#[export]` provides `crate::wasm` (the marshalling
  helpers) and its own `uniffi::setup_scaffolding!()`, so it is its own UniFFI
  namespace: `tachiai-model` is generated as the Kotlin package
  `net.fstab.tachiai.model` and the Swift module `TachiaiModel`. Each crate is
  also its own JavaScript module (`tachiai_core_web`, `tachiai_model_web`).
  Exported function and type names must be unique across crates, as
  `exports.json` lists them by name. An item both crates need is defined
  once, in the core, and the model uses it (UniFFI generates the model's
  Kotlin and Swift with the core's types).

Generics, `self`, `HashMap`, references other than opaque parameters, and
opaque values inside records, options or lists are refused at compile time
until a phase needs them; add each to the attribute together with its mapping
in all three bindings and the runners.

### Adding a type or function

1. Define it in `packages/core/src` with `#[export]` and documentation (the
   doc comments become Kotlin KDoc, Swift docs and TSDoc):

   ```rust
   #[export]
   #[derive(Debug, Clone, PartialEq, Eq)]
   pub struct FeedWindow {
       pub start_ms: i64,
       pub end_ms: Option<i64>,
   }

   /// Whether `at_ms` falls inside the window; an open window has no end.
   #[export]
   pub fn window_contains(window: FeedWindow, at_ms: i64) -> bool {
       at_ms >= window.start_ms && window.end_ms.is_none_or(|end| at_ms <= end)
   }
   ```

2. Add a vector suite, for example `conformance/feed/window-contains.json`
   (format below), and one line naming the function and its parameters in the
   `functions!` table of `packages/core/tests/conformance.rs`:
   `window_contains(window, at_ms);`. A model function goes under
   `conformance/model/` and into its area's table in
   `packages/model/tests/conformance/`, with each parameter's kind:
   `abema_grant_info(opaque grant) -> plain;`, or `-> opaque or error` for a
   function returning `Result<Arc<T>, E>`.
3. Run `mise run core`. The bindings now offer `windowContains(window, atMs)`
   in Kotlin (`net.fstab.tachiai.core`), Swift (`TachiaiCore`) and TypeScript
   (`window: FeedWindow`, a plain object), and every runner executes the new
   vectors. The Kotlin and TypeScript runners need no per-function code.
4. Call it from the platforms, after normalizing their inputs.

### Export checks

`tools/core-exports` lists the `#[export]` items by parsing each binding
crate's Rust source (`--module tachiai_core=packages/core/src --module
tachiai_model=packages/model/src`), writes `build/core/exports.json` and fails
the build when an item is missing from its crate's generated Kotlin, Swift or
TypeScript declarations, when a JavaScript module exports a function that is
not one of its crate's `#[export]` functions, or when an exported function has
no vector suite. The listing records each function's module, parameter kinds (`plain`,
`bytes`, `opaque`), result kind and thrown error type, and each type's kind
(`record`, `enum`, `error`, `opaque`); the Kotlin and JavaScript runners use it
to convert vector values. The list does not come from UniFFI or
wasm-bindgen metadata, so bindings that silently lose their exports, as in
[#800](https://github.com/altendky/tachiai/issues/800), fail. The Kotlin test
(`:core`) and the Node test (`packages/core-web/tests`) also check from
`exports.json` that every function is callable with the listed parameter names
and every type is loadable.

## Conformance vectors

Vectors are JSON files anywhere under `conformance/`, one function per file:

```json
{
  "function": "plan_relative_seek",
  "description": "What the suite covers.",
  "cases": [
    {
      "name": "delta 5000 from 20000",
      "input": { "context": { "positionMs": 20000, "durationMs": 60000, "...": "every field" }, "deltaMs": 5000 },
      "expected": { "kind": "requested", "targetMs": 25000 }
    }
  ]
}
```

- `function` is the Rust name. `input` holds the named arguments (camelCase);
  `expected` is the result in the canonical form.
- Inputs must be canonical: every field present and `null` for `None`. The
  Rust runner re-serializes each argument and rejects anything else, so a
  misspelled key cannot silently become `None` on one platform. Unknown suite
  or case fields, duplicate case names and empty suites fail.
- Every integer must be a JavaScript safe integer. Behavior at the signed
  64-bit limits stays in the Rust tests (`packages/core/tests`).
- Case names say what the case shows; the runners report the file and name of
  each failure.
- A function returning a structured message may give each case's exact
  English as `text` (a string, or `null` for no text). The suite's `text`
  names the core's text function that renders `expected`, or its field named
  by the suite's `textOf` (`null` or a missing field has no text); further
  parameters of that function are host text, given as `{parameter}`, such as
  a waiting program's `{title}`. Each runner renders it with the vectors'
  fixed formats and compares ([core text](#core-text)). Times stay native,
  so text uses a token clock: `{time:N}` is epoch N as the device's short
  local time, `{timeSeconds:N}` with seconds, `{weekday:N}` its short weekday,
  `{dateTime:N}` its medium date and time,
  "another local day" compares UTC days, and tenths use a full stop.

The model's vectors (`conformance/model/`) add:

- **Bytes** are written `{"utf8": "text"}` or `{"hex": "00ff"}`; results use
  `utf8` when the bytes are valid UTF-8 and `hex` otherwise.
- **Opaque arguments** are written as the call that produces them,
  `{"$call": "function", "input": {…}}`, which must succeed.
- **Opaque results** are compared through the suite's `view` function (a
  suite field naming a function that takes the handle and returns a plain
  value).
- **Throwing functions** have the result `{"ok": value}` or
  `{"error": value}`, the error in its canonical form.
- **Canary secrets**: secret values in vectors contain `CANARY`. Every runner
  fails a case whose output, `Debug`/`toString` text or error text contains
  one, except `reveal_*` results and bytes, which are expected to hold them.

Runners: `packages/core/tests/conformance.rs` and
`packages/model/tests/conformance/` (Rust; each area of the model lists its
functions in its own `functions!` table), `ConformanceVectors` in
`apps/android/core/src/test` (Kotlin, through the JNA host library and
generated types, by reflection), and `packages/core-web/tests/conformance.mjs`
(the browser and Node modules of both crates under Node).

## Core text

The core writes the English for its own messages once (#991; user decision
2026-12-04): feed failures, recovery actions and waiting panes, route
startup, Status and pane notices, the viewer's transport and timing notices
and the Status panel's transport status, the viewer controls' labels and
states, Mark, the pair offset session's status line, the picker's selection and
status lines and its live status labels, a catalog item's listed length (`catalog_duration_text`), the
catalog and episode listing failures and the Episodes footer, the [viewer](#viewer)'s feed panes and
pair offset controls, Find streams' and Episodes' other lines
(`catalog_notices.rs`), the picker's lines about starting, stopping and
recovering playback and reading the saved setup (`playback_notices.rs`,
including why the route engine stopped the viewer), and the desktop app's
startup failure dialogs (`desktop_startup_failure_text`, #1380), the
cleanup notice provider details and Manage streams show
(`provider_cleanup_notice`, #1382), the open-source licenses page
(`licenses_text`, #1382) and Android's provider browser pane status lines
(`browser_pane_status_text`, #1382). The web and desktop app's own lines
(`app_shell_text`: states only that host has, such as a page without account,
discovery or playback support) and the desktop app's Check for updates dialogs
(`desktop_update_text`) come from the core too. The settings screens
(Providers, a provider's Connection, name, account and stream sections, Find
streams, Routes) and the picker's own labels and dialogs come from the core too
(#1317): `settings_text`, `route_settings_text` and `picker_text` each take a
line enum, in Android's wording, and `catalog_entry_details_text` writes a
configured or listed item's details line. The picker's lines include its
Watch, ⋮ and feed labels, a stream's saved availability, a collection's
chosen episode and the Episodes subtitle, and `provider_inline_name` joins a
provider instance's display names on one line (#1496). After a user's own
Stop that cleaned up, `playback_stopped_text` gives no picker line (#1496).
Text only Android shows (screen sharing setup, the developer menu's Android
version notice) is `android_text`. The former built-in streams' titles are
the core's too (#1496): `configured_stream_display_title` shows a saved
built-in stream's short title, and `catalog_title_is_tachiai` says which
catalog titles are Tachiai's own and never translated (an ABEMA link's
placeholder, which the host passes from the model's `abema_link_title`,
Twitch's unavailable and unchecked titles, and the built-in titles). The
model gives a service's title (`service_title`), its default instances
(`provider_registry_uncommitted_default`) and whether an instance is its
service's original one under its default name, which the picker's Assign
does not name (`provider_is_service_default`). After a setup read fails, the
web waits for the model and shows its default setup
(`setup_bundle_uncommitted_default`); it keeps no copy, so where the model
itself cannot load it shows only the unreadable line. The pair viewer's
Play/Pause and Mark buttons start with `viewer_control_word_text`, the
plan's own words, until the first control plan arrives. `route_display_name` names a
configured route for the route engine: the System network's name, or the
saved route's own ("Saved route" where the web or desktop cannot read it). The pair offset reasons the hosts
gave as text (returned to live, waiting to restore after recovery, resumed from
the oldest point) are `PairOffsetMessage` variants. Each structured message has a text function
(`packages/core/src/text`), such as `feed_failure_text`, returning a `Text`:
English literals in order, with typed holes for what follows the device's
locale:

| Hole | Rendered natively as |
| --- | --- |
| `Time`, `TimeWithSeconds` | Short local time, with seconds |
| `Weekday` | Short local weekday |
| `DateTime` | Local date and time with seconds in the medium style (Android's `DateFormat.getDateTimeInstance()`) |
| `LocalDay` | One of two runs of literals, times and weekdays, chosen by whether the time falls on the local day of "now" ("at 9:30 PM" or "Sat 9:30 PM") |
| `Tenths` | One fraction digit with the locale's decimal separator and no grouping; the core rounds half up |

Counts and codes are ASCII digits, and the playback clock keeps its fixed
`h:mm:ss` form, so the core writes both as literals. Host text, such as a
waiting program's title or a route's name, enters as an argument or a field
of the message; a pair offset message the host words itself has no core text.
Each platform has one generic renderer: Android's is `Text.render` in `:core`
(`TextRendering.kt`), with `LocalTextFormats` for the device's zone and
locale, and the web's (also the desktop app's) is `renderText` in
`apps/web/src/core-text.ts`, with `localTextFormats` built on `Intl`. The Apple
apps' is `Text.render` in `apps/apple/TachiaiHost`, with `LocalTextFormats`
built on `DateFormatter`. A few
web lines can show before the core module has loaded, or when it could not
load (`BEFORE_CORE`: the waiting route status, the two unreadable-setup lines,
the stopping route, the unsaved streams, the catalog and episode lines that
could not be loaded, and the saved-routes, Choose a route and Reading streams
lines); a test checks they equal the core's. The rest of the settings screens
and the picker wait for the core before showing their text. The structured messages stay, so hosts still decide on them and the
vectors still pin them.

Most text functions have no vectors of their own: each text-bearing suite
names its text function, and the Rust runner
(`packages/core/tests/conformance.rs`), Android's `TextConformanceTest`
(`:core`) and the Node binding test (`packages/core-web/tests`, through the
browser and Node modules and the web's renderer) render every case's
`expected` through it and compare it with `text`. Swift can neither call a
function nor build a value by name, so `tools/core-exports` writes these cases
as Swift calls with literal values (`build/core/bindings/swift-texts`) and the
Apple host's `TextRenderingTests` renders those. The vectors keep the
English, so a wording change shows in the cases where it appears. The Find
streams, Episodes, playback notice and settings line functions take a plain
or data enum, so their suites (`conformance/catalog/*-text.json`,
`conformance/picker/playback-*-text.json`, `conformance/picker/picker-text.json`,
`conformance/settings/*-text.json`) call them directly, with the
`Text` as the expected value. The mixed
straight and typographic apostrophes are kept as they were.

The model words route import the same way (`packages/model/src/route/messages.rs`,
drift 28): a route kind's title, the import field's label, the Routes help, a
refused import's message, for the kinds the host offers, and the line for a
configuration that could not be read at all, each a `Text`. The web keeps a copy
of that last line, which a test compares, so it shows without the model. Their
suites under `conformance/model/route-text` pin the `Text` itself as
`expected`. Android's message for a file source it cannot read (`SOURCE`), the
desktop's for a kind its build does not run (UX-016) and the web store's own
messages stay native.

Only the English moved: there is no catalog file, generator, Android string
resource or key indirection yet, and UI-only text stays in each platform.
When translations are wanted, the core's English moves out into a catalog;
that move is mechanical because the English is already in one place.

## Diagnostic lines

`diagnostic_line` (`packages/core/src/diagnostics.rs`, #1206) formats one
diagnostic event as Android's logcat line: a closed `DiagnosticTag` (written
as Android's tag, such as `TachiaiPrototypeTwitch`) and `key=value` fields
with closed `DiagnosticKey`s. Each key takes one kind of value: a short
enum-like name (written in `SCREAMING_SNAKE_CASE`), a bounded number or a
flag. Anything else is written `REDACTED`, so a URL, host, token, key,
cookie, account identifier, password, license payload or frame-derived text
cannot reach a line. The vectors (`conformance/diagnostics/line.json`) feed
secret-shaped values holding `CANARY`. Desktop and the web app use it
([implementation differences](implementation-differences.md#diagnostic-lines)).

Android (#1316) calls it through `DiagnosticLines.kt`
(`platform/diagnostics`): `diagnosticFields` turns an enum, a name, a number
or a flag into a field, leaves out `null` and sends any other value as a name
the core redacts; logcat takes the tag (`DiagnosticTag.logTag`) apart from the
message, the core's line after its tag. Its tags `Page`, `NativeRelease`,
`NativeTransport`, `StartupCleanup`, `AbemaApproval` and `FailureJournal` are
Android's alone. Converting kept each line's tag, keys and values, except:

- ABEMA approval browser events are written `event=PAGE_STARTED` rather than
  bare, and its network errors `event=MAIN_FRAME_NETWORK_ERROR code=-2`
  rather than `MAIN_FRAME_NETWORK_ERROR_-2`. A failed cleanup check is
  `check=ROUTE_CLOSE detail=BACKEND`, as before, now as two fields.
- A player failure no longer lists its exception class chain (`causes=`),
  which is not a closed value. A Media3 code name over 40 characters, such as
  `ERROR_CODE_DRM_LICENSE_ACQUISITION_FAILED`, is written `REDACTED`; its
  `code` stays. The viewer's failed-feed line drops the bare `playerFailure`
  marker, and leaves out `periodBoundaryAgeMs` when it is unknown instead of
  writing `NONE`.
- A native release time from an unavailable clock is left out instead of
  written `-1`.

`diagnostic_page_tags` (#1380) lists the tags the interface page may write
through the desktop app's diagnostics bridge (`installDiagnosticIpc`, checked
by the web's `validDiagnosticEvent`); of Android's own tags, only the scrub
previews' (`TachiaiScrubPreview`, #673) is among them.

`diagnostic_limits` (#1556) gives the bounds on a page's event before the
core checks it again: at most 16 fields, keys of at most 32 and names of at
most 64 UTF-16 code units. The page sends its events within them
(`diagnosticEventFields`), and `validDiagnosticEvent` refuses any other.

`diagnostic_event_line` (#1320) writes a line that leads with a bare event
name, `tag EVENT key=value …`, as Android's renewal lines do
(`TachiaiAbemaRenewal BROWSER_STALL lateMs=…`). The event is checked as a
name and written `REDACTED` otherwise; its vectors are
`conformance/diagnostics/event-line.json`. Android calls it through
`diagnosticEventMessage` and `logDiagnosticEvent`.

Issue #1320 moved most of Android's remaining hand-built lines to the core, adding
the tags `StoreReads`, `AbemaRenewal`, `PairOffset`, `ViewerMain`,
`LiveRewind` and the ABEMA metadata runtimes' tags, with keys for their
fields. A line over 16 fields is split. What changed:

- Counter lines (`OperationStats`) are one line per counter:
  `owner=CHECK_STATS windowMs=… stat=REPLY_HOP count=… totalMs=… maxMs=…`,
  with a peak as `stat=… peak=…`. The group key names whose counters they
  are (`owner`, `client`, `media`, `store`, `routeOwner`, `journal`), and the
  counter is a `stat` name written in capitals. Store and route-owner reads
  log under `TachiaiStoreReads`.
- `PAGE_COMMIT_STALL` and `BROWSER_STALL` are one line for the page's state
  (`lateMs`, `sinceProgressMs`, `page`, `pendingMain`, `pendingRegion`) and
  one per kind (`kind=MAIN admitted=… policyRefused=… inactiveRefused=…
  errors=…`) instead of `admitted=main:1,…`. An unknown `sinceProgressMs` is
  left out instead of written `-1`.
- `TachiaiPrototype` (now the viewer tag): the timing status is its variant
  name without its values; a player state is a name (`READY`) rather than a
  number; a refused skip, live or start-over names the refusal's variant and
  side (`refusal=… refusalSide=…`) instead of its text; `movements=[A:x, B:y]`
  is `movementAMs` and `movementBMs`; slot lists are `A_B`; a route switch
  is `routeSwitch=SWITCHED|EXHAUSTED|STOPPED` as on desktop and the web; a
  playback health line is split into its state and its player; the media
  quality description is three closed lines (video, audio, bandwidth); and
  an absent value is left out rather than written `null`.
- `TachiaiCachedAbema` lines lead with `kind=LIVE|REPLAY`. Its account
  refusal, manifest shape, period change and player failure are
  `event=…` fields; a period change counts `periods=` instead of `of=`,
  and leaves out an unknown jump or protection. The isolate helper drops
  exception class names, keeping `TIMEOUT`, `EXECUTION` or `OTHER`.
- `TachiaiLiveRewind`'s playlist rewrite is two lines, `REWRITE` and
  `REWRITE_CACHE`. Viewer main-thread steps are written in capitals
  (`step=PLAYER_RELEASE`).

Issue #1330 moved the rest of Android's ordinary lines to the core: ABEMA
account owner and client markers, frame text, route engine events, the
developer probes (`TachiaiNative`, `TachiaiPair`, `TachiaiTiming`,
`TachiaiAccess`, `TachiaiOAuth`, `TachiaiLaunch`), browser popup, settings
and resource lines, scrub previews and ABEMA preparation markers. Times on a
stream's own clock may be wall-clock milliseconds, so their keys accept
values up to the year 2100. What changed:

- `TachiaiAbemaAccount`: a loss cause with a detail is two fields,
  `cause=STORE_CHANGED store=…` and `cause=OWNER_RETIRED routeRefusal=…`
  (`route` is a numeric key). A session end whose wait is unknown leaves out
  `waitedMs` instead of writing `-1`, and a loss token that is not a closed
  name is `REDACTED` rather than `UNKNOWN`.
- `TachiaiRouteEngine` events lead with the event and write the process role
  in capitals: `ENGINE_STARTED process=MAIN engines=1` rather than
  `process=main ENGINE_STARTED engines=1`.
- `TachiaiFrameText` events are capitals (`SAMPLE`, `TRANSLATE`, `PAIRING`,
  `DISCONTINUITY`, `POSITION_JUMP`, `RESET`). A pairing's overlap and gap
  ratios are thousandths (`bestOverlapPermille`, `bestGapLinesPermille`)
  instead of decimals, and `detail=` is `detailRegions=`. A discontinuity
  counts `periods=` instead of `of=` and `resets=` instead of `reset=`. The
  sample size is `widthPx` and `heightPx` instead of `sample=WxH`. An unknown
  value is left out rather than written `NONE` or `UNKNOWN`.
- Timing snapshots in `TachiaiTiming` and `TachiaiPair` are two event lines,
  the times (`SAMPLE`, `READ`, `BEFORE`, `AFTER`, `DISCONTINUITY`) and then
  the player (`SAMPLE_PLAYER` …), with the playback speed in millionths
  (`speedPpm`). An action is `REQUEST revision=… action=…` with
  `requested=…` or a seek plan's `outcome` and `targetMs`. A pair's
  transaction status is its variant (`timingStatus=…`), and its alignment
  plan is `outcome`, `aMs` and `bMs`.
- `TachiaiNative` names a refused Twitch CDN's class, `deniedCdn=CLOUDFRONT`,
  instead of its host.
- `TachiaiAccess` writes each Twitch error category as its own `category`
  field rather than a joined list. `TachiaiOAuth` writes a request failure
  as `endpoint`, `stage`, `failure` and `elapsedMs` fields, the browser as
  `browserApp`, and its local extension and saved checks as
  `LOCAL_EXTENSION` and `SAVED` event lines.
- `TachiaiLaunch` writes the route as `screen=…`. `TachiaiScrubPreview` and
  `TachiaiPopup`, `TachiaiSettings` and `TachiaiResource` keep their fields.
  `TachiaiAbemaPreparation` writes `BUNDLE_READY asset=… elapsedMs=…`
  instead of `BUNDLE_READY ASSET N`.

The route bridge's refusal lines under `TachiaiRouteEngine` followed (#1320),
with the keys `purpose`, `hostClass`, `port` and `collapsed`. The process
role is in capitals, as in the route engine's events
(`ROUTE_REFUSED process=MAIN purpose=PLAYBACK …`), and a missing or invalid
host class or port is left out instead of written `-`.

Android's debug-only experiments in `apps/android/app/src/debug` followed
(#1380), keeping their logcat tags as the `Experiment…` tags
(`TachiaiPrototypeAbema`, `TachiaiAbemaRequest`, `TachiaiAbemaInspect`,
`TachiaiAbemaBundle`, `TachiaiAbemaGuest`, `TachiaiMixedPair`,
`TachiaiAbemaTiming`, `TachiaiAbemaBroker`, `TachiaiAbemaWeb`,
`TachiaiAbemaSource`, `TachiaiAbemaPlayback`), with keys for their fields.
What changed:

- Timing snapshots and actions use the timing probe's lines: `SAMPLE`,
  `BEFORE` and `AFTER` with their `_PLAYER` lines, and
  `REQUEST revision=… action=…` with `requested=…` or a seek plan's
  `outcome` and `targetMs`. The web player readback's action is
  `revision=…`.
- The broker's capture probe is two `PROBE` lines of 11 flags each, both
  with `installCount`, because a line holds at most 16 fields.
- A request initialization is the core's initialization fields
  (`initialization=… periods=… adaptations=…`) instead of
  `initialization reason=…`, and an absent value is left out rather than
  written `null`.
- An oversized license request's size of `-1` is written `REDACTED`.

The lines still built by hand are listed in
[implementation differences](implementation-differences.md#diagnostic-lines).

The viewer's own lines are chosen by the core (#1380):
`viewer_diagnostic_line` takes a `ViewerDiagnostic`, what happened and its
facts, and returns the `TachiaiPrototype` line. The core picks the event,
keys, constant values and conditional fields: the player state's name, a
pending seek's clock error, each feed's alignment movement, a held skip's
refusal and its feed, joined feed lists (`A_B`), the restored offset's
source, and the route switch's fields (`to` only after a switch, `startup`
only when it stopped). Its vectors are `conformance/viewer/diagnostic-line.json`.
Android's viewer passes the facts through `logViewerDiagnostic`, including
each playback health sample's two lines (`PLAYBACK_HEALTH` and
`PLAYBACK_HEALTH_PLAYER`), which take the journal's `PlaybackHealthRecord`.
The route switch's fields are also exported on their own,
`viewer_route_switch_fields` (`conformance/viewer/route-switch-fields.json`),
so the web app and desktop write the same `routeSwitch` line under the
viewer's tag from their route engines, with the engine's feed 0 as slot A and
feed 1 as slot B (`routeDiagnosticFields`).

## Operation counters

`packages/core/src/operation_stats.rs` (#1380) holds the rules of Android's
process-local counters (`OperationStats`, used by `StoreLockStats`, ABEMA
account checks and the failure journal's writer):

- the default 30 s window;
- the clamps for a peak (0 to 1,000,000,000) and a duration (0 to 86,400,000 ms);
- the group and event name patterns (`operation_stats_name_valid`);
- how a window becomes its lines (`operation_stats_drain`).

The host keeps the running totals as plain storage and does not call the core
for each count. It checks each distinct name once, and at a flush passes
`operation_stats_drain` a snapshot (`OperationStatsWindow`). The core says
whether the window is due and returns one line's fields per counter.
`viewer_main_step_fields` writes `ViewerMainSteps`' line. The vectors are
`conformance/diagnostics/operation-stats-*.json` and
`viewer-main-step-fields.json`.

## Playback liveness

`packages/core/src/playback` (#1380) holds Android's native playback
observations. They report what a sample says, never fault attribution,
recovery authority or a watchdog. The vectors are under `conformance/playback`
and follow `NativePlaybackDiagnosticsTest`'s sequences step by step.

| Area | Exports | Android adapter |
| --- | --- | --- |
| Liveness | `NativePlaybackLivenessState`, `NativePlaybackLivenessSample`, `NativePlaybackLivenessTracker`, `NativePlaybackLivenessObservation`, `native_playback_liveness_tracker`, `native_playback_liveness_observe` | `NativePlaybackLivenessTracker` keeps the core's tracker and passes each `NativePlaybackDiagnosticSnapshot`'s scalars; the state and observation are aliases |
| Ages | `native_diagnostic_age` | `nativeDiagnosticAge` |
| Decoder counters | `NativeVideoCounterState`, `NativeVideoDiagnosticCounters`, `native_video_counter_state`, `native_video_counters_observe` | `NativeVideoCounterTracker` compares decoder identities and passes whether it is the same decoder |
| Clear Key exchange (#1373) | `clear_key_limits` (the challenge and answer size bounds, #1497), `clear_key_request` (a challenge's closed shape and whether it names the manifest's key IDs), `reveal_clear_key_license` (the standard licence of a helper's answer, in memory, for the same fresh CDM), `clear_key_license_key` (one key ID's 16-byte key from that licence, in memory, for a player without Clear Key; never logged) | `ClearKeyRequestProbe.kt` (`clearKeyRequestMetadata`, `standardClearKeyLicense`), used by `OpaqueClearKeyExchange.kt`, `OneShotOpaquePlaybackLicense.kt` and `CachedPrototypeAbemaSession.kt`; `native-bootstrap.js` and `isolate-exchange.js` keep their minimum normalization, which Kotlin checks with the core. The browser's provider frame checks the challenge and normalizes the licence with tested copies (`abema-clear-key.ts`, whose size bounds a test checks against the core's, used by `abema-cdm-owner.ts` and `abema-protected-dash-policy.ts`) |
| `cenc` segments (#1733) | `cenc_limits`, `cenc_init_segment_tracks` (a Clear Key initialization segment's protected tracks: `cenc` only, with 8- or 16-byte IVs and no pattern), `cenc_init_segment_clear` (the same segment describing clear media), `cenc_media_segment_decrypt` (a media segment's samples decrypted with the one key, in memory); none moves a byte, renaming protection boxes to `free` | `LiveGateway.swift` on the iPhone, for AVPlayer, which has no Clear Key; `AbemaLiveChannels.swift` takes the key with `clear_key_license_key`. Vectors and tests use synthetic segments with a made-up key |

### Live rewind and player tuning

The same module holds the rules of a live feed's in-memory rewind buffer
(#568, #618, #711, #722) and a native player's fixed tuning (#1375). The
rewind buffer's index of declared segments, with which of them are cached or
being recorded, is a core handle (#1497): the host gives each declared URL an
id, tells the index only what changed, and asks it what to record, evict and
keep. The host keeps the bodies, its player's parser and segment index, the
recording queue and the logs. The HLS recorder's state crosses into the core on each refresh
and comes back with the rewritten playlist. The host resolves segment
references the way its own player does, because the cache is keyed by the
URLs that player requests. Android, the iPhone (Twitch #1630, ABEMA #1745)
and the web and desktop players (#974) have a rewind buffer. The web's ABEMA
live frame reads a manifest's `xs:duration` attributes with the core's
`dash_duration_ms`, as Media3 reads them, before `dash_timeline_retention`,
and keeps the periods `dash_retained_periods` names (#1885).

| Area | Exports | Android adapter |
| --- | --- | --- |
| HLS recorder | `hls_recorder_references`, `hls_recorder_rewrite`, `hls_recorder_report_due` and their records | `NativeHlsLiveRecorder.kt` keeps the state, resolves references with `java.net.URI`, publishes to the cache and logs |
| Rewind buffer | `live_cache_limits`, `dash_period_id`, `dash_period_key`, `live_cache_rendition`, `live_recorded_format`, `live_recorded_rendition_pinned`, `live_cache_record_due_ms`, `live_cache_horizon_ms`, `live_cache_byte_evictions`; the index `LiveCacheIndex` (`live_cache_index_new`, `live_cache_index_apply`, `live_cache_index_summary`) | `NativeLiveSegmentCache.kt` (the bodies, the URL ids and the recording queue), `NativeRecordedRenditionSelection.kt` |
| Live DASH retention | `dash_retention_limits`, `dash_live_window_extension_ms`, `dash_timeline_retention`, `dash_duration_ms`, `dash_retained_periods`, `dash_periods_out_of_sync`, `dash_segment_window`, `dash_segment_range` | `BoundedDashManifestParser.kt` (Media3's parser, segment index and URL templates stay) |
| Player tuning | `native_player_tuning` (buffer durations, the live target range and catch-up speeds, the rewritten playlist cap, the DRM keepalive, playback budgets and the media setup limit), `quality_track_of_format`, `quality_format_limits`, `quality_codec_of_codecs` (a codecs string, for the web's players, #1495) | `BoundedNativePlayer.kt`, `BoundedNativeDashPlayer.kt`, `NativePlaybackBudget.kt`, `BoundedMediaDataSource.kt`, `NativePlayerQuality.kt` |
| Buffering (#1497) | `player_buffer_policy` (media kept ahead, to start and after a rebuffer; `native_player_tuning`'s buffer durations come from it) | `NativePlaybackBudget.kt` through `native_player_tuning`; the web Twitch player and the ABEMA provider frame's player (`player-buffer.ts`, the frame receiving the policy from the app) |
| Playlist admission (#1497) | `hls_playlist_admission` (a playlist starts `#EXTM3U` and asks for no key but `METHOD=NONE`) | `BoundedNativePlayer.kt`'s playlist parser and `NativePlaybackBudget.kt` (`unencryptedHls`); the web Twitch transport (`twitch-shaka-transport.ts`), which fails the feed with unsupported media as Android does |
| Feed gateway (#1630, replays #1623) | `live_gateway_playlist` (a stream's qualities too; with `HlsKeys`, `hls_playlist_references` and `hls_replace_references`), `hls_key_bytes`, `live_gateway_listing`, `live_gateway_retry_ms`, `live_gateway_feed_failure` (by `LiveGatewayRequest`), `live_gateway_speed_add`, `live_gateway_peak_bit_rate` (counting transfers still under way, #1649), `live_gateway_silent_failure` (a provider the player gave up waiting for, #1649), `live_gateway_stalled` and `live_gateway_stall_failure` (a live DASH player that stopped asking for media, #1743), `live_cache_available_bytes`, `LiveCacheOperation::MemoryWarning` and their records | none: Media3 asks Android's own data source; `LiveGateway.swift` on the iPhone resolves references, makes the requests and holds the segments |
| Live DASH as HLS (#1733) | `dash_hls_plan` (a live manifest's playlists, fixed by the first plan, and their segments in the window through every period, each period's nearest representation after a discontinuity and with its own initialization (#1743), numbered across refreshes by their start on the wall clock with `DashHlsState`, so that a period written anew keeps its numbers, timed on the wall clock and admitted by `DashHlsAdmission`; with the rewind buffer, #1745, it declares each window's files for `LiveCacheIndex` and keeps listing, with their numbers and discontinuities, the segments that left the manifest while the buffer holds them or, for a quality not recorded, the recorded one's; a `static` manifest, #1747, is one whole presentation planned once from its start, a template without a timeline counted by its duration, with nothing declared or kept), `dash_hls_multivariant` (with `dash_hls_variant_bandwidths`: room for later periods, #1743), `dash_hls_media_playlist` (under the gateway's names, as `live_gateway_listing` names fragmented MP4, with the newest segments' timeline; a whole presentation's is `VOD` with its end and no dates) and their records, with the number of periods and the newest segment's for Debug notes, as is `dash_hls_over_bandwidth`. A refused plan also names its rule (`DashHlsRule`, a closed name for diagnostics), and a `frameRate` may be one decimal number, as Media3 reads it. Sound representations of one language are bitrate tiers: the multivariant playlist offers the highest of each language only. `dash_hls_refusal_failure` and `dash_hls_cenc_failure` give the gateway's failure for a refused plan or segment, and `dash_hls_init_key` the one licensed key an initialization's tracks need, or none for a clear period's (any other ends the feed) | none: Media3 plays DASH itself; on the iPhone `LiveGateway.swift` serves ABEMA's live channels and broadcast slots' catch-ups through them, with their segments decrypted in memory |
| Playlist names for a log (#1710) | `hls_key_hosts`, `hls_unused_tags` (bare host names and tag names only, never a value) | none: only the iPhone's Debug build uses them, for ABEMA (`AbemaPlaylistNotes.swift`) |
| An ABEMA start's timing for a log (#1749) | `abema_start_step_note`, `abema_start_prepared_note`, `abema_start_request_note` (`AbemaStartStep`, `AbemaRequestTiming`: closed step names and milliseconds only) | none: only the iPhone's Debug build writes them, for a live channel's or a broadcast slot's start (`AbemaPlayback.swift`) |

## Failure journal

`packages/core/src/journal` holds the failure journal (#757, #1380): the
bounded, app-private record of each run's first failure and the failures and
blocked steps after it, in closed vocabulary only. Android keeps it in
`no_backup/failure-diagnostics.tsv`. The core writes version 1 of Android's
text byte for byte, so journals already on devices keep reading without a
migration. The vectors are under `conformance/diagnostics/failure-journal-*.json`;
the decode vector includes a journal in the format the app writes.

| Area | Exports | Android adapter |
| --- | --- | --- |
| Vocabulary | `FailureJournalStage`, `FailureJournalSlot`, `FailureJournalThread`, `FailureJournalRelation`, `FailureJournalCategory`, `FailureJournalOwner`, `FailureJournalMethod`, `failure_journal_vocabulary` | `FailureStage`, `FailureSlot`, … (aliases, `FailureJournal.kt`); `scripts/failure-diagnostics.py` reads the vocabulary vector |
| Records | `FailureJournalFrame`, `FailureJournalFailure`, `FailureJournalObservation`, `FailureJournalRecord`, `failure_journal_limits` | `FailureFrame`, `SafeFailure`, `FailureObservation`, `FailureRecord` (aliases) |
| Categories (#1498) | `failure_journal_transport_category`, `failure_journal_startup_category`, `failure_journal_media_category` (#1560), `abema_readiness_failure_category` | `FailureJournal.kt` (transport evidence, startup refusals and media request failures; platform exceptions keep their native table), `PrototypeActivity` (a retry's ABEMA account check) |
| Provider categories (#1699) | `failure_journal_abema_account_category`, `failure_journal_abema_channel_category`, `failure_journal_abema_bootstrap_category`, `failure_journal_abema_helper_category`, `failure_journal_twitch_auth_category`, `failure_journal_twitch_helix_category`, `failure_journal_twitch_network_category`, `failure_journal_twitch_store_category`, `twitch_network_failure`, and for the iPhone `failure_journal_abema_metadata_category` | `FailureJournal.kt`, `CachedPrototypeAbemaSession.kt`, `AbemaCachedHelperMetadata.kt`, `TwitchDeviceHttpTransport.kt` (its socket exceptions stay native) |
| Stack frames | `failure_journal_frames` | `SafeFailure.capture` passes an error chain's stack elements, at most `failure_journal_limits`' `stack_frames_per_error` of each of `stack_errors` errors |
| Text format | `failure_journal_decode`, `failure_journal_encode` | `FailureJournalCodec` (bytes as Latin-1 characters) |
| Retention, repeats and relations | `failure_journal_apply` | `FailureJournal.recordAll` (fresh record identifiers, file lock, atomic replace) |

Android still maps its own exception classes onto `FailureJournalCategory`
(`SafeFailure.capture`), as the iPhone maps its own errors (`Failures.swift`).

The timing failure journal (`journal/timing.rs`, #1380) keeps the newest 8
timing operations the viewer could not confirm, in
`no_backup/timing-failures.tsv`. Each record holds closed names and numbers
relative to its own window. The core writes and reads version 1
(`tachiai-timing-failures-v1`) byte for byte, so it needs no migration
(`conformance/diagnostics/timing-failure-*.json`):

| Area | Exports | Android adapter |
| --- | --- | --- |
| Records | `TimingFailureKind`, `TimingFailureOutcome`, `TimingFailureSide`, `TimingFailureTarget`, `TimingFailureEvidence`, `timing_failure_evidence_is_valid`, `timing_failure_journal_limits` | The same names, as aliases (`TimingFailureJournal.kt`). The `TimingFailureEvidence(kind, delta, targets)` factory copies the targets and refuses an invalid record |
| Retention | `timing_failure_journal_append` | `TimingFailureJournal.append` (file lock, atomic replace) |
| Text format | `timing_failure_journal_encode`, `timing_failure_journal_decode` | `TimingFailureJournalCodec` |

The playback health journal (`journal/health.rs`, #1380) keeps the newest 24
samples of each viewer slot's health, in `no_backup/playback-health.tsv`. Each
record holds closed names, flags, ages and window-relative positions, and the
sanitized transport record of the feed's last failure. The core writes and
reads version 1 (`tachiai-playback-health-v1`) byte for byte, so it needs no
migration (`conformance/diagnostics/playback-health-*.json`; the decode vector
includes a journal in the format the app writes):

| Area | Exports | Android adapter |
| --- | --- | --- |
| Records | `PlaybackHealthSlot`, `PlaybackHealthReason`, `PlaybackHealthIntent`, `NativeFailureStage`, `PlaybackHealthPlayer`, `PlaybackHealthTransport`, `PlaybackHealthRecord`, `playback_health_record_is_valid`, `playback_health_journal_limits` | The same names, as aliases (`PlaybackHealthJournal.kt`, `NativeFailureDiagnostics.kt`). The transport evidence is the core's `TransportRecord` (`ProviderTransportEvidence.toCore`); `ProviderTransportFailure`, `ProviderTransportPhase`, `ProviderTransportExceptionKind` and `ProviderTransportOperation` are aliases of the core's transport enums |
| Retention | `playback_health_journal_append` | `PlaybackHealthJournal.append` (file lock, atomic replace) |
| Text format | `playback_health_journal_encode`, `playback_health_journal_decode` | `PlaybackHealthJournalCodec` (bytes as Latin-1 characters) |

An invalid record is refused when it is written, not when it is built: the
core's records are plain values, so `PlaybackHealthJournalCodec.encode`
throws instead of the old constructors.

## Feed failures

`packages/core/src/feed` holds the feed-failure engine (#991 phase 3), ported
from Android's presentation rules with their tests turned into vectors under
`conformance/feed`:

| Area | Exports | Android adapter |
| --- | --- | --- |
| Reasons and records | `FeedFailureReason`, `FeedFailure`, `feed_failure_is_valid`, `feed_failure_http_status`, `feed_failure_limits`, `feed_failure_reasons` | `PrototypeFailureReason` (an alias of the core's enum, #1380), `PrototypeFeedFailure`; the failure journal collector's reason vocabulary (`scripts/failure-diagnostics.py` reads `feed_failure_reasons`' vector); the status a failure carries from its request (`failureHttpStatus`); the web's `feedFailureOf` and `playbackFailureView` (the routes and route titles a failure may name, #1357); desktop main's check of the page's failures (`validPageFeedFailure`) |
| Which cause wins | `feed_failure_latch_apply` | `PrototypeFeedFailureLatch` |
| Recovery actions | `feed_recovery_action`, `feed_recovery_action_text` | `FeedRecovery.kt` |
| Messages | `feed_failure_message`, `feed_waiting_message`, `waiting_remaining` and their text functions | Rendered with `Text.render` |
| Provider startup | `provider_startup_failure_reason`, `provider_startup_feed_failure` | `PrototypeFeedFailure.kt` |
| Lost authorization (#1498) | `authorization_lost_reason` | `PrototypeActivity.authorizationFailure` (when the session names no failure of its own) |
| ABEMA preparation (#1498) | `abema_bootstrap_feed_failure`, `abema_helper_state` | `CachedPrototypeAbemaSession` (the helper's timer, cancellation, last request and phase; its reported state); the web's `abema-app-guest.ts` and `abema-app-live.ts` (the guest's deadline, stop, last request and the core's refusals) |
| Provider outcomes | `provider_media_failure_reason`, `twitch_preparation_failure_reason`, `abema_setup_request_event` | `FeedCore.kt` (native media and DRM events), `PrototypeTwitchSession` (preparation phases), `CachedPrototypeAbemaSession` (the helper's setup and license requests); the web's `twitch-feed-failure.ts` and `abema-feed-failure.ts` (the guest's setup requests and the player frame's license request, #1258) |
| Waiting for live shows | `feed_waiting_signal`, `feed_failure_transient_while_waiting`, `feed_failure_rate_limited`, `feed_waiting_apply`, `feed_waiting_jitter_scale` | `FeedWaitingState`; the web's `pair.ts` (its jitter sample) |
| Media responses (#1234) | `provider_media_response_event` | `BoundedMediaDataSource` (which response status is an HTTP refusal); the web's `twitchRequestReason` and `abemaMediaRequestReason` (#1263) |
| Schedule lookups (#560) | `feed_airing_apply` | `FeedAiringLookup` (keeps titles); the web's `pair.ts` (keeps titles) |
| Automatic feed recovery | `feed_auto_recovery_apply`, `media_failure_replaces_fatal_evidence`, `media_transport_evidence`, `feed_playback_sample`, `playback_intent_holds_recovery` | `FeedAutoRecoveryState` (maps Media3 diagnostics); the iPhone/iPad app's `FeedRecovery` (#1651), whose evidence and player samples `media_transport_evidence` and `feed_playback_sample` make; `NativePlayerDiagnostics` (which later failure replaces a fatal error's evidence, #1498); `PrototypeActivity.explicitPlaybackHeld` (#1498) |
| Web session failures (#1380) | `PlaybackFailureStage`, `PlaybackFailureObservation`, `playback_failure_reason`, `playback_failure_observation` | Android's sessions name their reason; the web's `feedFailureOf` and `failureObservation` take the adapter's reason or the core's fallback for the failed step, and enter the latch as Android's `fail(value)` |
| Ended feeds (#553) | `feed_ended_reason` | `FeedEnded.kt`; the web's `app-playback.ts` (`RoutedSession`) |
| Retry intent | `viewer_retry_intent_apply` | `ViewerRetryIntentPolicy` |
| A viewer's recovery decisions (#1308) | `FeedRetryAvailability`, `feed_retry_available`, `FeedRetryOrigin`, `FeedRetryRequest`, `FeedRetryPlan`, `feed_retry_plan`, `FeedRetryBurstAction`, `feed_retry_burst_cancelled`, `FeedFailurePlanInput`, `FeedFailurePlan`, `feed_failure_plan`, `FeedViewerFeed`, `FeedViewerInput`, `FeedViewerPlan`, `feed_viewer_plan` | `PrototypeActivity`: `canRetryFeed`, `requestFeedRetry` (with `onRecoverFeed` and `processWaitingChecks`), `cancelRetryPlaybackIntent`, `failFeed` |
| Configuration change (#993) | `feed_configuration_change` | Not called yet |

Stateful rules are records applied to a list of events
(`*_apply(state, events)`, `None` for a new state), returning the new state and
one outcome per event, so a host keeps its own state and threads. Identities the
host compares (player members, waiting checks, schedule lookups, recovery
requests) cross as host-unique ids. Inputs are normalized: player failures are
categories (`BehindLiveWindow`, `IoUnspecified`, the I/O connection
categories, `Other`, …) whose number is only shown, and media diagnostics are
neutral samples and transport, HTTP and player evidence. Waiting jitter is a
host sample from 0 to 1,000,000, adding at most a tenth of the interval.
Clock arithmetic wraps like Android's `Long` arithmetic, except that a recovery
deadline past the range fails closed.

`ProviderRemoved` ("This provider was removed.") and `StreamRemoved` ("This
stream was removed.") offer no action (user decision 2026-12-03), and an edited
or removed route enters automatic route recovery
([#993](https://github.com/altendky/tachiai/pull/993)); `feed_configuration_change`
gives those outcomes. On Android the route engine detects them during
playback and stops or moves the feeds ([below](#adapter-changes)).

ABEMA's refusals of a broadcast or replay say why (#1753):
`abema_bootstrap_feed_failure` reads the phase the page reports (Android,
iPhone) or the core's refusal of the answer (web, desktop). `AbemaNotFree` is
content not free to this viewer (`SLOT_FREE`, `REPLAY_FREE`; `notFree`),
`AbemaWindowEnded` one past its viewing window (`SLOT_WINDOW`,
`REPLAY_WINDOW`; `windowClosed`), `AbemaRegionRefused` a refused region page
(`SLOT_REGION_PAGE`, `CHANNEL_REGION_PAGE`; the web's region page) and
`AbemaRestricted` ABEMA's other restrictions (`SLOT_RESTRICTIONS` and the
other `REPLAY_*` phases; `ineligible`). None offers an action, waits or starts
automatic recovery, as unsupported media before; the journal names them
(`ABEMA_NOT_FREE`, …). A refused request keeps its HTTP refusal, and a lapsed
Premium (reported as `TIMER_EXPIRED`) its preparation timeout.

The decisions around a failed feed are plans the host carries out (#1308),
with Android's rules:

- **When Retry is offered.** `feed_retry_available`: the viewer can still
  start feeds (no unconfirmed cleanup, its run current) and holds the feed's
  route, or the route engine found every configured route failed and that
  failure stands. The pane offers Retry and Check now only then.
- **What a retry does.** `feed_retry_plan` takes who asks (the pane, the
  user or the route engine's manual retry, a waiting check, an automatic
  attempt). The pane of a waiting feed checks now. A feed a route switch is
  moving is not retried. The user's Retry after every route failed goes to
  the route engine (`UserRetry`); a waiting check or an automatic attempt
  reopens the feed. Otherwise a retry needs an available retry, the
  failure's recovery action (a waiting check needs none) and no retry
  already running. The reopen forgets the replay's remembered position only
  for Play again (an ended replay), ends the automatic retry burst unless it
  is an automatic attempt, and gives the deadline for the old session's
  cleanup: `cleanup_recovery_policy().timeout_ms`, past which playback stops
  as `PlaybackCleanupUnconfirmed`.
- **What ends the automatic retry bursts.** `feed_retry_burst_cancelled`
  (#1315): Play, Pause, losing audio focus, Back to live, a Timing
  adjustment, a marked alignment and the Offset toggle end every feed's
  burst, dropping its pending attempt and starting its count again. A skip
  keeps the pair's relationship and does not; Live and Start over do only
  when they moved the pair and dropped its offset. An automatic attempt
  that has not started its media ends too, while it waits for its previous
  session's cleanup or still checks provider access (Android's account
  check; the web's provider access in its new player's load, whose player
  is retired): the feed stays as it failed, with its failure and Retry.
  Leaving the viewer, also for the background, ends the bursts with its run.
- **What a failure does.** `feed_failure_plan`: the waiting state takes the
  failure only while the feed can be retried and the viewer is open and in
  the foreground; automatic recovery also needs playback not held by a
  pause, focus loss, the background or Stop. An ended replay forgets its
  session position, and a channel's off-air refusal records when it was
  checked.
- **After the failed feed closed.** `feed_viewer_plan`: an unconfirmed
  cleanup fails every running feed with `CleanupFailed` and stops playback
  (`StoppedCleanupUnconfirmed`). The routes are released once every
  selected feed failed, none offers an action or waits, and no route switch
  runs. The route engine applies the same rule to its own feed failures
  (R6) and then names no route for the run's feeds.

A live feed reopens at its live point; only a replay resumes a position
(`replay_resume_target_ms`). The players, cleanup, routes, stored positions
and timers stay native.

The web viewer (and the desktop app, which reuses it) calls the same engine
through the browser module: `feed-failure.ts` maps the web's kebab-case
reasons and its observed failures onto the core's records and latch,
`pair.ts` keeps each feed's waiting state and carries out the retry and
failure plans, including the reopen's cleanup deadline, asks
`feed_retry_burst_cancelled` at the same actions as Android and sends the
route engine host `burstsCancelled` when it says so, and `feed-pane.ts`
shows the core's text. It does not call `feed_viewer_plan`: the route engine
releases the run's routes itself, and the viewer stops when it finds a
cleanup unconfirmed
([differences](implementation-differences.md#feed-failure-reasons-and-waiting-in-the-browser-viewer)).

## Route ownership

`packages/core/src/routes` is the route ownership engine of #991 phase 3, as
designed in `core-route-ownership.md`
([#993](https://github.com/altendky/tachiai/pull/993)): which configured route
each provider operation uses, the startup walk, fail-closed bindings, playback
holds, automatic route recovery (#271) and configuration changes during
playback. It is step 2 of that design's migration plan; Android has adopted
it (step 3) and desktop adopts it next ([below](#adapter-changes)).

| Area | Exports | Android |
| --- | --- | --- |
| Pool, proofs, identities (R1) | `route_pool`, `route_pool_resolve` | `providerRoutePoolSnapshot`, `ProviderRoutePoolSnapshot.resolve` |
| An owner's route kept by a settings change (R12) | `route_pool_repin` | `abemaCatalogRouteKept` (a playing ABEMA feed's account lease) |
| Retryable classification (R3) | `route_transport_retryable`, `startup_rejection_retryable` | `retryableAvailability` |
| A failed startup read's rejection | `abema_startup_read_failure`, `twitch_startup_read_failure`, `provider_startup_rejection` | `AbemaChannelStartupObservation.rejection`, `twitchStartupRejection`; the web's Connection line (`app-accounts.ts`) |
| Recovery trigger, group, walk, pass (R7–R9) | `route_transport_feed_failure`, `route_switch_wanted`, `route_switch_group`, `route_walk_order`, `route_recovery_pass_apply` | The engine, through `ViewerRouteRun` |
| Status and notices (R11, R12) | `route_startup_status`, `route_status_line`, `route_pane_notice` | `providerStartupStatus`, `routeStatusLineText`, `routeNoticeText` |
| Hosting a route (#1379) | `route_startup_status_final`, `route_setup_url`, `route_sidecar_record`, `route_dispatch_limits`, `route_transport_limits`, `route_credential_valid` (#1560) | `ConnectionProfilesActivity`'s setup pages; the web and desktop's final statuses, setup pages, sidecar records and dispatcher limits; the route processes' timeouts, header and connection limits and refusal summaries (#1499, #1560), which the desktop passes to its route-sidecar and route-dispatcher and the Go bridge's tests pin; the local proxy credential rule (`RouteLease`, the desktop's fresh credentials), whose vectors the Go bridge's pattern runs |
| A page's playback events (#1379) | `page_run_event`, `route_run_limits` | The desktop main process's checks of a page's run events, Watch's instances and a run's feeds |
| The engine | `route_engine_apply`, `route_engine_run`, `route_for` | `RouteOwnershipEngine` (one per process), `ProviderRouteStartup`, `ProviderRouteAdmission`, `ViewerRouteRun` |
| A feed moving to another route (#1381) | `route_feed_moving` | `ViewerRouteRun.moving`; the browser's `RouteRuns` feed view (`route-engine-host.ts`) |
| Desktop transport evidence (D6) | `chromium_transport_evidence` | — |
| Android transport evidence | `transport_error_record`, `transport_record_evidence`, `route_connect_answer`, `routed_request_failure` | `providerTransportEvidence`, `RoutedHttpsConnection`'s failure record; the platform's exception classes stay a native mapping to `TransportExceptionKind` |
| Apple transport evidence (#1651) | `url_error_kind`, `url_session_call_phase`, `url_session_connect_status` (#1640) | `RequestEvidence.swift`, which passes a `URLSession` error's code and which times its metrics have |
| A routed request's own rules | `routed_connection_limits`, `routed_timeout_ms`, `routed_request_header_valid`, `routed_request_method` | `RoutedHttpsConnection` |
| Route host allowlists | `route_purpose_hosts`, `route_provider_hosts`, `route_host_list_valid`, `route_host_match` | `RoutePurpose.allowedHosts`; the Go route bridge keeps its own matcher (`internal/hostmatch`), tested against the same vectors in `conformance/routes` |
| Startup stops (R2) | `route_startup_terminal_phase`, `route_startup_stop_replaces` | `ProviderRouteStartup`'s stops after the engine dropped its scope |
| Shared effective route (R5) | `shared_route_compatible` | `effectiveRoutePlan` |
| Engine sharing | `route_engine_lease`, `route_engine_timings`, `route_configuration_names` | `RouteEngineOwner`; a playing viewer's settings check |
| A lease's own requests | `route_open_url_valid`, `route_open_allowed`, `route_purpose_isolated`, `route_purpose_progressing` | `RouteSession.open`, `RoutedHttpsConnection` |
| Route refusal lines (#1500) | `route_refusal_line` | `RouteRefusalLog`; desktop writes no refusal lines |
| External links (#1500) | `external_open_allowed` | none on Android, which opens links with intents; the desktop's window-open handler (`policy.ts`) reads a link as a WHATWG `URL` does |
| A native host's mechanism bounds (#1500) | `native_host_limits` | route DNS, backend close and lease IPC (`RouteSession`, `RouteLease`), `ProgressingMediaResponse`, `NetworkEgressScope`, `ProviderRouteOwnerReads`, `ProviderStartupScopeCleanup`, `FailureJournalWriter`, `boundedHttpsGet`, route file reads, the browser diagnostic budgets and the developer probes; the web and desktop have none of these mechanisms |

### Engine

The engine follows the feed engine's convention: the host keeps a
`RouteEngineState` value and calls
`route_engine_apply(capabilities, state, steps)` (`None` for a new engine),
where each step is `{ nowMs, event, queries }` and each result lists the
effects to carry out in order and the answers to the queries.
`route_for(state, query)` answers a query alone; `route_engine_run` starts
from a new engine and is the vectors' form. The engine never reads a clock or
branches on a platform: `RoutingCapabilities` (granularity and the shared
effective route per service) are the only switches.

| Platform | ABEMA | Twitch |
| --- | --- | --- |
| Android | `perInstance`, shared effective route | `perInstance` |
| Desktop | `perService` | `perService` |
| Plain web | `perInstance`, every saved route `runnable: false` | the same |

The design's sketch is refined where the bindings or the walk require it:

- Ids are host-unique numbers. Scopes, bindings, runs and feeds are the
  host's (nonnegative); attempt, switch and exhausted-record ids come from the
  engine's counter, and a switch's own startup walks use negative scope ids.
- `ScopeOpened` names the service, `ScopeWalk` carries the owner read for its
  first gate, and `ScopeGate` may gate a `TryRoute` before the host runs it. A
  scope for an instance missing from the settings is revoked at once (Android
  cannot construct one).
- `FailFeeds` carries the feed engine's `FeedFailure`, built with
  `provider_startup_feed_failure` and `RoutesExhausted`'s named routes, so
  failure text stays `feed_failure_message`'s. There is no separate exhausted
  notice; `Notice` is only "Now using"; the pane and status line come from
  `route_for(Feed)`.
- `FeedFailed` covers every feed stop: a run releases its holds when every
  feed has failed, none has a recovery action (`feed_recovery_action`) and none
  is waiting. `PlaybackPaused` holds back switches (R7, R12); a removed
  provider or stream still stops at once. `ProfileDeleted` is a snapshot with
  that profile missing.
- Recovery passes and the multi-instance walk compare configurations (the
  group key without the service, which the pass key carries), so the same
  rules apply across instances (D3).
- A clock that goes backwards stops an active switch (`Cancelled`) and drops
  queued ones rather than extending their deadlines.

Vectors are in `conformance/routes` (the repository's vector root, rather than
the design's `packages/core/tests/vectors/routes`):

| Suite | Cases | Derived from |
| --- | --- | --- |
| `pool.json`, `pool-resolve.json` | 14, 11 | `ProviderRoutePoolTest` |
| `pool-repin.json` | 8 | R12's unchanged-route rule, on `pool.json`'s pools |
| `transport-retryable.json`, `startup-rejection-retryable.json` | 72, 36 | `ProviderTransportFailureTest`, `ProviderRouteStartupTest` |
| `startup.json` | 53 | `ProviderRouteStartupTest` (walk and classification; lease, receipt and threading cases stay Kotlin) |
| `binding.json` | 17 | `ProviderRouteAdmissionTest`, with cancellation as a cancelled read and races as event orders |
| `plan.json` | 13 | `ProviderInstanceRoutePlanTest` and `prepareRoutes` |
| `transport-feed-failure.json`, `switch-wanted.json`, `switch-group.json`, `walk-order.json`, `recovery-pass.json` | 39, 7, 8, 7, 6 | `FeedRouteRecoveryTest` |
| `recovery.json` | 28 | New: `PrototypeActivity`'s switch orchestration, which has no Kotlin tests |
| `holds.json` | 4 | PR #980's hold cases, now Android's whole-run release; changes during playback are in `config-change.json` |
| `config-change.json` | 26 | New (R12, D5) |
| `startup-status.json`, `status-line.json`, `pane-notice.json` | 12, 8, 9 | `providerStartupStatus`, `FeedRouteRecoveryTest`; each case has `text` |
| `startup-status-final.json`, `setup-url.json`, `sidecar-record.json`, `dispatch-limits.json` | 11, 2, 37, 1 | The web and desktop's statuses, setup links and `routes.test.mjs` |
| `page-run-event.json`, `run-limits.json` | 39, 1 | Desktop `routes.test.mjs` (`validRunEvent`, `validRunFeeds`, `validStartupInstances`) |
| `chromium-transport.json` | 27 | New (D6 candidates) |
| `transport-error-record.json`, `transport-record-evidence.json`, `connect-answer.json` | 15, 2, 10 | `providerTransportEvidence`, `RouteRefusalLog` |
| `routed-request-failure.json` | 84 | `RoutedHttpsConnection`'s failure record and diagnostic category |
| `routed-connection-limits.json`, `routed-timeout.json`, `routed-header-valid.json`, `routed-request-method.json` | 1, 8, 17, 16 | `RoutedHttpsConnectionTest` |
| `engine-apply.json`, `route-for.json` | 3, 7 | The host-kept state and queries |
| `startup-terminal-phase.json`, `startup-stop-replaces.json` | 16, 8 | `ProviderRouteStartup.terminalPhase`, `stopDetached` |
| `shared-route-compatible.json` | 9 | `ProviderInstanceRoutePlanTest` (R5) |
| `engine-lease.json`, `engine-timings.json`, `configuration-names.json` | 15, 1, 1 | `RouteEngineOwnerTest` |
| `open-url-valid.json`, `open-allowed.json`, `purpose-isolated.json` | 6, 184, 17 | `RouteSession.open` |

The message suites' English, including the approved R12 wordings ("The route
{name} changed. Reconnecting…", "The route {name} was removed. Trying
{next}…"), is the core's (`route_startup_status_text`,
`route_status_line_text`, `route_notice_text`).

### Differential check

`RouteEngineDifferentialTest` (`:app`) runs the pool, retryability and startup
vectors against Android's Kotlin classes (`providerRoutePoolSnapshot`,
`ProviderRoutePoolSnapshot`, `ProviderTransportEvidence`,
`ProviderStartupRejection` and `ProviderRouteStartup`, driven step by step) and
requires the Kotlin results to equal the core's expected values, including
every proof and identity. The trigger vectors (`switch-wanted`,
`transport-feed-failure`) run on the feed failures and transport evidence the
viewer sends with `FeedFailed`. Every `route_engine_run` suite also runs
through Android's process-wide facade (`RouteOwnershipEngine`), which must hand
each effect to its scope's or run's owner, in the engine's order. Cases it
skips, each named in the test:

- D4: a route kind the build cannot run (Android runs every kind);
- a scope for an instance that is not configured (Android's capture throws
  before a scope exists);
- an unconfirmed cleanup replacing an earlier stop (Android reaches it only
  through its native lease receipts).

`FeedAutoRecoveryState` is already the feed engine's adapter, so it has no
independent Kotlin behaviour to compare. Android no longer has its own
recovery group, walk order or pass (`FeedRouteRecovery.kt`'s former
`routeSwitchGroup`, `routeWalkOrder` and `FeedRouteWalk`), so the
`switch-group`, `walk-order` and `recovery-pass` suites are no longer compared
with Kotlin; they are the engine's, and `ViewerRouteRunTest` checks grouping
(D3) and each R12 change through the viewer's run.

The engine differs from Android before it on purpose, with approval; Android
now behaves as the engine does:

| Change | Android before the engine | Engine |
| --- | --- | --- |
| D3 group shared routes | A switch moves one instance's feeds (identity includes the instance); a later instance's walk can never match | Feeds of every instance on the same configuration move together; later instances are limited to the first one's configuration |
| R12 configuration change | A switch's pool change stops with `Revoked`; owner-bound requests fail closed for good | An unchanged route is re-pinned; an edited route reconnects first; a removed route walks the current list; a removed provider or stream stops its feeds; a change during a walk restarts it |
| D4 unrunnable kinds | Not applicable | Skipped like a missing profile |
| D2, D5 `PerService` | Not applicable (desktop) | Walk limited to routes every setup configures; a held selection is reused; disagreeing setups refuse a new walk |

### Adapter changes

The Android change (the design's step 3) is done. Steps 1 to 3 kept every
existing Kotlin entry point and test; steps 4 to 6 add the approved visible
changes:

1. `providerRoutePoolSnapshot` takes its proofs and identities from
   `route_pool`; `retryableAvailability` and `ProviderStartupRejection.retryable`
   call the core.
2. `FeedRouteRecovery.kt` renders `RouteStatusLine` and `RouteNotice`
   (`routeStatusLineText`, `routeNoticeText`), with the two R12 wordings; its
   other thin wrappers are retired with step 5.
3. One engine per process, `RouteOwnershipEngine.process`, behind a facade
   that holds one lock only while `route_engine_apply` or `route_for` runs and
   carries out effects after releasing it. Each effect goes to its owner: the
   step's caller receives its own, and the facade hands every other one to the
   startup scope or viewer run that registered for it (a deadline tick, a
   settings change another worker read, a switch's completion). Owner reads
   are full settings snapshots (`captureRouteSettings`, read twice like a pool
   capture and cached by store revision in `ProviderRouteOwnerReads`), read and
   applied under one lock so the engine never sees an older snapshot after a
   newer one. `ProviderRouteStartup` opens its scope from the settings it reads
   and is revoked when its captured pool is not the current one; it keeps its
   lease receipts, `CancelAttempts` signalling, cleanup confirmation, quarantine
   gate and deadline alarm, and loops `ScopeWalk` → `TryRoute` →
   `AttemptResult`. The engine's wake-ups deliver `Tick`.
4. `ProviderRouteAdmission` is `BindingOpened`/`BindingChecked`/
   `route_for(Binding)`: the ABEMA catalog and account connections and the
   Twitch catalog connection supply the instance's routes they read (the
   captured pool), and any change to that pool refuses for good. A binding
   keeps an engine of its own, since it needs only its instance's settings.
   `ProviderInstanceRoutePlan` still checks ABEMA's shared route before account
   readiness; when the viewer opens, `PlaybackStarted` revalidates each
   instance's selected route against a fresh read (R5, R6).
5. `PrototypeActivity`'s switch fields (`routeSwitch`, `pendingRouteSwitches`,
   `routeTries`, `exhaustedRoutes`, `routeWalk`) are the engine's run
   (`ViewerRouteRun`): `failFeed` sends `FeedFailed` with the feed engine's
   decision, a paused or held viewer sends `PlaybackPaused`, a feed that plays
   again sends `FeedReady` and a minute of it `FeedHealthy`, and each effect
   maps to the previous code (`FailFeeds` → `failFeed`, `RetireFeeds` →
   the switch's feed retirement and `cachedCleanup`, `StopRoute`/`StartRoute`
   → closing or creating the run's `RouteSession`, `RetireScopes` → retiring
   startup scopes, `ReadSettings` → a settings read, `AwaitScopeCleanup` →
   `ProviderStartupScopeCleanup.awaitReady`, `TryRoute` → the existing ABEMA
   and Twitch startup attempts on a `ProviderRouteStartup` built on the
   engine's scope, `ApplySharedRoute` → `webRoute.install`, `RetryFeeds` →
   `routeSwitched`/`requestFeedRetry`, `StopViewer` → `stopToPicker`,
   `Notice` → the "Now using" notice, `Diagnostic` → the `routeSwitch` log
   line). Status lines and panes come from `route_for(Feed)`.
6. Visible changes (user decisions 2026-12-03): feeds on one configuration
   switch together whichever instance they belong to (D3), and R12. While a
   run plays, the viewer reads the settings every three seconds
   (`SettingsObserved`), and any other settings read in the process reaches it
   too; a configured stream gone from its instance's list sends
   `StreamRemoved`. An unchanged route is re-pinned to its instance's new pool
   and the viewer's later preparations and account checks bind to it;
   `AbemaEpisodePlaybackOwnership` and a playing Twitch feed's connection
   (`TwitchCatalogRunOwner`) follow the run's owner instead of refusing after
   any pool change.

Not yet checked on a device: a route switch with the debug route fault
trigger, D3 with two instances on one saved route, and each R12 change while
playing (edit, removal and reordering of routes, profile deletion, provider
and stream removal).

The desktop change (step 4) loads the Node build in Electron main and runs the
engine with `perService` capabilities; the host (`route-engine-host.ts`, in
the web sources so the plain web shares it) queues events and keeps the
engine's state:

1. The renderer sends full ordered route lists per instance (configuration
   keys derived in main from the saved profiles) instead of `assign`'s
   first-route summary; `route_for(Service)` replaces the
   `'system'`/route id/`'conflict'` assignment and drives the dispatcher
   table, `blocks(url)` and the providers' identities after every step.
2. Provider attempts run in main, not in the renderer: a saved route's
   attempt asks its sidecar for a tunnel to a provider host, and System
   network is admitted as it is. `StartRoute`/`StopRoute` start and stop
   sidecars; `RouteStarted` and `RouteStopped` are queued back as events;
   `ScheduleWake` becomes a `setTimeout` that queues `Tick`.
3. PR #980's `holds`, `postponed`, `moving` and `hold`/`release` IPC are
   replaced by the run's events (`PlaybackStarted`, `FeedReady`,
   `FeedFailed` with the feed engine's burst decision, `FeedHealthy`,
   `PlaybackPaused`, `StreamRemoved`, `UserRetry`, `FeedsRetired`,
   `PlaybackStopped` on navigation, renderer loss and destroy) and the R12
   rules.
4. Chromium errors and main's refusals map through
   `chromium_transport_evidence`, settled against observed errors (D6); the
   pane, notice and status text come from the same structured values.
   [Implementation differences](implementation-differences.md#route-engine-on-web-and-desktop)
   describes the mechanisms.

The plain web runs the engine on its page with every saved route
`runnable: false`, replacing the `routes[0] === 'system'` checks with bindings
and scope results.

The WebAssembly module grew from 675,836 to 1,548,099 bytes with this engine,
mostly serde conversion of the engine's state and event types; the workspace
builds it without size optimization.

## Route transfer

`packages/core/src/route_transfer` holds everything of
[sending a route to another device](route-transfer.md) (#2041) except the
socket, the service discovery, the timers and the screens: the code, the QR
text, the framing, the SPAKE2 exchange, confirmation, sealing, the
acknowledgement and the Receive screen's cap of five wrong codes. The host
supplies every random byte (a 32-byte seed per sender session and per
Receive), so the core needs no system randomness and its tests reproduce.
The session and the Receive are opaque handles that print no fields; the
configuration leaves the core only through
`reveal_route_transfer_configuration` and the code through
`reveal_route_transfer_code`. Vectors in `conformance/route-transfer` cover
the code, the QR text and the framing, and the first step of each handle;
whole exchanges, tampering and the cap are in the Rust tests, as a vector
cannot carry a handle from one call to the next.

| Area | Exports | Android adapter | Apple adapter | Web and desktop adapter |
| --- | --- | --- | --- | --- |
| Limits and discovery | `route_transfer_limits` (code life, step timeout, frame and configuration size, wrong codes, seed and code random bytes), `route_transfer_discovery` (`_tachiai-route._tcp`) | `RouteTransfer.kt` (timeouts, seeds, code life); `AndroidRouteTransfer.kt` (`NsdManager` service type) | `RouteTransfer.swift` (timeouts, seeds, code life; the `NWListener` service's and `NWBrowser`'s type) | not used yet |
| The code and the QR text | `route_transfer_code_generate`, `route_transfer_code_normalize`, `route_transfer_qr_text`, `route_transfer_qr_parse` | `RouteTransferController` (typed code, QR text for the Receive screen, scanned QR text); the Receive's codes come from the core's Receive, so `route_transfer_code_generate` is unused | `RouteTransferModel`, the same way; `route_transfer_code_generate` is unused | not used yet |
| Framing | `route_transfer_frame`, `route_transfer_frame_scan` | `RouteTransferChannel` over the socket | `RouteTransferChannel` over an `NWConnection` | not used yet |
| An attempt's session | `route_transfer_sender_start`, `route_transfer_session_next`, `route_transfer_session_receive`, `route_transfer_session_state`, `route_transfer_session_close`, `reveal_route_transfer_configuration` | `runRouteTransferSession`, `sendRouteTransfer` | `runRouteTransferSession`, `sendRouteTransfer` | not used yet |
| The Receive screen | `route_transfer_receive_start`, `reveal_route_transfer_code`, `route_transfer_receive_state`, `route_transfer_receive_accepts`, `route_transfer_receive_session`, `route_transfer_receive_end`, `route_transfer_receive_renew_code`, `route_transfer_receive_close` | `RouteTransferReceiver` (one connection at a time, code renewal) | `RouteTransferReceiver` (the same, on an `NWListener`) | not used yet |

## Catalog paging

`packages/core/src/catalog` holds the Find streams listing rules (#991
phase 3), ported from Android's `StreamManagementController` with its tests
turned into vectors under `conformance/catalog`:

| Area | Exports | Android adapter |
| --- | --- | --- |
| Limits | `catalog_limits`, with the search field's length, the retry countdown's redraw interval and the most collections (#1555) | `MAX_DISCOVERY_*`, `DISCOVERY_SEARCH_UNITS`, `DISCOVERY_RETRY_TICK_MS` (`CatalogPaging.kt`), `CatalogCapabilities` and `CatalogPage` |
| A catalog's IDs and continuations (#1555) | `catalog_collection_id_valid`, `catalog_child_group_id_valid`, `catalog_cursor_valid` | `CatalogCollection`, `CatalogQuery`, `validCatalogChildGroupId` (`ProviderCatalog.kt`) |
| Pages, rebuilds, failures and the next page | `catalog_page_apply` | The Find streams session's browse, next page and failures |
| The listing's end | `catalog_page_tail`, `catalog_page_end_text` | `StreamManagementScreen` end of the listing |
| Child lists and kept tabs | `catalog_navigation_apply` | The Find streams session's children, tabs and search |
| Failure text | `catalog_failure_notice`, `catalog_failure_text`, `collection_episodes_failure`, `collection_episodes_failure_text` | `catalogFailureExplanation`, `collectionEpisodesFailureMessage` |
| A collection's Episodes | `collection_episodes_apply`, `collection_episodes_footer`, `collection_episodes_footer_text` | `PickerCollectionEpisodes` (`CollectionEpisodes.kt`), `CollectionEpisodesPage` |
| Other lines | `CatalogAccess`, `CatalogNotice`, `catalog_access_text`, `catalog_metadata_refresh_text`, `catalog_notice_text` | `StreamManagementScreen`, `StreamManagementController`, `CollectionEpisodes` |
| Replay lengths (#672) | `replay_length_next`, `replay_length_accepted`, `replay_length_finish`, `replay_length_limits` | `ReplayLengths.kt` (`ReplayLengthCache`, `ReplayLengthRequests`), `AbemaMetadataRuntimeCoordinator` (`replayLengths`) |
| Tabs, child lists and Twitch's list access (#1382) | `abema_catalog_labels`, `twitch_catalog_labels`, `twitch_catalog_access`; `twitch_catalog_denied_labels`, Twitch's one "All" tab while the instance is not the app's (#1492) | `AbemaChannelCatalog`, `AbemaScheduleCatalog`, `AbemaSeriesChildrenCatalog`, `AbemaCollectionKind`, `TwitchProviderCatalog.capabilities`, `TwitchLocalVideoImportCatalog` (denied) |
| Find streams' choices (#1382) | `catalog_listing_kind`, `catalog_back_line`, `catalog_child_heading_text`, `catalog_retry_line`, `catalog_link_notice`, `catalog_add_refusal` | The Find streams session's children and Add by link, `StreamManagementScreen` notice and heading |
| A list's access, Retry and search (#1555) | `catalog_listing_access`, `catalog_access_failure`, `catalog_retry_action`, `catalog_search_input` | The Find streams session's access, refusal, Retry and search; `StreamManagementScreen` Search |
| The Find streams session (#1555) | `find_streams_start`, `find_streams_next`: the shown listing and its entries, Back steps and kept tabs, stale continuations and rebuilds, Retry without a working route, the link dialog, writes, background replay lengths and which actions wait | `StreamManagementController`, which reads, writes and publishes for it |
| Tachiai's own Twitch titles (#643, #1382) | `twitch_unavailable_title`, `twitch_unchecked_video_title` | `twitchUnavailableTitle`, `twitchUncheckedVideoTitle` (`TwitchProviderCatalog.kt`) |

- **Identity.** Entries are compared by `CatalogResourceKey`: provider, kind,
  identity and intent, exactly. A listing shows each key once; a page adds its
  new keys after the shown ones, and a repeated key keeps its first place and
  row.
- **The 500-result rule.** A listing shows at most 500 entries. More than
  500, or exactly 500 with another page, is truncated: the first 500 stay and
  no continuation is offered.
- **Continuations.** A page whose next continuation is the one its request
  sent is refused as a temporary failure.
- **The next page** (#1179) is read as the user nears the end of the
  listing: one of its last `near_end_entries` (5) entries, or its end, is on
  screen, by scrolling or by focus moving down on a remote or keyboard. Hosts
  report `NearEnd`; the core requests the next continuation once
  (`requested`) and requests nothing more until it is answered. A failed next
  page, including a refused or rebuilt one, is kept as `failed` and is not
  read again automatically; `RetryPage` reads it again after a temporary
  failure or a rate limit (the host waits for the retry time). The listing's
  rows stay usable while the next page is read.
- **The listing's end** (`catalog_page_tail`) shows nothing while a next page
  waits or is read, the failed next page with Retry catalog in place, or that
  the listing ended: complete ("No more items.") or truncated (the 500-result
  notice), in `catalog_page_end_text`.
- **Rebuilds.** A provider may discard the shown listing's continuation, as
  Android's adapters do when another query or lookup runs. Its next page then reads
  the listing again from its first page until it lists more than was shown,
  ends or is truncated; the shown rows stay meanwhile. A rebuild refuses a
  continuation it received before and stops after 500 pages. An entry repeated
  across its pages keeps its place and takes the later row.
- **Failures** keep the shown entries, except lost access and a refused
  continuation of the shown listing (`InvalidInput` with a cursor, outside a
  rebuild). Those clear every listing, Back step and kept tab listing.
- **Without a working route** (#1709) Find streams' lists are refused. A page
  that tries its provider's routes tells the session when none worked
  (`NoRoute`). Until one does, Retry catalog is offered beside any failure of
  the lists and asks the host to try the saved routes again in their order
  (`FindRoute`), while the list shows that it loads. When one works, the
  session loads as when the page opened; when none does, the same failure
  shows again. Another Retry meanwhile waits for the same search. Choosing
  another list or closing the page stops it, and nothing starts it by itself.
- **A collection's Episodes** (#550, #622) list newest first, one page at a
  time. A read takes the listing's single-use continuation: More reads after
  it, and the newest page or a failed read discards it. While a read runs,
  another read of the listed group is ignored; choosing another group
  clears the listed episodes and replaces the read, whose late answer is
  ignored. A later page adds its new episodes after the listed ones, each
  listed once where it was first read; the listed group is the provider's,
  or else the one asked for while the collection still offers it. A
  failure keeps the episodes and offers no next page. The footer shows
  "Loading episodes…" or "Loading more episodes…" while a page is read,
  Retry after a failure or when nothing is listed, and More while another
  page follows. Hosts keep the entries and requests: Android and desktop
  also check the account before a first page, which a browser, without a
  saved ABEMA account, does not.
- **Navigation.** At most 8 child lists stack. Choosing the shown tab again,
  outside a child list or lookup and when not loading, reloads it. Leaving a
  tab keeps its own listing: the first Back step under a child list,
  otherwise the shown listing unless it is still loading with nothing shown.
  The 17 most recently kept tab listings remain.
- **Replay lengths** (#672). A listing owner asks for up to 20 listed
  broadcasts at a time whose length is neither known nor tried since the
  listing loaded, each once. It keeps the answered lengths of broadcasts it
  asked for that are 1 second to 7 days. An answer to a current request moves
  on to the listing's next broadcasts; a cancelled one tries again those
  still unknown; a request that never reached the provider, or failed as
  temporary or for lost access, tries all of them again; any other failure
  leaves them tried. Hosts keep the lengths and the tried broadcasts.
- **Find streams' choices** (#1382). A child list's Back names the listing it
  was opened from: its heading for a child list, the tab's title, or else
  the lookup results, search results, items or results; its heading is the
  provider's prefix for the item's kind ("Items under" otherwise) and the
  item's title. The notice offers Retry when the configured streams could
  not be read, and Retry catalog after the shown listing's temporary,
  rate-limited or access failure, or a refused input before the catalog's
  lists were read. Add by link names an already configured stream first,
  then the stream limit, then another provider's stream; the stream limit
  shows before a link is resolved too, while no other message or failure
  does. A refused link reads as the catalog's invalid input, with or
  without a connected account, and a Twitch video imported without one
  takes `twitch_unchecked_video_title`.

Hosts keep the entries, frames and requests. Each call passes the keys of the
shown listing (Android builds the state from its snapshot each time); a
`listed` outcome names each entry by its source (`previous` or `page` with an
index), and navigation outcomes name the tab listings to keep and forget. Tab
ids are the host's own (`@all` is Android's All tab).

The web's Episodes (`app-collection-episodes.ts`) call the same exports as
Android's `PickerCollectionEpisodes`, with each episode's provider service as
the key's provider.

The web and desktop Find streams (`app-discovery.ts`) is a second host of the
same session, with each entry's provider service as the key's provider: it
reads, writes and renders for `find_streams_next`, as Android's controller
does. The configured streams come from the setup, which the session is told
of again with `StreamsChanged` when they change elsewhere; the capabilities
are answered once the accounts have checked each list's access, and a change
in them (a list's access checked again, such as after the account is forgotten)
loads the session again, as Android's load does. Add link's
dialog and the configured streams' Remove and reorder use the session too
(without accounts only Add link does, by the shared model's link parsers). An
`IntersectionObserver` on the listing's fifth-last entry reports nearing the
end, and keyboard focus stays on the same control as rows are added. The core
loads with the page's WebAssembly module; Find streams shows its progress bar
until it is ready.

## Timing

`packages/core/src/timing` holds the timing engine (#991 phase 3, #973),
ported from Android's media and presentation rules. Its vectors under
`conformance/timing` were recorded from the core calls Android's existing
unit tests make (each case is named after its test), so they pin the behavior
those tests assert:

| Area | Exports | Android adapter |
| --- | --- | --- |
| Neutral input | `TimingSample` (ready, play requested, playing, a `PlaybackSpeed` category, live/dynamic window, clocks), `FeedSample`, `FeedSide`, `SeekOutcome` | `TimingCore.kt` maps `NativeTimingSnapshot` (Media3 state 3 is `ready`) |
| AVPlayer's clocks (#1606, #1731) | `av_player_sample` (`AvPlayerReading` to `TimingSample`) and `av_player_live_edge` (carried between readings), not yet observed on a device: see [AVPlayer](#avplayer) | none; `AVFeedPlayer.swift` on the iPhone |
| Live windows and the 6:00 limit (#618, #895) | `live_rewind_span_ms`, `behind_live_ms`, `live_delay_ms`, `live_delay_room_ms`, `live_delay_exceeded`, `configured_live_start_ms`, `stale_live_resume`, `oldest_resume_plan`, `oldest_resume_notice`, `outside_live_window`, `play_plan` (#1377) | `NativeLiveRewind.kt` |
| Play (#1558) | `play_next` | `NativePlay.kt`, `NativeMixedPair.play`, `PrototypePlaybackController.play` |
| Advance (#660, #707) | `relative_nudge_plan`, `nudge_delay_limited`, `live_forward_room_ms`, `live_forward_exceeded`, `full_step_available` (#1377) | `NativeRelativeNudge.kt`, `NativeMixedPair.shift` |
| Mark (#973) | `marked_alignment_plan`, `event_marks_apply`, `mark_alignment`, `event_mark_notice`, `mark_receipt`, `mark_dispatch`, `mark_receipt_check` (#1377), `timing_settlement` (#1558) | `NativeMarkedAlignment.kt`, `NativeEventMarks.kt`, `NativePairViewer.kt` |
| Building delay (#618) | `delay_build_plan`, `delay_build_recorded_ms`, `delay_build_need_ms`, `delay_build_remaining_ms`, `delay_build_countdown`, `delay_build_pane_text` (#1495), `delay_build_anchor`, `delay_build_poll`, `delay_build_adjust` (#1495), `delay_build_next`, `delay_build_restored_view` (#1558) | `NativeDelayBuild.kt`, `NativeMixedPair.kt` |
| Rejoining a retried feed (#737, #1495) | `rejoin_waits`, `rejoin_ready` | `PrototypeActivity.playReadyFeeds`, `PrototypePlaybackController.rejoin`; the web's `PairFixture` retry |
| Skip, Live and Start over (#655, #660, #961) | `pair_skip_plan`, `live_plan`, `replay_start_plan`, `skip_plan_drift`, `behind_live_point_ms`, `live_skip_range` | `NativePairSkip.kt` |
| Timing steps and marked alignments (#1377) | `timing_step_next` | `NativeMixedPair.shift`, `NativeMixedPair.shiftRelative`, `NativeMixedPair.alignRelative`, `NativeMixedPair.pollTiming` |
| Moving the feeds together (#1299) | `pair_move_next` | `NativeMixedPair.moveTogether`, `NativeMixedPair.pollSkip`, `PrototypePlaybackController.seekSingle` |
| Resuming after a held transaction (#1299) | `transaction_resume_next` | `NativeMixedPair.resumeTransaction` |
| Back to live (#1299) | `live_catch_up_plan`, `live_catch_up_next` | `NativeLiveRecovery.kt`, `NativeMixedPair.catchUp`, `PrototypePlaybackController.catchUp` |
| Seek-preview tiles (#673, #1383) | `scrub_sheet_geometry_valid`, `scrub_tile_at`, `scrub_tile_bounds`, `scrub_sheets_to_fetch`, `scrub_preview_limits` | `ScrubPreviews.kt`, `ScrubPreviewLoader.kt`; the web's `ScrubPreviewLoader` (`scrub-previews.ts`) |
| Transport (#655, #660) | `playback_clock`, `transport_position`, `behind_live_position`, `skip_amount`, `viewer_hidden_key`, `viewer_media_skip_ms`, `viewer_media_command` (#2043, the Apple apps' remote commands; Android TV's `ForegroundPairMediaSession` still applies the same rules itself), `viewer_media_state` (#2043), `viewer_scrub_step_ms`, `viewer_scrub_assistive_step_ms` (the iPhone app; Android's `SeekBar` steps itself), `viewer_tap_apply`, `skip_refusal`, `live_notice` | `ViewerTransport.kt` (key codes), `PrototypeActivity.publishPairTransport` |
| Replay positions (#655, #747) | `replay_position_key`, `replay_position_keys`, `valid_replay_position_key`, `replay_resume_target_ms`, `replay_resume_seek_ms` (#1495), `remembered_replay_position_ms`, `pair_offset_resume_baseline_ms`, `pair_offset_restores_after_resume`, `start_over_moves_only_replays`, `replay_resume_notice`, `start_over_notice`, `replay_position_saver_apply`, `replay_resume_load_apply` | `ReplayPositions.kt`, `ReplayResumeLoad.kt` |
| Pair offsets (#897) | `pair_offset_identity`, `pair_offset_orient`, `compare_timeline_evidence`, `pair_offset_clock_point`, `pair_offset_restore_delta_ms`, `pair_offset_retry_apply`, `pair_offset_drift_apply`, `pair_offset_deviation_apply`, `pair_offset_session_apply`, `pair_offset_session_view`, `pair_offset_requested_delta_ms`, `timing_step_withdraws_play` (#1612), `pair_offset_restore_step` (#1308), `pair_offset_timeline_check` (#1377) | `PairOffsetPreference.kt`, `PairOffsetTimeline.kt`, `PairOffsetRetryEstimate.kt`, `PairOffsetDriftObserver.kt`, `PairOffsetDeviationGuard.kt`, `PairOffsetSession.kt`, `PrototypeActivity.processPairOffset` |
| Settling a held move | `settle_tolerance_ms`, `settle_expired`, `target_settled`, `skip_target_settled`, `timing_target_problem`, `buffered_continuation_clock`, `can_continue_buffered`, `delay_build_progress`, `delay_build_restore_shift_ms`, `delay_build_reanchor_target_ms`, `delay_build_resumed` | `NativeMixedPair.kt` |
| A player's rate (#1558) | `playback_speed` | `TimingCore.kt`; the web's `viewer-transport.ts` |
| Constants | `timing_constants` | Android's constants, each read from the core (#1377) |

Pair and timing-anchor tokens cross as host ids (`TokenIds` gives the same
object the same id), and a pair offset command as an `instance`, so a command
adjusted while a delay builds is a new command, as before. A pair offset
message the host wrote itself (for example "Returned to live; …") is
`HostReason { id }`, its text kept by the host. Replay and pair offset keys are
SHA-256 of the same length-prefixed public identity Android hashed, so stored
records keep their keys; the core carries its own SHA-256 rather than a
cryptography dependency. `NativeMixedPair`'s Play, building delay, Timing,
Mark, move, catch-up and resume transactions are the core's step machines; it
checks admission, holds, seeks, plays and reports what its players did.

A building delay is `delay_build_next` (#1558): the hold, the seek back over
the recorded history, each poll, a Timing step's adjustment, the resume, and
how the build ends (complete, paused, refused, moved, stopped) with its
statuses and the settlement it leaves. A skip or Live plans on
`delay_build_restored_view`, the held feed as if it had kept playing. Only
Android builds a delay (UX-026).

A Timing step, a direct shift or a marked alignment (Mark, the Offset
control, a saved offset's restore or recovery) is the core's step machine,
`timing_step_next` (#1377), with Android's behaviour on Android and the web.
A Timing step moves the one feed `relative_nudge_plan` selects by the whole
step, checked again on fresh samples before it holds (`full_step_available`,
the live delay limit, the feed's own clock); a direct shift moves the named
feed; a marked alignment makes `marked_alignment_plan`'s correction, which
can split it across both windows. A plan that needs more recorded history
builds a delay instead on a host that can (Android, #618); the web has no
live rewind buffer and refuses it. Otherwise the host holds both. A marked
alignment plans again on the held feeds and reads each moved feed just before
seeking it, so each target is confirmed on its own clock. Only the exact
target sought is accepted; anything else pauses both with the step's status.
Once every seek is accepted the requested total takes the movement, and the
host polls until each target settles within its tolerance or the settle
limit passes. Both then resume through `transaction_resume_next` if both were
playing, and the host records a timing settlement with the movement.
Android's `NativeMixedPair` and the web's `pair.ts` hold, seek and report
each step; the web seeks each target as a window position, as it does for a
move.

Moving the feeds together for a skip, scrub, Live or Start over is the
core's step machine, `pair_move_next` (#1299), with Android's behaviour. A
pair plans while both play, holds both, plans again on the held feeds and
moves only if the plans agree (otherwise it names why and resumes them). It
then seeks each target in turn, as an absolute window position, and accepts
a reply only for that exact target. If one is refused it returns every feed
already asked, the refused one included, to its start point, pauses both and
names the feed. The requested offset is unknown while the seeks are made and
afterwards only if a return was refused. A single feed is sought at once,
without a hold, and keeps its play state. A held pair's move then polls
(`SettlePoll`, `SettleRead`) until both feeds are held ready at their targets,
within the settle limit, and resumes both through `transaction_resume_next`
if they were playing. The machines give each status the move leaves,
including every settle and resume failure. Hosts hold, seek, play and report
what their players did, each step as one action in Android's order:
Android's `NativeMixedPair` and `PrototypePlaybackController`, and the web's
`pair.ts`, which reports the target each browser player plans for the
difference from its position (it has no absolute seek).

`transaction_resume_next` is the resume after a held transaction, Timing,
Mark, a skip or a pair's Back to live, on Android and the web (#1328). It
checks admission and the settle limit, requests audio focus, reads each feed
again, then plays each targeted or continuing feed in turn, A before B,
naming the first failure (#1299).
Each host reports admission from its providers (Android's feed sessions'
`canContinue`, the web players' `admitted`), so a transaction a provider no
longer admits ends with the same authorization status. A Timing step or Mark
settles by the core's `target_settled` and `settle_expired` and checks a
marked target with `timing_target_problem` before resuming, as
`NativeMixedPair` does. Play is the step machine `play_next` on both (#1558):
it reads the feeds, resumes one at its oldest recorded point, has the host
retire a feed outside its live window and starts again for the other, requests
audio focus, checks admission again right before the players, and pauses every
feed if one refuses. Play during a Timing step, marked alignment or move
first cancels it and pauses both feeds on both hosts (#1599); a feed still
seeking then refuses the Play as not ready. Pause cancels it too (#1612). Both
hosts report the cancellation to `timing_step_next` (`Canceled`), which says
whether a marked alignment's requested total still stands. A Timing step the
viewer asked for (Advance, Mark, the Offset control) withdraws the play request
while it holds both feeds, even one that resumes once it settles
(`timing_step_withdraws_play`), so the system's Play/Pause key plays then, on
Android TV's media session and the web's `navigator.mediaSession` alike. The web has no audio focus to request and answers that
step at once; it asks both browser players together, inside the user's
gesture. Play's checks are `play_plan` (#1377): every
feed the transport controls must be ready, so a pair does not play one feed
while the other buffers. Android passes Media3's ready state; the web passes
"not seeking", because a paused browser element may hold back buffering until
it plays, while Media3's paused player keeps buffering. A Timing step is a
full step by `full_step_available` before Android holds; a live feed behind
its window start may step forward into the window on both (user decision,
2026-12-09). Play on a live feed paused past its oldest recorded
point resumes it at `oldest_resume_plan`'s targets and shows
`oldest_resume_notice` on both. A feed still outside its window
(`outside_live_window`) fails as `LiveWindowExpired` and the other plays on
alone. A saved offset's restore, the Offset control and a recovery are marked
alignments on both, with Mark's statuses; a restore whose feeds were both
playing resumes through `transaction_resume_next` as well.
The second Mark's alignment waits for the pair's next timing settlement with
exactly its movement on both (#1377: `mark_receipt`, `mark_dispatch`,
`mark_receipt_check`); the web records a settlement as Android does, when a
Timing step or marked alignment settles.

Back to live for one feed is `live_catch_up_next` (#1299), Android's
catch-up: it holds every participant (both feeds of a pair, or the one feed),
plans again, seeks the feed to its player's own live default position, then
polls until the participants are held ready with the feed live in its window,
within the settle limit, and resumes what was playing. `live_catch_up_plan`
is the plan that enables Back to live. Its `CatchUp…` and `BackToLive…`
statuses are the same on every platform.

The Timing panel's requested total ("Requested A relative to B") is the sum
of the movements the viewer asked for, kept by each platform's pair
(`NativeMixedPair`, `pair.ts`). What a dispatched pair offset command adds to
it is `pair_offset_requested_delta_ms`: its movement, except a recovery after
a feed moved on its own, which restores the relationship and adds nothing
(user, 2026-12-03). A Timing step that adjusts a recovery while it builds
delay adds only the step.

The web viewer takes its replay and live transport and remembered replay
positions from these exports (#956): `viewer-transport.ts` maps players and
keys into the core's values, `pair.ts` carries out the plans and the saver,
and the viewer shows the core's text. A web host passes `-(2^53 - 1)` for
`START_OVER_MS`, which is beyond the safe-integer range. Its Advance and Mark
(#973) take their plans, the marks and the Mark line from the core as well:
`pair.ts` samples both feeds, dispatches the planned targets and keeps the
marks' state, and the viewer shows the core's Mark line. Its moved-feed
recovery takes the deviation guard's rules from the core
(`pair_offset_deviation_apply`, wrapped by `PairOffsetDeviationGuard` in
`pair-offset.ts` as Android wraps it), and `pair.ts` feeds it both feeds'
samples. Its pair offset session runs on the core's engine
(`pair_offset_session_apply`, wrapped by `PairOffsetSession` in
`pair-offset.ts` as Android wraps it), including the recovery's plan, and
the Timing panel shows the core's lines. The browser has no timeline
evidence and settles each command itself: a completed command is its
dispatch and its settlement, the browser's only settlement revisions.

When a saved offset is restored is the core's too (#1308):
`pair_offset_restore_step` decides on each poll whether the deviation guard
runs and whether the session plans its startup restore or, after a feed
retry once both feeds play, its restart. A host without an advertisement
signal reports none, one without building delay never waits for both feeds
to play first, and one without timeline evidence passes no correction to the
session. Each viewer run's flags around its session are the core's too
(#1557): `pair_offset_run_apply` keeps loading, the superseded startup
restore, the lost baseline, a restore waiting for both feeds to play and the
incident's restore, and returns the session, estimate and retry intent calls
each event makes. `pair_offset_run_readback` gives the Timing readback.
Android's `PairOffsetRun` and the web's `PairOffsetRun` keep the restore
opt-out in the core's retry intent (`viewer_retry_intent_apply`), as
Android's `ViewerRetryIntentPolicy` does, with the same inputs. An automatic
retry restores the offset only if it was applied when the feed first failed.
Cancelled retry bursts (`feed_retry_burst_cancelled`) clear that, and a
manual retry sets it.

A feed's preparation is the core's `feed_prepare_step` on Android's viewer
tick. It covers:

- the resume rule: only a replay slot whose player shows a replay resumes,
  `feed_prepare_resumes`;
- the live window wait and its `LIVE_POSITION_FAILED` deadline;
- the seek checks.

The web opens and resumes its feeds asynchronously and applies the same
resume rule and live window check.

The Mark vectors (`conformance/timing/mark`) are not recordings: their
inputs are those of Android's `NativeMarkedAlignmentPlannerTest` and
`NativeEventMarksTest`, and their results the core's. Android's adapters call
the same exports, and its existing tests of both pass unchanged. The Mark
line carries the marked estimate as signed milliseconds (`offset_ms`,
positive when A is ahead); its text rounds it half up to tenths of a second,
which each platform writes with the locale's decimal separator (Android with
`String.format("%.1f")`).

## Viewer

`packages/core/src/viewer` holds the viewer's composition rules (#991),
ported from Android's viewer, with vectors under `conformance/viewer`:

| Area | Exports | Android adapter | Web and desktop adapter |
| --- | --- | --- | --- |
| A feed's pane and recovery button | `feed_pane`, `feed_pane_text`, `feed_pane_action_text` | `viewerFeedPane` (`ViewerFeedPane.kt`), from `PrototypeActivity`'s feed state | `feedPane` (`feed-pane.ts`) |
| The Timing panel's pair offset controls | `pair_offset_readback_view`, `pair_offset_readback_text`, `pair_offset_toggle_text`, `pair_offset_toggle_state_text` | `ViewerPairOffsetReadback.view()` | `pairOffsetView` (`pair-offset.ts`) |
| A feed's quality: requests, the chooser, the Quality panel's fields and message, Status's lines | `quality_request_valid`, `quality_fits_display`, `quality_resolve`, `quality_readback`, `quality_choices`, `quality_field`, `quality_details`, `quality_track_text`, `quality_request_text`, `quality_scope_text`, `quality_choices_text`, `quality_field_choose_text`, `quality_field_readback_text`, `quality_field_capability_text`, `quality_message_text`, `quality_details_text`, `quality_sdk_default_text`, `quality_sdk_default_details_text` | `NativeQualityCore.kt` conversions; `resolveNativeQuality`, `NativeQualityRequest`, `NativeQualitySnapshot.details`, `ViewerQualityReadback.core`, `NativePairViewer`'s Quality panel | `PlayerQuality` and the conversions (`quality.ts`), `qualityDetails` (`viewer-status.ts`), the Quality fields (`shared-viewer.ts`) |
| AVPlayer's quality (#1623) | `av_player_quality` (`AvPlayerQualityReading`, with the gateway's qualities and the requests, to `QualityDetailsInput`), not yet observed on a device | none: Android reads Media3's tracks (`NativePlayerQuality.kt`) | `AVFeedPlayer.swift` (iPhone) |
| The stage: the mix's gains, opening mix and Centre, where the feeds, bars and panel sit, the floating feed's position, tap and drag (#1495), and brief notices and where they sit | `viewer_mix_valid`, `viewer_mix_gains`, `viewer_mix_nudge`, `viewer_mix_default`, `viewer_mix_centre`, `two_feed_bounds`, `floating_default`, `floating_from_drag`, `feed_tap_action`, `feed_drag_started`, `viewer_panel_space`, `viewer_side_sheet`, `viewer_sheet_width`, `viewer_sheet_cap`, `viewer_overlay_plan`, `viewer_pane_insets`, `viewer_notice_timing`, `viewer_notice_place`, `viewer_notices_next`, `viewer_notice_text` | `TwoFeedMix`, `FloatingPosition`, `twoFeedBounds` (`TwoFeedViewerState.kt`); `viewerOverlayPlan`, `viewerPaneInsets`, `viewerNoticePlace`, the sheet functions and `ViewerStatusNotices` (`ViewerOverlayLayout.kt`); `NativePairViewer`'s panel space, pane gestures and status notice | `gains`, `pairBounds` and the opening mix and floating position (`pair.ts`); `viewer-layout.ts`; the pane gestures and Centre (`shared-viewer.ts`); a player's starting volume (`starting-volume.ts`); `ViewerStatusNotices` (`viewer-status.ts`) |
| The Status panel's playback line and adjustment line | `skip_hold_refusal`, `marked_alignment_refusal`, `relative_nudge_refusal`, `pair_adjustment`, `viewer_status_text`, `skip_hold_refusal_text`, `pair_adjustment_text` | `NativeMixedPair` and `PrototypePlaybackController` keep a `ViewerStatus` (`statusMessage`) and render it as `status`; `NativePairViewer`'s Status and adjustment lines | `playStatus`, `pauseStatus`, `timingStatus`, `markStatus`, `adjustmentText` (`viewer-status.ts`); the status a skip, Live or Start over leaves (`pair.ts`, `moveStatus`) |
| Skips, Live and Start over while a move settles | `viewer_transport_next`, `viewer_transport_settling`, `viewer_transport_shown_ms`, `viewer_transport_notice_text` | `NativePairViewer` `requestSkip`, `goLive`, `startOver` and `refreshTransport` | `requestSkip`, `goLive`, `startOver` and `renderTransport` (`shared-viewer.ts`) |
| What the transport bar, Live and Start over follow, and the scrub bar's pending choice | `viewer_navigation`, `viewer_scrub_next` | `NativePairViewer` `navigation`, `refreshTransport` and the scrub bar's listeners | `navigationState` (`pair.ts`); the scrub bar's listeners and `renderTransport` (`shared-viewer.ts`) |
| What Back closes in the viewer, and what it does from Watch | `viewer_back_step`, `viewer_back_action` | `NativePairViewer.handleBack`; `viewerBackAction` (`ViewerBack.kt`) | the Escape key (`shared-viewer.ts`), whose other layers unwind through `viewer-history.ts` |
| Which controller runs the transport, what it offers and the status a change leaves | `viewer_transport_mode`, `viewer_transport_offer`, `viewer_transport_mode_status`, `viewer_transport_playing` | `PrototypePlaybackController` `setMember` and `play`; `NativePairViewer`'s Timing steps, Mark and adjustment line | `transportMode` and `autoPlay` (`pair.ts`); the status, Timing steps, Mark and adjustment line (`shared-viewer.ts`); `playStatus`, `pauseStatus` (`viewer-status.ts`) |
| What a lost or connected audio output does to the feeds (#1659; Android phones and tablets, iPhone and iPad) | `AudioOutputEvent`, `AudioOutputAction`, `audio_output_action` | `PrototypeActivity.audioOutputLost`, from `NativePlaybackAudioGroup`; the iPhone's `Watch.outputChanged`, from `DeviceAudio` | Not used: not part of the decision |
| What each control shows: Play/Pause, the Advance steps, Mark and ⋯ More's items | `viewer_controls` | `NativePairViewer` `refresh`, `refreshTimingStep` and `showMore` | `viewerControls`, `render` and `renderTransport` (`shared-viewer.ts`) |
| The viewer's own labels, accessibility names and lines; the Status panel's layout; the scrub and skip readouts | `viewer_text`, `viewer_timing_steps_ms`, `viewer_status_line_text`, `viewer_status_details_text`, `scrub_target_text`, `skip_flash_text` | `NativePairViewer`; `ViewerTimingStep` (`TwoFeedViewerState.kt`) | `shared-viewer.ts`, which fills the page's blank labels and "Stop playback?" (`picker_text`) when it mounts |
| When the controls hide, the viewer's gesture timings, and the scrub preview's size and place | `viewer_interaction`, `viewer_controls_auto_hide`, `scrub_preview_size`, `scrub_preview_place` | `NativePairViewer` `hideControls`, `showControls`, the nudge buttons, `onMeasure` and `placePreview` | `render`, the nudge buttons, the pane gestures, the tap state and `placePreview` (`shared-viewer.ts`) |

- **Which pane text wins.** The route engine's notice during a switch or
  configuration change, an account check, waiting for the show (while the
  feed can be retried), a retry in progress ("Retrying automatically (attempt
  2 of 3)…" for an automatic one), the failure with what automatic recovery
  does next ("Retrying automatically shortly…", or that it stopped), resuming
  a remembered replay position, then "Preparing this feed…". A prepared feed
  shows its video. A waiting channel's program title and Android's own ABEMA
  account messages are host text.
- **The button** only accompanies a message: a moving feed's disabled
  "Retrying…", Check now for a waiting feed, the failure's own action, then a
  retry's disabled "Retrying…". Actions are disabled while a retry runs. No
  other viewer action holds a retry: a retry that replaces a feed held by a
  Timing adjustment ends that adjustment unsettled.
- **Quality.** A request is Auto or one track with a closed codec and
  bounded numbers (the web's stores check a request's shape themselves and
  a test keeps them equal to `quality_request_valid`). Among the current content group's supported tracks
  within the player's limits, only a track no other track repeats is
  offered or matched, and the first 24 are offered with the rest counted. A
  request is Auto, waiting for tracks, requested (its track is unique and
  selectable, which the web's audio-first rule decides), or unavailable. A
  feed's session override wins over its stream's saved default. The field
  reads "Actual Video: …" for the format played, and the panel's message
  (saving, saved, reset, failed, refused) follows each field's capability
  line. Status lists the first 24 tracks the player reports. A track's
  codec from its codecs string and the limits a reported format keeps are
  the core's (`quality_codec_of_codecs`, `quality_format_limits`, #1495;
  the web's `formats.ts` keeps a tested copy, which the ABEMA provider frame
  uses too). A video larger than the display, also when the display may be
  turned, is not offered (`quality_fits_display`, on Android and iPhone).
  Other track limits, the store and its parsing stay native.
- **The stage.** A pair's mix keeps one feed at the overall volume and
  attenuates the other by the balance; a single feed plays at the overall
  volume, and a muted feed is silent. Portrait stacks A over B at their
  natural heights; landscape fills the viewer with the primary feed and
  floats the other at a Small, Medium or Large share of the width, within
  the range the visible bars and panels leave. Timing and Quality reserve
  space (while Fit is on, and always in portrait); Audio and Status float
  over the video. A panel is a right side sheet from 640 dp in landscape,
  otherwise a bottom sheet. Geometry is in the host's whole pixels, computed
  in single precision with Android's rounding; the web passes CSS pixels at
  a density of 1. Only a host with a floating-size menu passes a size other
  than Medium (UX-009 is unconfirmed; the web has no such menu). A brief
  notice shows a new pair status or a feed becoming ready or unavailable,
  for 3 s; an owner announcement stays first while it shows. The
  announcements are host text.
- **Transport status.** A `ViewerStatus` names what Play, Pause, Timing,
  Mark, skips, Back to live and building delay reported, with its
  parameters: the feed, the outcome, the remaining delay, and whether the
  pause that followed a refusal held ("both paused") or was refused ("pause
  refused; Stop required"). The pair's words differ from those of a lone
  available feed (`ViewerStatusScope`), as Android's controller words them.
  Hosts keep their other transactions and set the status as they run; the
  core gives the status a skip, Live or Start over leaves (`pair_move_next`),
  why Mark or a Timing step moved nothing before holding, and the adjustment
  line. Seconds are written as
  Kotlin writes a `Double` ("2.0", "-0.25"). The statuses carry no decision
  of their own, so `status-text.json` pins each one's English through
  `viewer_status_text` itself.
- **Transport controller.** `viewer_transport_next` decides what a skip,
  Live or Start over press does while this viewer's own move settles or an
  adjustment holds the pair. Skips pressed while a move settles add up and
  flash where they would land; Live pressed then runs next and keeps later
  skips queued behind it; Play or Pause drops queued presses; Start over
  waits only while the pair is held; and an otherwise idle press while
  busy says “Wait for the current adjustment to finish.” Hosts read their
  players for the inputs and carry out the action; Live without a position
  row runs the single live feed's Back to live on both (#1299).
- **Transport bar** (#1376). `viewer_navigation` picks the bar's feed: a
  pair's primary feed, otherwise the other one, or a single view's feed, among
  those that can show their position. A replay's bar is its position within
  its duration, and a live feed's spans its window to its live point. A feed
  its player cannot seek has no bar, and while a selected live feed has none
  there is no transport. Start over follows the bar of a view with no live
  feed, and in a replay-and-live view moves the first replay alone. Live
  shows in a view with a live bar, and in a single-feed view whose live feed
  has none; it is at live when a move to live would keep the pair's offset
  and move at most 3 s, or without a bar when the live feed is within 3 s of
  its live point.
- **Scrub bar** (#1376). `viewer_scrub_next` keeps the pending choice: a
  press shows it at once and commits on release (also when the platform
  cancels the press); Left and Right step by `viewer_scrub_step_ms` from the
  pending choice or the bar's position; a key or assistive technology's
  choice commits on Select, after `scrub_commit_idle_ms` without a change or
  when focus leaves, and Back abandons it. A live choice keeps its distance
  behind live as the window moves, unless a finger holds it. A commit is a
  skip by the distance from the bar's feed's current position. Hosts keep the
  commit timer the core asks for.
- **Back** (#617, #1376). "Stop playback?" handles its own Back; then Back
  closes the menu, abandons a pending scrub, closes the panel and hides the
  controls, in that order (`viewer_back_step`). With nothing open it asks
  "Stop playback?", also while Watch still checks provider connections; the
  preparation page stops without asking, and only the idle picker leaves the
  app (`viewer_back_action`). The web's other layers are browser history
  entries, a mechanism of its own.
- **Transport mode.** `viewer_transport_mode` decides which controller runs
  the transport (UX-027): a pair's while both of a pair's feeds are ready,
  otherwise the single-feed controller over the one ready feed, as Android's
  `PrototypePlaybackController` holds a `NativeMixedPair` only while both
  members are attached. `viewer_transport_offer` gives its statuses' scope
  and whether Timing's steps, Mark and a requested adjustment are offered (a
  pair's only); skips, Live and Start over stay, and a pair missing a feed
  refuses them, naming it. `viewer_transport_mode_status` is the status a
  change of mode leaves: "No playable feeds.", the one feed's prepared or
  playing words, or a pair's "Prepared paused; press Play." A pair that forms
  while its first feed plays keeps that feed's words until Play runs for
  both, and `viewer_transport_playing` words what Play then reports.
- **Controls** (#1304). `viewer_controls` gives each control's visibility,
  enabled state, label and state for accessibility, as `Text`. Play/Pause is
  enabled while a feed is attached and reads Pause while play is requested
  or playback is busy, except during a pair skip's hold, which keeps the
  requested state; a press pauses while either holds. The Advance steps
  need a pair with both feeds ready; while busy they stay enabled and
  focusable but dimmed, read "Adjustment in progress", and the host ignores
  their presses (#617). While a delay builds they are not busy, and each
  row reads whether it adds to or reduces the delay (#618). Mark reads
  "Mark" or "Marked" and is held while busy. ⋯ More lists Start over (held
  while busy), Playback status, Quality, the layout toggle (not on a
  television), Swap primary feed (a pair's), each live feed's Back to live
  and Stop both or Stop playback. Hosts pass neutral observations: which
  feeds are attached, the requested play state, playback and pair busy, a
  skip hold, the side a delay builds behind, the marks and their labels.
  The shown controls hide 4 s after the last press while play is requested
  and nothing covers them: no panel, menu or "Stop playback?", no focused
  control and no pending scrub (`viewer_controls_auto_hide`, #1376). A held
  mix nudge repeats every 150 ms. Android keeps its system long-press,
  double-tap and touch-slop values; the web uses `viewer_interaction`'s
  500 ms hold, 300 ms double tap and 8 px slop in their place. The scrub preview is 16:9,
  192 dp wide or a third of the viewer's width, above the position row,
  centred on the pending position and 8 dp inside the bar (Android, and the
  web viewer in the desktop app, which counts a CSS pixel as a dp).
  Focus, the views and the items only one platform has (Android's setup
  item and Translate text in video) stay native.
- **Labels** (#1376). `viewer_text` words the rest of what the viewer shows
  itself, in Android's wording: the bars, panel titles, Audio's readouts
  and mute buttons, Timing's rows and steps (`viewer_timing_steps_ms`),
  Status's Copy and note, Quality's note and Save/Reset, a television's
  floating feed menus, and every control's accessibility name. Feed labels
  and texts the host already rendered are host text.
  `viewer_status_details_text` lays out the Status panel (the audio warning
  and status, the adjustment, then each feed's "A route:" and "A quality:"
  lines), and `viewer_status_line_text` is the line its brief notices
  follow. `scrub_target_text` is the scrub bar's pending "→ …" and
  `skip_flash_text` a skip's "+10 s · …" flash.
- **Pair offset controls.** The toggle reads "Offset: On", "Offset: Off" or
  "Apply offset", with its state for accessibility and what it asks for; the
  readback lists the offset value and the applied offset in seconds (trailing
  zeros removed, a full stop, as Android wrote them), whether the value is
  retained, the marked timestamps' timeline check, an update or
  unavailability and the session's line. The host also disables the toggle
  while its pair is busy.

Hosts keep their retries, waiting checks, route runs and sessions. The web's
route runs (`route-engine-host.ts`) report each feed's move and automatic
retry burst with its route line and pane notice. Both pair offset sessions
are the core's, and their host reasons (such as "Waiting to restore the
previous offset after feed recovery.") are host text.

## Picker

`packages/core/src/picker` holds the source picker's rules (#991 phase 3),
ported from Android's selection with its tests turned into vectors under
`conformance/picker`:

| Area | Exports | Android adapter | Web and desktop adapter (`app-picker.ts`) |
| --- | --- | --- | --- |
| Feeds and transitions | `PickerAssignments`, `PickerSlot`, `PickerChoice`, `PickerEpisode`, `picker_assignments_apply` | `ConfiguredFeedAssignments` (`assign`, `assignEpisode`, `resolvedIn`) | `pickerAssign`, `pickerAssignEpisode`, `pickerSetupRead`, `pickerApply` |
| Former built-in entries | `configured_legacy_id`, `picker_legacy_twitch_live` | Not yet (`configuredLegacyId`, `legacyTwitchLiveSource`) | The model's web setup migration |
| Playable identities | `picker_playback`, `picker_playback_kind` (live or replay, #1497), `picker_playback_provider`, `picker_feed_playback`, `picker_collection_episodes` | `supportedConfigured*` predicates, `collectionEpisodesSupported`, `ConfiguredPlaybackFeed` (its check) and `PickerFeed.native` (#1559) | `pickerPlayable` (Watch's check in `BrowserAppPlayback`), `pickerPlaybackKind` (replay positions and recovery's live flag), `pickerCollectionEpisodes` |
| Selection and episode resolution | `PickerStream`, `PickerInstance`, `PickerCapabilities`, `picker_selection` | `resolveConfiguredPrototypeSelection` | `pickerSelection` |
| Status and Watch | `PickerSelectionFailure`, `picker_status`, `picker_selection_failure_text`, `picker_status_lines`, `picker_messages`, `PickerPlaybackBlock`, `picker_playback_block`, `picker_recovery_body` (#1559), `picker_recovery_closing_body` (#1690) | `PrototypeSourcePicker` (`configuredSelectionMessage`, `pickerStatusLines`), `PrototypeActivity` (`showPicker`, `updateRecoveryState`, `showRecoveryDialog`) | `pickerStatusLines`, `app-main.ts` (`render`, `showRecovery`) |
| Rows and Episodes page (#1559) | `PickerChosenEpisode`, `PickerStreamRow`, `picker_stream_row`, `collection_episodes_lines` | `PrototypeSourcePicker` (its rows and `CollectionEpisodesPage`) | `app-main.ts` (`renderSources`, `renderEpisodes`) |
| Cleanup recovery | `CleanupRecovery`, `cleanup_recovery`, `cleanup_recovery_code`, `cleanup_recovery_text`, `cleanup_recovery_policy` | `PrototypeRecoveryKind` (its cleanup categories' code and message), `updateRecoveryState`, `CachedViewerCleanupCoordinator.end` (timeout) and its proxy clear (`proxy_clear_ms`, #1498) | `app-main.ts` (`recovery`); desktop main's route stop timeout (`RouteManager`) |
| Playback notices | `PlaybackNotice`, `playback_notice_text`, `playback_stopped_text`, `viewer_stop_notice` | `PrototypeActivity` (`noticeLine`, `stopToPicker`, `viewerStopNotice`) | `app-main.ts` (`playbackLine`), `BrowserAppPlayback.watch` (an engine stop's line) |
| Restart relays and preparation (#1381) | `restart_relay_text`, `restart_relay_limits`, `restart_message_shown`, `picker_restore_failed_text`, `preparing_feeds_text` | `PlaybackRestartActivity`, `MainProcessRestartActivity`, `RestartRelay.kt` (with the old process's exit wait, the relays' poll and the journal flush, #1498), `PrototypeRecoveryKind` (`PICKER_RESTORE_FAILED`), `PrototypeActivity` (the preparation page) | not used (no restart relay or preparation page) |
| Feed labels (#1381) | `viewer_source_label`, `viewer_feed_label` (with the model's `provider_display_names`) | `PrototypeActivity` (`sourceLabel`) | `BrowserAppPlayback` (each feed's stream label, through `app-config.ts` `displayNames`), `shared-viewer.ts` (`label`) |
| Removed streams (#1381) | `ConfiguredStreams`, `configured_stream_removed` (only a stream deleted from its instance's readable list stops its feed; an edited link and an unreadable setup or list keep it) | `PrototypeActivity.processRouteSettings` | `BrowserAppPlayback.watch` (`configurationChanged`) |
| Live status | `PickerLiveStatus`, `PickerLiveState`, `PickerLiveEvent`, `PickerLiveRequest`, `picker_live_apply`, `picker_live_visible`, `picker_live_status_text`, `picker_live_lookup` | `PickerLiveStatuses` (`PrototypeActivity`, `PrototypeSourcePicker`) | `PickerLiveStatuses` (`app-live-status.ts`, `app-main.ts`) |
| Watch in the background | `WatchPhase`, `WatchBackground`, `WatchLine`, `watch_background`, `PickerDestination`, `watch_navigation` | `PrototypeActivity.onPause` (`watchPhase`), `onResume` (`resumeLine`); its other activities pause it | `app-main.ts` (`onAppForeground`, `navigate`), `BrowserAppPlayback.background` |

- **Cleanup recovery.** An unconfirmed cleanup blocks Watch until the app
  restarts. `cleanup_recovery` raises a route's category before playback's;
  the host keeps the first category raised. A cleanup still running
  `cleanup_recovery_policy().timeout_ms` (20 s) after it began is
  unconfirmed. Android's other recovery category, a picker restore failure,
  stays Kotlin. The dialog's title stays in each platform; its explanation
  is `picker_recovery_body`: what the incident left behind, the category
  line (`playback_notice_text`'s `RecoveryDetails`) and, after a failed
  restart, `RestartFailed`. On iPhone and iPad, where Restart closes the app,
  it is `picker_recovery_closing_body` with `RecoveryDetailsClosing`.
  `picker_playback_block` gives the picker's
  recovery line (the incident's `PlaybackBlocked`, or `RouteStoppingWait`
  while a route or cleanup is still stopping), whether Recovery options is
  offered, and whether anything holds playback.
- **Playback notices.** The picker's lines about Watch, stops, recovery, the
  saved setup and the A/B choices are `PlaybackNotice`s. A stop the route
  engine imposes (`ViewerStop`) maps through `viewer_stop_notice`: an
  unconfirmed cleanup names playback while a playing viewer retires feeds,
  otherwise the route. The web confirms retirement as it happens, so it
  always names the route. `playback_stopped_text` adds "Playback cleanup
  reported a failure." after a stop whose cleanup failed.
- **Live status** (#1223). Each Twitch channel (a broadcaster, or a login
  alias, not one Refresh found unavailable) shows its live status instead of
  its saved availability: `Checking` from when the picker is shown until its
  check answers, then `Live` or `Offline`, or `Unknown` when the check or the
  alias's lookup fails. One trigger rule serves every platform (user
  decision, 2026-12-06): hosts report facts (`Setup` for a setup read,
  `Shown` for the picker coming to or leaving the front, `Watch` for Watch
  starting or ending, paused included), and the core checks when the picker
  becomes visible (`picker_live_visible`: shown, Watch inactive), every
  channel without a current result. A setup read while visible checks only
  channels not shown yet; leaving the picker abandons the running checks.
  Each check is one request per instance, which the host reads with
  `twitch_live_batches` and `twitch_live_ids_step`, resolving aliases first,
  and answers with `Resolved`, `Batch` and `Ended`. A result counts only for a
  running check that asked for it, so a late answer never replaces a newer
  check or the viewer's result (`Viewer`). A live or offline result less than
  a minute old stays current. The state is never saved. Its labels are
  `picker_live_status_text`: "checking…", "live", "offline" and "status
  unknown".
- **Watch in the background** (#1249). When the app leaves the foreground
  (Android's activity pauses; desktop's window is hidden or minimized or the
  web's tab is hidden; a covered window is not), `watch_background` decides
  from where Watch is and the picker's line (`WatchLine`): a start is
  abandoned and the startup line cleared (#1262), while an open "Stop
  playback?" stays open, an open viewer
  stops and the picker shows `StoppedInBackground`, and Android's account
  handoff keeps waiting. Returning starts nothing again; the picker's live
  status and the account section decide their own checks. Going to another
  screen, `watch_navigation` keeps Watch for Episodes and its return to the
  streams (part of Android's picker) and applies `watch_background` for
  Providers, Routes and Open-source licenses (other activities on Android,
  which pause the picker's).
- **Transitions.** The A and B feeds are independent and may name the same
  stream. Checking another stream replaces a feed's stream and clears its
  episode; checking the same stream keeps it. Unchecking the feed's stream,
  or its chosen episode (by identity, not title), empties the feed. There is
  no default pair.
- **Removed streams.** When the setup is read, a feed whose stream is gone,
  or listed more than once under its instance, becomes empty and is never
  substituted, so Watch is not blocked by a stale choice. An episode stays
  only while its stream still holds the same collection.
- **Selection.** Only set feeds are checked, A before B, and the first
  failing rule fails the whole selection: the stream exists once under its
  instance, the instance exists once, the stream belongs to the instance's
  provider, a collection offers episode choice, the stream is not known to be
  unavailable (an offline Twitch broadcaster may still go live), the instance
  has a route, and the identity selects a provider path the host has. Both
  feeds empty is `MissingChoice`.
- **Episode resolution.** A configured ABEMA series or exact season never
  plays itself: it plays the ABEMA episode or broadcast chosen under that
  very collection (#550, #622), with its collection and title, or fails with
  `EpisodeRequired`.
- **Capabilities.** Episode choice (Android: API 28 and an episode lister)
  and the ABEMA episode, channel and broadcast paths are host flags; a
  missing path refuses its streams as `Unsupported`.
- **Watch** is enabled when the selection is ready, the setup was read and
  nothing else holds playback. The selection's reason shows once the setup
  was first read, followed by "Provider setup must be read successfully
  before playback." when it could not be read. The web's own setup saves in
  flight also hold Watch, without a line (`picker_playback_block`'s
  `saving`); Android saves setup in its other screens and reads it again
  when the picker returns, holding Watch until it is read.
- **Messages and rows** (#1559). `picker_messages` puts the saved setup's
  message in place of the latest playback message, then the A/B choices'
  message. `picker_stream_row` gives a configured stream's lines under its
  title: a collection the host lists episodes of names each feed's chosen
  episode or asks for one (and offers Episodes ›), another collection says
  to choose a stream in Providers, a channel shows its live status while it
  has one, and any other stream its known saved availability.
  `collection_episodes_lines` gives the Episodes page's status while a load
  runs (the account check on Android and desktop; a browser has none), its
  failure once it ended, and that a load found no episodes.

Hosts keep their streams, instances, saved selection and storage, and pass
identities as `CatalogResourceKey` (intents by Android's names, for example
`COLLECTION`). A ready feed names its stream by index in the streams passed
in. The vectors' `text` pins the core's English for each reason
(`picker_selection_failure_text`, `picker_status_lines`). The identity grammars catalog
adapters and imports use (`validAbema*`, `validTwitchCatalogId`) remain
Kotlin until the phase 2 resource identity moves in. Swapping the primary
feed is the viewer's layout, not a picker rule, and stays native.

The web picker, which the desktop app reuses, takes the same rules from the
browser module, loaded with the setup: nothing is listed until both are
ready. Its public setup keeps the A/B choices, so every setup write passes
them through `SetupRead`, as each read does. Each stream's provider is its
instance's service. The web plays every ABEMA path; episode choice needs the
episode lister. Watch hands the ready feeds' streams and chosen episodes to
playback, which checks each feed's path with `picker_playback` again. Reading
a saved setup drops the former built-in Twitch live entries, which name a
login, and saves that once; the picker's `SetupRead` then empties a feed that
chose one. Each platform's store does the dropping. The rule is
`picker_legacy_twitch_live`, with `configured_legacy_id` (Java's
`UUID.nameUUIDFromBytes` through the RustCrypto `md-5` crate) giving each
entry's id under its own instance. The model's Android and web setup
migrations use them;
Android's `ConfiguredSourceStore` keeps its Kotlin `legacyTwitchLiveSource`
and `configuredLegacyId`, which the vectors pin (JVM-computed ids).

## Account schedules

`packages/core/src/accounts` holds the account schedules (#991 phase 3),
ported from Android's ABEMA renewal and Twitch account code with their tests
turned into vectors under `conformance/accounts`:

| Area | Exports | Android adapter |
| --- | --- | --- |
| ABEMA schedule | `abema_renewal_policy`, `abema_renewal_due_times`, `abema_renewal_due_wall_ms`, `abema_renewal_lead_reached` | `AbemaRenewalCore.kt`, `ABEMA_RENEWAL_*` |
| ABEMA renewal method (#1989) | `abema_renewal_method` (a saved grant with a device session renews with it, without a browser; any other in the approval browser) | `abemaRenewalOperationFor` (`AndroidAbemaRenewalReadiness`), `AbemaAccountConnectionController.renewEmail` |
| ABEMA renewal plans | `abema_renewal_reconcile`, `abema_renewal_consume`, `abema_renewal_settle`, `abema_renewal_defer`, `abema_renewal_recovered`, `abema_renewal_plan_valid` | `AbemaRenewalJobLedger` (keeps keys, schedules and storage) |
| ABEMA renewal ledger document (#1374) | `abema_renewal_ledger_encode`, `abema_renewal_ledger_decode` (`AbemaRenewalJobRecord`: Android's `DataOutputStream` file, versions 1 and 2, byte for byte), `abema_renewal_ledger_limits` (16 KiB, the job ID range) | `AbemaRenewalJobLedger.encode`, `decodeAbemaRenewalJobMetadata`, `JOB_IDS`, `MAX_BYTES` |
| What an ABEMA result means | `abema_renewal_verdict`, `abema_joined_renewal_outcome`, `abema_renewal_failure_result` (a renewal joined to a failed sign-in, #1374), `abema_renewal_candidate_verdict` (how each step of verifying a renewal's candidate ends it, #1494; since #1989 also a device session's renewal answer: signed out needs the user, anything else but a new bearer is temporary), `abema_device_renewal_retryable` (only a device renewal's 429, 5xx or unread answer is safe to retry, #1989), `abema_device_renewal_session` (a renewed bearer whose answer deleted the session cookie is signed out, #1989), `abema_device_renewal_undone` (a device renewal saved before its account checks is restored only when ABEMA refused its bearer for the account, #1989), `abema_renewal_readiness_status` (the readiness status a result is published as), `abema_readiness_screen` (what Watch, Episodes and a feed's retry show for a readiness status, #1856), `abema_renewal_retired` (an owner's cancellation with confirmed cleanup has no result), `abema_renewal_completion` (how a joined renewal stands, #1374) | `AbemaRenewalJobRun`, `AbemaAccountConnectionController`, `AbemaRenewalOwnedAdmission`, `AbemaAccountRenewalOperation`, `AbemaDeviceRenewalOperation` |
| ABEMA foreground retries | `abema_renewal_retry_reason`, `abema_renewal_retry_apply` | `AbemaRenewalRetryLoop` |
| ABEMA renewal admission (#1553) | `abema_renewal_admission_apply`, `abema_renewal_admission_config` (`AbemaRenewalAdmissionState`: the readiness memo, each instance's foreground retries and each work's scope in one state; a request's facts in Android's order: a quarantined instance, claimed work to join, the route owner, the record's revision, the record, its consistency, the renewal lead, the snapshot, then the retries, then the memo) | `AbemaRenewalReadinessCoordinator` (one lock; values, tickets and diagnostics by work number, scopes by opaque id), `AbemaRenewalRetryLoop`, `AndroidAbemaRenewalReadiness.reserve` (reads each fact when asked) |
| ABEMA renewal timer | `abema_renewal_timer_result` (an attempt's result from the readiness status it observed, #1374), `abema_renewal_timer_retries`, `abema_renewal_timer_wait_ms` | `AbemaRenewalTimer` |
| Twitch schedule and limits | `twitch_account_policy`, `twitch_maintenance_due_ms`, `twitch_maintenance_retry_at_ms`, `twitch_maintenance_attempted` (#1604), `twitch_validation_proof`, `twitch_validation_deadline_ms`, `twitch_admission_deadline_ms` | `TwitchCatalogMaintenanceCoordinator`, `TwitchCatalogSession`, the HTTP transports |
| Twitch grant expiry (#1552) | `twitch_refresh_acceptance` (a refreshed token's deadlines, the refresh twin of `twitch_device_acceptance`), `twitch_validated_expiry` (the earlier of the token's and the validation's stated expiry, whether it has passed, the same moment on the wall clock and how long the validation keeps the grant fresh; also the sign-in's), `twitch_expiry_tightens` (a validation saves only a sooner bound) | `TwitchCatalogSession.accept`; the web's `acceptedExpiry` for a sign-in (`twitch-app-account.ts`), which passes the wall clock for both clocks; a saved pair's through `twitch_upkeep_apply` (#1605) |
| Twitch account upkeep (#1605) | `twitch_upkeep_apply` (`TwitchUpkeepState`, `TwitchUpkeepEvent`, `TwitchUpkeepAction`): the order of a saved account's validation, refresh and revocation, of the markers and other writes between them, and what each answer, lost request or failed write leaves | `TwitchCatalogSession` (`validateInternal`, `refreshed`, `revokeRetiring`) and `TwitchCatalogGrantStore` (`refresh`, `tightenProviderExpiry`, `revokeRetiring`); the iPhone's `TwitchAccount`; the web's account (`twitch-app-account.ts`) |
| Twitch validation and refresh | `twitch_validation_plan`, `twitch_validation_status`, `twitch_auth_failure_reconnects` | `TwitchCatalogSession` |
| Twitch account session (#1491) | `TwitchSessionEvent`, `TwitchSessionOutcome`, `twitch_session_outcome`: the state and failure each way a check, a refresh or an accepted sign-in ends leaves the account | `TwitchCatalogSession`, `TwitchCatalogMaintenanceCoordinator`; the web's account (`twitch-app-account.ts`), whose failed refresh now keeps its failure as Android's does |
| Twitch answers | `twitch_token_response`, `twitch_validation_response`, `twitch_lifetime_shape`; the bodies read by `twitch_validation_answer` and `reveal_twitch_token_answer` (#1491), and by `reveal_twitch_device_challenge` and `twitch_device_poll_fields` (#1604), which only the iPhone app uses so far | `parseTwitchCatalogToken`, `parseTwitchCatalogValidation` (the transport's decoded fields, all of them since #1552), `deviceLifetimeShape`; the web's account (`twitch-app-account.ts`) |
| Twitch account checks and request limits (#1372) | `twitch_grant_user_valid`, `twitch_request_limits` | `validCatalogUserId`, `TwitchHelixTransport`, `TwitchContinueWatchingTransport`; the web's account (`twitch-app-account.ts`) |
| Twitch request headers (#1552) | `reveal_twitch_helix_headers` (JSON, the public client and the token as a bearer), `reveal_twitch_gql_headers` (`TwitchGqlRequest`: playback access with a blank client, seek previews without a token, Continue watching with the account's or the sentinel token, each as Twitch's `OAuth` scheme) | `TwitchHelixHttpTransport`, `TwitchContinueWatchingHttpTransport`, `AccessProbeHttp` (which keeps its explicit client for seek previews); the web's account requests (`twitch-app-account.ts`) and the dev-only diagnostic's playback access (`twitch-proof.ts`) |
| Twitch device authorization | `twitch_device_challenge`, `twitch_device_deadline_ms`, `twitch_device_wait`, `twitch_device_poll`, `twitch_device_next_interval_ms`, `twitch_device_acceptance` | `parseDeviceChallenge` and the catalog device flow (the legacy diagnostic flow was removed in #1372); on the web, the app's Connect (`twitch-app-account.ts`) and the dev-only diagnostic session (`twitch-proof.ts`, #1372), which also takes the core's answers, OAuth requests and playback access request and usher URI (`twitch_playback_access_request`, `twitch_playback_access_answer`, `reveal_twitch_playback_uri`) but not `twitch_device_acceptance` |
| Twitch sign-in steps (#1372) | `twitch_sign_in_apply` (`TwitchSignInState`, `TwitchSignInEvent`, `TwitchSignInAction`): when to request, poll, pause and validate, and how each answer continues or ends the sign-in; since #1989 these steps are the shared device sign-in (`device_sign_in.rs`) that ABEMA's TV sign-in also runs on | `requestTwitchCatalogAuthorization`; the web's Connect and poll (`twitch-app-account.ts`), paused by `app-accounts.ts` |
| Twitch sign-in failure (#1240) | `TwitchSignInFailure`, `twitch_device_code_failure`, `twitch_device_poll_failure`, `twitch_sign_in_outcome_text`, `twitch_sign_in_failure_text`, `twitch_auth_failure_text` | `requestTwitchCatalogAuthorization`, `TwitchCatalogConnectionController`, `TwitchCatalogConnectionScreen`; the web's Connect and poll (`twitch-app-account.ts`) and their two lines (`app-accounts.ts`) |
| Twitch account section (#1244) | `TwitchAccountState`, `TwitchAccountStatus`, `twitch_account_status`, `twitch_account_shows_failure`, `twitch_account_status_text`, `TwitchSignInProgress`, `twitch_sign_in_progress_text`, `TwitchAccountNotice`, `twitch_account_notice_text` | `TwitchCatalogConnectionController`, `TwitchCatalogConnectionScreen`, `TwitchCatalogSettings`; the web's account model (`twitch-app-account.ts`) and section (`app-accounts.ts`, `app-main.ts`) |
| Twitch account actions, activation and preparation (#1491) | `twitch_account_controls` (`TwitchAccountOperation`: which actions are enabled), `twitch_account_checks_after_cancel` (whether the page checks the account again after a Cancel), `twitch_sign_in_shows_activation` (whether a Connect's activation stays shown at its progress), `twitch_activation_offers_open` (whether the activation offers Open Twitch activation: not on a TV), `twitch_activation_qr` (the QR code's quiet zone and error correction), `twitch_oauth_reads_body` (only a 200 or 400 OAuth answer's body is read; another reaches the sign-in by status alone), `twitch_account_preparation_step` (the playback preparation step a saved account's state ends in) | `TwitchCatalogConnectionScreen`, `TwitchCatalogConnectionController`, `TwitchActivationQrCode` (through `DeviceActivationQr.kt`, which ABEMA's TV QR code also uses), `TwitchCatalogAuthTransport`, `CatalogTwitchPreparation`; the web's section (`app-accounts.ts`, `app-main.ts`), OAuth requests (`twitch-app-account.ts`) and account feed reasons (`twitch-feed-failure.ts`) |
| Twitch Forget notice | `TwitchForgetNotice`, `twitch_forget_notice`, `twitch_forget_notice_text` | `TwitchCatalogConnectionController.forget`, `TwitchCatalogSettings.retryLocalForget`; the web's unconfirmed-revocation status (`app-accounts.ts`) |

- **ABEMA renewal.** A plan's first attempt is due 15 minutes before natural
  expiry, then 10 and 5 minutes before, but never before half the grant's
  accepted lifetime; natural expiry is the last scheduled attempt. An early
  attempt that did not renew moves to the next early time still ahead. At or
  after expiry three attempts are made; a retry-safe failure (confirmed
  cleanup, still current, a transport failure showing the provider
  temporarily unavailable) waits 2 minutes after the first and 10 minutes
  after the second. An unconfirmed cleanup, an interaction, a storage failure
  or a stop defers the plan. Android persists the plan in its job ledger;
  hosts keep the plan as data with their own keys.
- **ABEMA foreground retries.** A temporary failure or an unrequested
  cancellation with confirmed cleanup relaunches after 2, 5 and 15 seconds,
  only while 20 seconds of the caller's deadline remain and within 90 seconds
  of the failure. A refused clock or approval-browser admission is never
  retried. The in-process timer tries again after 30 seconds and 2 minutes
  when an attempt ended in a temporary failure, a stop or a timeout.
- **Twitch maintenance.** A validated grant is fresh for an hour or until the
  provider's own deadline. Scheduled validation is due 5 minutes before (at
  most half the span) and retries a minute after a temporary failure. A pair
  whose own expiry a validation left in place is not validated on schedule
  again. A
  passed provider expiry or a 401 refreshes; other statuses than 200, 400 and
  401 are temporary and never retire a grant. Rejections, expiry and client,
  user or scope mismatches require reconnecting.
- **Device authorization.** A challenge lives 1 to 3,600 seconds and is
  polled every 1 to 300 seconds, 5 when Twitch states none. `slow_down` adds
  5 seconds, and Android's provider login doubles the interval after a poll
  that timed out while paused; both are capped at the challenge's lifetime,
  which no wait exceeds. A granted token must validate within 30 seconds of
  its poll, or before its stated expiry if sooner. The 30-second request
  budget and Android's 10-second connect and 15-second read timeouts are
  policy data.
- **Inputs.** This engine takes no token, refresh token, device code, cookie
  or account identifier. Hosts pass lifetimes, status and error codes, scope
  names, timestamps and whether identifiers and tokens are well formed and
  match. Token format checks, the provider login's zero-scope experiment and
  the activation URL rules are still native; they can move into the core,
  which may take the values themselves (user decision, 2026-12-08).

Web and desktop use the same exports:

- **Twitch account upkeep (#1605).** `twitch_upkeep_apply` runs one operation
  (a check, a Connect's or a Forget's replacement) as a machine like
  `twitch_sign_in_apply`: each event carries its moment, and each action says
  what the host requests, reads or writes next. The host keeps the requests,
  secure storage, the actual lock, the tokens and users, and who may start a
  check when (Android's coordinator, the web's shared flight). From
  `ReadForExpiry` or `ReadForRefresh` until the state is no longer `locked`,
  the host holds the record's lock (Android), or makes each write only over
  the revision it read (web and desktop). The refresh marker is durable before
  the refresh token is sent, and from then on only a saved new pair ends the
  check well: a crash, cancellation, lost answer or failed write leaves a
  marker that needs reconnecting, and the old token is never sent again.
  Before the marker, only Twitch's refusal, a passed expiry or a rolled-back
  clock gives a pair up. While the state is `finishing`, from the marker until
  the new pair is handed out, a host goes on although the caller cancelled or
  the app left; only a Forget or another record ends it (#1618). A Connect
  waits at `Replace` until Twitch accepted the new sign-in, and one abandoned
  there leaves the saved account as it was. Where the hosts still differ,
  Forget's `keeps_token` says so
  ([ledger](implementation-differences.md)). A Forget asks for at most two
  revocations, as many tokens as a record can hold (#1604). A host whose
  inputs would name the same token forever ends with it unconfirmed.
- **Twitch (web and desktop).** `twitch-app-account.ts`, which both run in
  the page, loads the browser module and takes the device challenge's
  timing, poll pacing and answers, token and
  validation answers, which failures need
  reconnecting (also for the saved account's state), the token, user ID and
  login checks (`twitch_access_token_valid`, `twitch_refresh_token_valid`,
  `twitch_grant_user_valid`, `twitch_public_login_valid`, #1372), the
  stated expiry a sign-in is saved with (`twitch_validated_expiry`,
  #1552), a saved account's upkeep, and the authorization, Helix and
  GraphQL requests' limits (`twitch_request_limits`, #1372) and headers
  (`reveal_twitch_helix_headers`, `reveal_twitch_gql_headers`, #1552) from
  it. It passes the same metadata as Android: lifetimes, status
  and error codes, scope names and whether identifiers, logins and tokens are
  well formed and match. A fetch cannot tell connecting from waiting, so
  Twitch's answer may take the connect and read timeouts together, and each
  later read the read timeout: 25 and 15 seconds for authorization and Helix
  requests, within their 30-second budget, and 20 and 10 seconds for GraphQL
  requests, which have no budget of their own, as on Android. The web validates on each
  restoration, check and request rather than on the hourly maintenance
  schedule, so `twitch_maintenance_*`, `twitch_validation_proof` and
  `twitch_validation_deadline_ms` stay Android's.
- **ABEMA renewal (desktop).** `apps/desktop/src/abema-account.ts` runs in
  Electron's main process with the Node module: the timer
  (`abema_renewal_due_wall_ms`, `abema_renewal_timer_*`), the readiness
  retry loop (`abema_renewal_retry_*`, `abema_renewal_lead_reached`) and the
  job with its ledger (`abema_renewal_reconcile`, `_consume`, `_settle`,
  `_defer`, `_recovered`, `abema_renewal_verdict`,
  `abema_joined_renewal_outcome`). A timer attempt's result and a joined
  renewal's completion come from the same mappings as Android's
  (`abema_renewal_readiness_status`, `abema_renewal_retired`,
  `abema_renewal_completion`, `abema_renewal_timer_result`, #1374), and its
  renewals are admitted, joined, retried and replayed by the core's renewal
  admission (`abema_renewal_admission_apply`, #1553), which holds the
  readiness memo and the retry loop, with the instance as the sign-in
  profile's key. The
  ledger is kept in an encrypted
  `safeStorage` file (`abema-renewal-ledger.ts`) as the core's ledger
  document (`abema_renewal_ledger_encode`, `_decode`, `_limits`), checked as
  Android checks its file; the former JSON is migrated once (#1374). See
  [Implementation differences](implementation-differences.md) for what
  desktop counts as transport evidence and how its job joins a renewal.

## Provider responses

`packages/core/src/provider` reads provider answers into neutral records
(#991): the native side makes the request and passes the status and body (and
a header or the clock where a rule needs one). Each provider has its own
module; the generic engines never use them. Ported from Android's adapters,
with their tests turned into vectors under `conformance/provider`:

| Area | Exports | Android adapter | Web/desktop adapter |
| --- | --- | --- | --- |
| Twitch Helix pages | `twitch_helix_following`, `twitch_helix_search`, `twitch_helix_users`, `twitch_helix_streams`, `twitch_helix_videos`, `twitch_helix_limits` (with the live check's `max_ids`, #1492) | `TwitchCatalogMetadata.kt`, which no longer checks the pages' rows, text or cursors again (#1492) | `twitch-app-catalog.ts` |
| Twitch schedule | `twitch_helix_schedule_start` | `TwitchCatalogMetadata.kt` | not read yet |
| Twitch rate limits | `twitch_helix_retry_at_ms` | `TwitchHelixHttpTransport` | `twitch-app-catalog.ts` |
| Catalog retry gate (#1492) | `catalog_retry_gate_deadline`, `catalog_retry_gate_blocks` | `TwitchBroadcasterRetryGate` | `twitch-app-source.ts` (per account) |
| Twitch list access failure (#1492) | `twitch_catalog_account_failure` | `TwitchProviderCatalog.kt` (`accessFailure`) | `twitch-app-catalog.ts`, by the account's state (`TwitchAppAccount.accountState`) |
| Twitch catalog requests | `twitch_helix_url`, `twitch_helix_operation`, `twitch_helix_url_valid`, `twitch_helix_status_plan`, `twitch_helix_cursor_step`, `twitch_live_ids_step`, `twitch_live_batches`, `twitch_helix_exact_user`, `twitch_helix_exact_video`, `twitch_helix_videos_owned`, `twitch_helix_live_check`; the listing a query asks for (`twitch_catalog_scope`), its continuations (`twitch_continuation_issue`, `twitch_continuation_take`), each row once (`twitch_listing_distinct`) and a search row's availability (`twitch_search_availability`) (#1552) | `TwitchHelixTransport.kt`, `TwitchProviderCatalog.kt` | `twitch-app-catalog.ts`, `twitch-app-account.ts` (the guard) |
| Catalog search and rate limits | `catalog_search_query`, `catalog_retry_at_ms` | `TwitchProviderCatalog.kt`, `AbemaChannelCatalog.kt` | `twitch-app-catalog.ts`, `abema-app-catalog.ts` |
| Provider redirects (#1237) | `provider_http_redirect` | `refuseProviderRedirect` in every native provider transport (`BoundedMediaDataSource`, `AccessProbeHttp`, the Twitch and ABEMA HTTP transports, `boundedHttpsGet`): a redirect fails as a request without an answer | Fetch's `redirect: 'error'`, which fails the same redirects; desktop `net.request` treats Electron's `redirect` event as an error |
| Twitch Following listing | `twitch_following_start`, `twitch_following_step`, `twitch_following_order` | `TwitchProviderCatalog.kt` | `twitch-app-catalog.ts` |
| Twitch Continue watching | `twitch_continue_watching`, `twitch_continue_watching_request`, `twitch_continue_watching_limits`, `twitch_continue_watching_policy` and `twitch_continue_watching_proof` (#1501), the order of its requests and its failure (`twitch_continue_watching_first`, `twitch_continue_watching_next`, `twitch_continue_watching_failure`) and which answers are read (`twitch_answer_accepted`) (#1552), its tab in `twitch_catalog_labels`, the GraphQL budget in `twitch_request_limits` | `TwitchContinueWatchingProjection.kt`, `TwitchContinueWatchingTransport.kt`, `TwitchContinueWatchingCatalog.kt` | `twitch-app-continue.ts`, `app-accounts.ts` |
| Twitch media playback (#1372) | `twitch_media_admitted`, `twitch_replay_places`, `twitch_replay_media_admitted` and `twitch_media_possible` (#1658), `twitch_low_latency_playlist`, `twitch_live_target_offset_ms`, `twitch_manifest_rejection` | `TwitchNativePlayback.kt` (`allowedTwitchMediaUri`, `TwitchMediaScope`, `parseTwitchManifestRejection`), `TwitchLowLatencyPlaylist.kt` | `twitch-proof.ts` (`allowedTwitchMedia` and `TwitchMediaScope`, used by the app's Twitch player and the diagnostics); desktop `policy.ts` (`twitchMediaRule`, asking `twitch_media_possible` because the request layer sees neither the kind nor the playlists). The low-latency rewrite and target offset are Android's only |
| Twitch source preparation (#1372) | `twitch_api_request_admitted`, `twitch_source_phase`, `twitch_live_identity_confirmation`, `twitch_live_permission_codes`, `twitch_gql_url` (#1501; Android's seek previews and Continue watching), `twitch_not_live_reason` and `twitch_playback_access_limits` (#1492), `twitch_preparation_retryable` (#1552: which recorded failure may become a retryable route failure) | `TwitchProviderCatalog.kt` (`confirm`: another user is a missing broadcaster), `PrototypeTwitchSession` (`twitchPreparationNetworkFailure`). Android sends its authorization and GraphQL requests through its own fixed transports, numbers its preparation by its own phases and does not report the permission | `twitch-transport.ts` (`admittedTwitchApi`, used by the account and the diagnostics), `twitch-app-source.ts` |
| Shaka player failures (#1372) | `shaka_player_failure`, `shaka_player_failure_evidence` (#722: the player's own record for the retry burst) | none: Android maps Media3's codes (`NativePlayerFailure.kt`) | `twitch-feed-failure.ts` (`twitchPlayerFailure`), `abema-provider-frame.ts` |
| Twitch public IDs and logins (#1372) | `twitch_public_id_valid`, `twitch_public_login_valid` | `TwitchCatalogPublicInput.kt` (`validTwitchCatalogId`, `validTwitchCatalogLogin`) | `twitch-app-catalog.ts`, `twitch-provider-player.ts` |
| Twitch seek previews (#673) | `twitch_seek_previews_request`, `twitch_seek_previews_url`, `twitch_storyboard`, `twitch_storyboard_sprite_allowed`, `ScrubSheetGeometry`, `twitch_seek_preview_limits` (#1492) | `TwitchSeekPreviews.kt` | `scrub-preview-sources.ts` (the desktop app only); desktop main relieves the storyboard host with its Twitch media rule (`policy.ts`) |
| ABEMA channels | `abema_channels` | `AbemaChannelMetadata.kt` | `abema-app-catalog.ts` |
| ABEMA channel catalog | `abema_channel_status_plan`, `abema_channel_search`, `abema_channel_page`, `abema_channel_lookup_id` | `AbemaChannelCatalog.kt` | `abema-app-catalog.ts` |
| ABEMA Schedule and Search paging | `abema_schedule_page`, `abema_search_request`, `abema_search_step` | `AbemaScheduleCatalog.kt`, `AbemaSearchCatalog.kt` | `abema-app-discovery.ts` |
| ABEMA discovery limits and airing (#1374) | `abema_discovery_limits` (the schedule's slot, page and projection bounds, the epoch ceiling and search's projection, page, summary rows (#1554), offset, total, detail calls and modules), `abema_channel_airing` (a channel's current and next slot) | `AbemaScheduleTransport.kt`, `AbemaSearchTransport.kt`, `AbemaScheduleCatalog.kt` (`abemaChannelAiring`) | `abema-app-discovery.ts` (`AbemaAppScheduleCatalog.airing`, #560) |
| ABEMA timetable and search (#946) | `abema_timetable`, `abema_search_modules` | `AbemaMetadataReads.kt` (`abemaScheduleRead`, `abemaSearchRead`, called by `AbemaMetadataRuntimeCoordinator.kt`, #1300) | `abema-app-discovery.ts` |
| ABEMA metadata read failures | `abema_metadata_read_failure` | `AbemaMetadataReadOutcome.kt` (`AbemaSeriesMetadataService`, `AbemaEpisodeMetadataService`) | `abema-app-series.ts` |
| ABEMA My List | `abema_my_list` | `AbemaMyListProjection.kt` | `abema-my-list.ts` (desktop) |
| ABEMA History | `abema_history` | `AbemaMyListProjection.kt` | `abema-my-list.ts` (desktop) |
| ABEMA account collection requests (#946) | `abema_collection_url` | `AbemaCollectionTransport.kt` (`abemaCollectionRequest`) | `abema-my-list.ts` (desktop) |
| ABEMA account collection access and pages (#1494) | `abema_collection_response` (what a page's status means), `abema_collection_proof_access` (a list's access once its first page answers), `abema_collection_first_page_access` (that rule, with a 200 that held no valid page not verified, #1553), `abema_catalog_access` (a list's access as the catalog shows it; Android's binding settles its access through it, #1553), `abema_collection_entries_valid` (which entries a page may hold) | `AbemaCollectionAccountBinding.kt`, `AbemaAccountCollectionsCatalog.kt`, `AbemaMyListProjection.kt` (`validAbemaCollectionPage`) | `abema-account.ts` (desktop), `app-abema-account-desktop.ts` |
| ABEMA account list browse (#1838) | `abema_collection_of` (the account's list a catalog tab shows), `abema_collection_browse_refusal` (a list has no search or children), `abema_collection_plan` (what a list page's status means to a browse: read, the account needed again, a bounded rate-limit retry or temporary) | `AbemaAccountCollectionsCatalog.kt` (the refusal and the plan; its `AbemaCollectionKind` names the lists itself); the iPhone's `AbemaAccountLists.swift` and `AbemaListings.swift` use all three | not used: `abema-account.ts` (desktop) keeps its own copy of the plan |
| ABEMA viewer startup (#1553) | `abema_viewer_checks` (the account check's reads in order: profile, then email registration), `abema_viewer_check_rejection` (a failed read: inconclusive is HTTP, otherwise authentication), `abema_viewer_startup_failure` (an expired grant needs renewal, otherwise the startup rejection through `provider_startup_rejection`, whose reads now include a deadline and a revoked route) | `AbemaViewerStartup.kt` | `abema_viewer_checks` in `abema-playback-account.ts` (desktop, a feed's account validation, #1856); not used on the web, where ABEMA plays as a guest |
| ABEMA saved account before playback (#1777) | `abema_viewer_startup_start` (the viewer startup's first decision from the saved record: hold the route without a read for no account or an expired one, refuse an unreadable record, a clock before its acceptance or a bearer that disagrees with its saved expiry, otherwise read it), `abema_playback_account_start` (a feed's: a guest without an account; an expired account, or a clock before its acceptance or the latest time it was usable, fails as expired; a disagreeing bearer is refused; otherwise validate it) and `AbemaSavedAccountRead` | not used yet: the same rules are in `AbemaViewerStartup.kt` and `AbemaAccountAccessOwner.kt`; the iPhone's `AbemaAccountAccess.swift` uses them | `abema_playback_account_start` in `abema-playback-account.ts` (desktop, #1856); not used on the web, where ABEMA plays as a guest |
| ABEMA feed admission and preparation failures (#1553) | `abema_admission_checks` (the order of a feed's ownership checks, or an admitted account's own), `abema_admission_feed_failure` (a refusal's reason), `abema_account_feed_failure` (a failed account preparation), `abema_bundle_feed_failure` (a failed public-bundle read) | `CachedPrototypeAbemaSession.kt`, `AbemaBootstrapAdmission.kt`, `AbemaPublicBundleCache.kt` (`AbemaBundleFailure`) | not used: the web and desktop have no cached helper |
| ABEMA CDN review (#1553) | `abema_cdn_review` (an origin's decision and rule: rejected exact, the approved family, approved exact, else pending), `abema_cdn_review_limits`, `abema_cdn_review_journal_encode`, `abema_cdn_review_journal_decode` (the `tachiai-abema-cdn-review-v1` journal) | `AbemaCdnReview.kt`, `CachedPrototypeAbemaSession.kt` | the provider frame's policy reviews each declared file it refuses, with its tested copy in `abema-protected-binding.ts`, and a file on an origin pending approval fails the feed as Android's MEDIA_APPROVAL_REQUIRED (`abema-dash-policy.ts`, `abema-provider-frame.ts`, #1553); the desktop runs the same frame. Only Android keeps the journal, which `scripts/abema-cdn-review.cjs` reads for a developer audit |
| ABEMA channel not airing (#557, #1553) | `abema_channel_not_airing` (a channel's refused first manifest declares no protection at all) | `AbemaChannelNativePlayback.kt` | ABEMA's live player frame, on its own core (`abema-provider-frame-entry.ts`), which sends the app only the answer (`abema-provider-frame.ts`) |
| ABEMA channel catalog refusals (#1553) | `abema_channel_browse_refusal` (a browse that is not the channel listing), `abema_metadata_catalog_failure` (which metadata failures the channel catalog passes on) | `AbemaChannelCatalog.kt` | not used: the web's catalog routes My List, History and parents itself (`app-accounts.ts`) |
| ABEMA HTTP rules | `abema_json_content_type`, `abema_retry_at_ms`, `abema_response_limits`, `abema_collection_continuation_valid`, `abema_collection_title_valid` | `AbemaChannelHttpTransport`, `AbemaMyListHttpTransport`, `AbemaCollectionTransport.kt` | `abema-app-catalog.ts`, `abema-my-list.ts` |
| AVPlayer failures (#1606) | `av_player_failure` (its `NSError` chain and, for a playhead behind the live window, its reading) | none: Android maps Media3's codes (`NativePlayerFailure.kt`) | `AVFeedPlayer.swift` (iPhone). Not yet observed on a device: see [AVPlayer](#avplayer) |
| Media request limits | `media_request_limits` (manifests and segments, ABEMA's and Twitch's, #1263; and the most bytes a segment's and a manifest's or playlist's response may carry, refused by its requested range, declared length or bytes received, #1357) | `BoundedMediaDataSource.kt` (connect, read and response size) | `media-request-timer.ts` (headers and stall), used by `abema-dash-policy.ts` and `twitch-shaka-transport.ts` |
| Translation source script | `text_may_be_in_language` (whether text may be in a fixed source language written in its own script, by each character's Unicode 18.0 Script property, #1357) | `ProviderTextTranslation.kt` (`languageRequest`) | not used (no translation) |
| DASH admission limits | `dash_admission_limits` (what one manifest may declare: segments of one representation, distinct files and their URLs' characters, #1276) | `DeclaredDashMediaPolicy.kt`, `BoundedDashManifestParser.kt` | `abema-dash-policy.ts` (sent by `abema-provider-frame.ts`; `abema-playback.ts` reads it) |
| DASH manifest limits | `dash_manifest_limits` (one manifest's bytes, elements, depth, attributes, periods, representations, base URLs, key IDs and loads, #1276) | `DeclaredDashMediaPolicy.kt` (`DASH_MANIFEST`, `DashManifestLoads`), `AbemaRequestInitialization.kt`, `BoundedDashManifestParser.kt`, `BoundedMediaDataSource.kt`, the ABEMA manifest readers and `metadata-runtime.js` (via `AbemaHelperScripts.kt`) | `abema-dash-policy.ts`, `abema-protected-dash-policy.ts` (sent with the admission limits) |
| DASH manifest loads and declared files (#1373) | `dash_manifest_load` (whether one more manifest load may open: a replay's in all, a live one's in any minute), `dash_declared_files_allowed` (the caps on the files one manifest declares) | `DeclaredDashMediaPolicy.kt` (`DashManifestLoads`, `publishDeclared`) | the provider frame, which cannot compile the core: `abema-dash-policy.ts` counts loads with a copy tested against the core's vectors (`abema-dash-loads.ts`) and checks the same file caps as it collects them |
| DASH manifest model (#1375) | `dash_timeline_element`, `dash_segment_timeline` (a segment timeline's files, expanded as Media3 expands it), `dash_base_url_element` (each base URL element and what it resolves to), `dash_manifest_shape_allowed` (periods and representations), `dash_representation_base_urls_allowed`, `dash_location_allowed` (an MPD `Location` must resolve to the manifest itself), `dash_attribute_allowed` (no value holding both quotes, no entity left in a URL attribute, #1487) | `BoundedDashManifestParser.kt` (counted while Media3 builds the model) | the provider frame, which cannot compile the core: `abema-dash-policy.ts` applies `abema-dash-model.ts`, a copy tested against the core's vectors, and removes what Media3 ignores before Shaka parses ([differences](implementation-differences.md#abema-dash-manifest-model-on-web)) |
| Media retry | `media_retry_delay_ms`, `media_retry_limits`, `media_retry_table` (which failed manifest, playlist and segment requests are tried again, how often and after what wait, #1279; the table writes the rule out for a page without the core, #1357), `live_stream_missing` (a live stream's 404 ended the feed, #1639) | `CoreMediaRetryPolicy.kt` (the DASH and HLS players' load error policy) | `media-retry.ts`: `twitch-shaka-transport.ts` asks `media_retry_delay_ms` (#1381); `abema-dash-policy.ts` (and its provider frame, which has no core) applies the core's table |
| Media attempt outcome (#1381) | `MediaLoadFailure`, `media_attempt_outcome` (how a failed load attempt counts for the retry rule, from the closed category its data source failed with) | `CoreMediaRetryPolicy.kt` (`mediaAttemptOutcome`) | not used (the browser's request plugins report each outcome where their request fails) |
| Media response admission | `media_response_admission` (whether a manifest or segment response is read: an HTTP refusal, a manifest's small 404 body read only for diagnostics, a range from a later position not answered with 206, or a requested range or declared length over its kind's limit, #1381) | `BoundedMediaDataSource.kt` | `twitch-shaka-transport.ts`; ABEMA's provider frame has no core and keeps its stricter exact-range check (`abema-dash-policy.ts`) |
| Routed request limits | `routed_request_limits` (a configured route's whole-call and media-setup limits, #1263) | `RoutedHttpsConnection.kt` (OkHttp call timeout), `ProgressingMediaResponse.kt` (media setup) | `media-request-timer.ts` while the provider's route is not the System network (`app-playback.ts`) |
| Playback limits (#1381) | `playback_limits` (a feed's preparation budget, one catalog request, the ABEMA runtime probe's retries and wait, a seek's settle time and tolerance, the wait for a restored feed's media, the viewer's live catch-up, shared route install, original-player pause and authorization re-check, #1498, the viewer's tick and health-sample cadences, #1543, and iPhone's wait for a shared start, #1637) | `CatalogTwitchPreparation.kt`, `AndroidTwitchProviderCatalog.kt` (`OwnedTwitchHelixTransport`), `PrototypeActivity` (the viewer's waits, tick, health sample and authorization re-check; its diagnostic cadences stay native) | `app-playback.ts` (also the viewer's tick, health sample and Twitch authorization re-check, through `twitch-app-account.ts`), `twitch-provider-player.ts`, `app-discovery.ts`, `abema-app-catalog.ts`, `player-commands.ts`, `pair.ts`; desktop `route-manager.ts` (the route install). The live catch-up and original-player pause are Android mechanisms ([implementation differences](implementation-differences.md#viewer-time-bounds-on-web-and-desktop)) |
| Route startup limits | `route_startup_limits` (a startup walk's deadline, which also bounds a wait for a route to be ready, and the wait for a previous walk's cleanup, #1357) | `AndroidProviderRouteStartup.kt`, `PrototypeActivity.kt`, `ManageStreamsActivity.kt`, `AbemaApprovalBrowserRuntime.kt` | desktop `route-manager.ts` (`ready`) and `abema-runtime.ts` (`routeWaitMs`, from `main.ts`) |
| ABEMA request limit | `abema_request_limits` (one provider request: guest, profile, media token, program, gateway, region, channel, slot or license, #1258; a native request's connection and read waits, #1560) | `AbemaHelperScripts.kt` (puts it in `native-bootstrap.js` and `metadata-runtime.js`); the connection and read waits of `AbemaChannelHttpTransport`, `AbemaMyListHttpTransport` and `AbemaAccountTransport` | `abema-app-guest.ts`; the player frame's license request (`abema-protected-dash-policy.ts`, sent by `abema-provider-frame.ts`) |
| ABEMA strict JSON check | `abema_json_check` | `checkAbemaCollectionJson` (app-owned JSON) | not used |
| Access probe requests (#1560) | `access_probe_target_allowed`, `access_probe_request_allowed`, `access_probe_readable_status` (the fixed Twitch and ABEMA targets, the Client-ID, token and body a request may carry, and which answers are read) | `AccessProbeHttp.kt` (Twitch playback access and seek previews, and the diagnostic probes) | not used: the web asks Twitch's playback access in `twitch-app-catalog.ts` with its own fetch policy |
| ABEMA manifests | `abema_dash_classification`, `abema_dash_format_classification`, `abema_hls_classification`, `abema_first_hls_variant` | `AbemaNativeAccessProbe.kt`, `AbemaNativeManifestInspection.kt` (diagnostic probe) | not used |
| ABEMA protected manifest audits | `abema_request_initialization` (a manifest's default key IDs by scope, with closed reasons and counts), `abema_manifest_transitions`, `abema_manifest_transition` (which live refreshes keep the bound key IDs and the first manifest's protection shapes and markers, or declare none), `abema_manifest_declares_no_protection` (#557), `abema_common_pssh_hex` (#1375) | `AbemaRequestInitialization.kt`, `AbemaManifestTransitionPolicy.kt` | ABEMA's provider frame has no core (#1430): `abema-manifest-audit.ts` copies all but `abema_manifest_declares_no_protection`, tested against the core's vectors, for `abema-protected-dash-policy.ts` (a live clear period plays, as on Android) |
| ABEMA News sources | `abema_news_playback_urls` | `AbemaNativeAccessProbe.kt`, `AbemaNativeManifestInspection.kt`, `AbemaHistoricalNativePlayback.kt` (debug experiments) | not used |
| ABEMA bearer claims | `abema_bearer_expiry_ms`, `abema_bearer_device_id` | `AbemaAccountAuthorization.kt` | `abema-account-policy.ts` (desktop) |
| ABEMA account answers | `abema_account_content_type`, `abema_profile_answer`, `abema_profile_user_id`, `abema_email_registration` | `AbemaAccountAuthorization.kt`, `AbemaAccountTransport.kt` | `abema-account-policy.ts` (desktop) |
| ABEMA account checks (#1374) | `abema_account_profile_check`, `abema_account_email_check`, `abema_account_check_failure` (the profile must name the account and not the guest, then an email must be registered; what a failed step fails the action with), `abema_account_value_valid` (user IDs, bearers and device codes), `abema_account_bytes` (the answer and request body limits) | `AbemaAccountAuthorization.kt` (`check`, `requireVerified`), `AbemaAccountConnectionController.kt`, `AbemaAccountAccessOwner.kt`, `AbemaAccountRenewalOperation.kt`, `AbemaViewerStartup.kt`, `AbemaCollectionAccountBinding.kt`, `AbemaAccountTransport.kt`, `AbemaMyListHttpTransport.kt` | `abema-account-policy.ts`, `abema-account.ts`, `abema-account-store.ts`, `abema-approval.ts` (desktop) |
| ABEMA account approval browser | `abema_approval_policy`, `abema_approval_navigation_allowed`, `abema_approval_resource_allowed`, `abema_approval_request_allowed`, `abema_approval_trusted_email_page`, `abema_email_registration_id`, `reveal_abema_email_candidate_bearer`, `abema_email_request_origins_allowed`, `abema_approval_region_request_allowed`, `abema_approval_region_reply`, `abema_automatic_return_fatal_resource`, `abema_automatic_commit_delay_ms`, `abema_approval_stall_kind` (a stalled renewal's request kind, #1553), `abema_approval_instruction_line` (which instructions show, #1553); the policy also holds Android's session reset deadline and owner check interval, which the desktop's sign-in window also follows, and Android's route preparation wait and lease cleanup margins (#1553) | `AbemaApprovalBrowserPolicy.kt`, `AbemaApprovalRegionCheck.kt`, `AbemaApprovalAutomaticReturn.kt`, `AbemaAccountAuthorization.kt`, `AbemaApprovalBrowserRuntime.kt` | `abema-account-policy.ts`, `abema-approval.ts` (desktop) |
| ABEMA account status and readiness | `abema_account_session_start`, `abema_account_session_step` (`AbemaAccountSessionState`, `AbemaAccountSessionEvent`: the session's status, validation and latest usable wall time, #1374), `abema_account_action_start`, `abema_account_maintenance_allowed`, `abema_sign_in_replacement`, `abema_account_action_end` (`AbemaAccountActivity`, `AbemaAccountAction`: which account actions start, what a new sign-in replaces and what an action shows when it ends, #1374), `abema_account_base_status`, `abema_account_wall_usable`, `abema_account_observed_status`, `abema_account_unopened_status`, `abema_account_failure_status`, `abema_account_compact`, `abema_account_controls` (the account section's main button and which actions are enabled, #1494), `abema_readiness_config`, `abema_readiness_cooldown_ms`, `abema_readiness_apply` (one renewal at a time per sign-in profile, #1374), `abema_readiness_evidence` | `AbemaAccountSession.kt`, `AbemaAccountConnectionController.kt`, `AbemaRenewalReadinessCoordinator.kt`, `AbemaAccountConnectionScreen.kt` | `abema-account.ts` (desktop: the session, its actions, and renewal admission through the readiness memo), `app-abema-account-desktop.ts` |
| ABEMA account time limits | `abema_account_limits` (a sign-in, a renewal, a check, one account request and one My List read, and a waiting renewal's polling, #1357; a connected account's expiry recheck, #1374) | `AbemaAccountConnectionController.kt`, `AbemaAccountTransport.kt`, `AbemaMyListHttpTransport.kt`, the renewal browser, readiness, job and timer (`AbemaRenewalCore.kt`) | `abema-account.ts` (desktop) |
| ABEMA account texts | `abema_account_compact_text`, `abema_account_status_text`, `abema_account_progress_text`, `abema_account_help_text`, `abema_account_detail_text`, `abema_account_readiness_text`, `abema_account_checking_text`, `abema_approval_text` | `AbemaAccountConnectionScreen.kt`, `AbemaAccountReadinessMessages.kt`, `AbemaApprovalBrowserActivity.kt`, `AbemaApprovalBrowserRuntime.kt` | `app-abema-account-desktop.ts`, `abema-account-policy.ts`, `abema-approval.ts` (desktop) |
| ABEMA device authorization | `abema_verification_uri_valid`, `abema_token_body_valid`, `reveal_abema_validation_context_value` | `AbemaAccountAuthorization.kt`, `AbemaAccountValidationContext.kt` | not used |
| ABEMA device sign-in trial (#196, #1989) | `abema_device_link_next` (a token request every 5 seconds within the challenge's lifetime, three unanswered in a row at most), `abema_device_link_answer` (an answer's meaning, and an approved grant's fields, coarse lifetime and whether the email sign-in would take it, in closed words), `reveal_abema_device_link_value`; the one renewal after an approval: `abema_device_link_cookies` (the cookies set, without values), `reveal_abema_device_link_cookie_header` (those that apply to the renewal), `abema_device_link_same_device`, `abema_device_link_renewal_url`, `abema_device_link_renewal_body`, `abema_device_link_renewal` (what it returned, in closed words) | `AbemaDeviceLinkTrial.kt` (debug builds only) | not used |
| ABEMA TV sign-in by ID and one-time password (#2040) | `abema_one_time_sign_in_check` (`AbemaOneTimeSignInCheck`, `AbemaOneTimeSignInFailure`: a 200 kept as the QR sign-in's grant with its session cookie, 404, 409 and 412 as ABEMA's refusals, 429 and 5xx temporary), `abema_one_time_sign_in_account_failure` (the account failure a sign-in's failure leaves), `AbemaSignInMethod::OneTimePassword` in `abema_sign_in_methods` and `abema_sign_in_choices` (their `one_time_password` input: Android TV has it, Apple TV not yet), `abema_one_time_sign_in_account_progress` (`AbemaOneTimeSignInProgress`: the account status line's progress); the screen's: `abema_one_time_sign_in_text` (`AbemaOneTimeSignInLine`: the dialog's title, instructions, field labels and buttons), `abema_one_time_sign_in_progress_text` (ABEMA's three refusals, and a new password asked for after a lost or expired answer), the `one_time` and `one_time_password` inputs of `abema_account_device_help_text`, and the settings lines `SignInWithIdAndOneTimePassword` and `SignInAgainWithIdAndOneTimePassword`; the field shapes and request body as for the trial below | `requestAbemaOneTimeSignIn` (`AbemaOneTimeSignIn.kt`), `AbemaAccountConnectionController.connectOneTime`, `AbemaAccountConnectionScreen.kt` | not used |
| ABEMA ID and one-time password sign-in trial (#2040) | `abema_one_time_sign_in_field_valid` (`AbemaOneTimeSignInField`: the ABEMA ID, and a password of 6 to 10 ASCII letters or digits), `reveal_abema_one_time_password_login_body`, `abema_one_time_sign_in_answer` (`AbemaOneTimeSignInStep`: the status as ABEMA's web app reads it, a refusal's closed words and a 200's fields as the device sign-in trial reads them), `abema_session_answer_cookies` (the cookies set, without values, with the default path of the answer's request); the renewal reuses the device sign-in trial's and TV session's functions, with `AbemaDeviceSessionAnswer::OneTimePassword` | `AbemaOneTimePasswordTrial.kt` (debug builds only) | not used |
| ABEMA subscription profile | `abema_subscription_profile`, `reveal_abema_subscription_chase_ids` | `AbemaSubscriptionEntitlement.kt` | not used |
| ABEMA runtime projections | `abema_search_projection`, `abema_series_projection`, `abema_schedule_projection`, `abema_replay_length_projection` | `AbemaSearchProjection.kt`, `AbemaSeriesProjection.kt`, `AbemaScheduleProjection.kt`, `AbemaReplayLength.kt` (the results the isolated process returns over IPC) | not used |
| ABEMA source bindings | `abema_source_binding_uri`, `abema_slot_binding_mode`, `abema_slot_binding_uri`, `abema_playback_window` | `AbemaEpisodeSourceBinding.kt`, `AbemaChannelSourceBinding.kt`, `AbemaSlotSourceBinding.kt`, `AbemaPlaybackAvailability.kt` | not used |
| ABEMA requests (#1300) | `abema_request_url`, `abema_request_operation`, `abema_request_url_valid` (with the guest's profile and playback's media token, #1373, in Android's `AbemaMetadataRuntimePolicy.kt` form, and the account's email registration and the device authorization and token, #1374, and the sign-in with an ID and one-time password, #2040) | the runtimes' admission policies (`AbemaMetadataRuntimePolicy.kt`, `AbemaNativeBootstrapPolicy.kt`) and request builders (`AbemaSeriesTransport.kt`, `AbemaSlotTransport.kt`, `AbemaSearchTransport.kt`, `AbemaChannelHttpTransport.kt`); `AbemaMetadataRuntimeCoordinator.kt` asks `metadata-runtime.js` to fetch the URLs they build, including playback's media token from the page's language and time zone (#1374); `AbemaBootstrapDriver.kt` hands `native-bootstrap.js` each URL it fetches (#1374) | `abema-app-guest.ts`, `abema-app-series.ts`, `abema-app-catalog.ts`; desktop main's CORS rules (`policy.ts`); the desktop account's profile and email requests (`abema-account-policy.ts`, #1374) |
| ABEMA series (#1300) | `abema_series_structure`, `abema_series_sections`, `abema_series_contents`, `abema_series_chain_step` (the chain's next read, #1554) | `AbemaMetadataRuntimeCoordinator.kt` (series chain), `AbemaMetadataReads.kt` (`abemaSeriesPage`) | `abema-app-series.ts` |
| ABEMA listings (#1493) | `abema_series_limits`, `abema_series_child_valid` and `abema_viewing_types_valid` (a season or group under its series and a content list's viewing types, #1554), `abema_title_valid` (a listed title or group name, #1554), `abema_series_parent`, `abema_series_request`, `abema_series_answers`, `abema_series_step` (which parents list episodes, the page a listing reads, rows already shown dropped and the continuation), `abema_replay_length_runs_start`, `abema_replay_length_runs_apply` (a listing page's replay-length runs), `abema_search_intent` (what a search hit is listed as), `abema_lookup_route` (where Add by link goes), `abema_response_bytes` (how much of each answer is read), `abema_replay_length_manifest_any`; `stream_list_record_replay_lengths` in the model | `AbemaSeriesChildrenCatalog.kt`, `AbemaSeriesTransport.kt`, `AbemaSearchTransport.kt`, `AbemaLocalImportCatalog.kt`, `AbemaMetadataRuntimeCoordinator.kt`, `ConfiguredSourceStore.kt` | `abema-app-series.ts`, `abema-app-discovery.ts`, `abema-app-guest.ts`, `app-accounts.ts`, `app-config.ts`; desktop main's replay-length manifest rule (`policy.ts`) |
| ABEMA program and slot titles and lengths (#1300, #1990) | `abema_program_metadata`, `abema_slot_metadata`, `abema_refreshed_unread` | `AbemaMetadataReads.kt` (`abemaEpisodeRead`, `abemaSlotRead`) | not used |
| ABEMA guest sources (#1300) | `abema_live_channel`, `abema_region`, `abema_slot_plan`, `abema_replay_eligibility` | `AbemaBootstrapDriver.kt` through the bootstrap reads below (the same rules) | `abema-app-live.ts`, `abema-app-replay.ts` |
| ABEMA live playlists (#1374) | `abema_live_playlist_usable` (the selector's chosen channel or slot playlist, as the bootstrap reads check it) | `AbemaBootstrapDriver.kt` through the bootstrap reads (the same rule) | `abema-app-live.ts` (`validateAbemaAppLiveSelection`) |
| ABEMA metadata runtime (#1374) | `abema_metadata_runtime` (its page and verification episode), `abema_metadata_operation_rules` (each operation's failure prefix and whether it runs account-bound), `abema_metadata_refusal` (which page failures an operation reports), `abema_metadata_csp`, `abema_metadata_request` (one request alone: what it is and whether it goes to the provider), `abema_metadata_admission_start`, `abema_metadata_admit` (the run's ordered admission: guest, profile, challenge and token, the series chain, and the replay token, slots and manifests) | `AbemaMetadataRuntimePolicy.kt` (`AbemaMetadataRequestAdmission`), `AndroidAbemaMetadataRuntime.kt`, `AbemaMetadataRuntimeCoordinator.kt` | not used |
| ABEMA public bundles (#1374) | `abema_public_bundles` (`providers/abema/bundles.json`, compiled in), `abema_public_bundle_limits` (2 MiB, 30 s per file, 10 s to connect and without progress), `abema_public_bundle_response` (the status, content type and declared length a download needs, #1494) | `AbemaPublicBundleCache.kt`, `AbemaPublicBundleHttp.kt` | `abema-runtime.ts` (desktop); the web worker and fixtures keep generated copies checked by `scripts/abema-bundle-manifest.py` |
| ABEMA bootstrap reads (#1300) | `reveal_abema_bootstrap_media_token`, `abema_bootstrap_region`, `abema_bootstrap_channel`, `abema_bootstrap_slot` (with the saved account's Premium and Chase expiries, #1554), `abema_bootstrap_program`, `abema_bootstrap_episode_source`, `abema_bootstrap_delivery_episode_source` (for the delivery the host plays, #1646), `abema_bootstrap_channel_source`, `abema_bootstrap_slot_source`, `abema_bootstrap_limits` (the sample channel list and what the page hands back, #1554) | `AbemaBootstrapDriver.kt` (drives `native-bootstrap.js`, handing each request its `abema_response_bytes` limit) | not used |
| ABEMA native bootstrap page (#1374) | `abema_bootstrap_page_url` and `abema_free_window_open` (#1646, iPhone only), `abema_app_version`, `abema_identity_valid`, `abema_sample_ids` and `abema_preparation_limits` (#1554: the historical sample, and how long preparation waits on the page and how often it looks), `abema_bootstrap_csp`, `abema_bootstrap_request_allowed`, `abema_bootstrap_refusal_category`, `abema_device_type_id_valid`, `abema_modern_channels_url`, `abema_bootstrap_context_channels_url` (#1813, iPhone only: an account's airing slot's modern channel list, from the page's answer), `abema_bootstrap_program_url`, `abema_license_url`, `abema_bootstrap_phase_refusal` | `AbemaNativeBootstrapPolicy.kt` (what the page may request, its content security policy and refusal categories); `AbemaBootstrapDriver.kt` (hands `native-bootstrap.js` each request URL, the app version and a channel or slot's license, checks a replay's license and maps a read refusal to the page's phase); `ConfiguredAbemaPlaybackResource.kt` (identity grammar, also read by the catalog transports and `AbemaChannelCatalog.kt`); `CachedPrototypeAbemaSession.kt` (sample and preparation limits). The page keeps the provider's own module calls and its check of the provider's device type request and answer, which it serves to the provider's module inside the page | `abema_identity_valid` (#1554): `abema-app-guest.ts`, `abema-app-catalog.ts`, `abema-app-discovery.ts`; the scope modules the provider frame also loads keep a copy of its grammar (`abema-app-scope.ts`, `abema-protected-binding.ts`). `abema_preparation_limits` (#1554): `abema-provider-frame.ts` (the source preparation's readiness deadline). `abema_app_version` (#1554): `abema-app-guest.ts` hands it, with the gateway URL from `abema_request_url`, to `abema-app-worker.ts` |
| ABEMA slot authority (#1374) | `abema_slot_receipt`, `abema_slot_receipt_check`, `abema_slot_mode_select`, `abema_slot_chase_current`, `abema_slot_needs_premium`, `abema_slot_premium_current`; `abema_slot_account_start`, `abema_slot_authority_check`, `abema_slot_authority_select` and `abema_slot_available_until` (#1813, iPhone and desktop: an account's Premium and Chase receipts for a slot from its subscription profile, their checks in Android's order, the source mode's selection and when they end its catch-up); `abema_account_slot_plan` (#1856: `abema_bootstrap_slot`'s slot rules with the account's receipts, without its page, for a host whose page prepares the source) | `AbemaSlotAuthorityReceipt.kt`, `AbemaSlotChaseAdmission.kt`, `AbemaSlotLinearAdmission.kt` (they keep the scope identity, the clocks and the lock) | `abema-playback-account.ts` (desktop, #1856) |
| ABEMA replay streams (#1373) | `abema_replay_stream_allowed`; `abema_replay_delivery_argument` and `abema_replay_stream_delivery` (#1646, iPhone only: which deliveries the host plays, and which one a stream is) | `AbemaBootstrapDriver.kt`, on the stream `native-bootstrap.js` chose (its `nativeFilter` keeps the provider-side choice) | `abema-app-replay.ts` (`validateAbemaAppSelection`), on the stream `abema-app-worker.ts` chose with the same filter; the provider frame checks again with its tested copy in `abema-protected-binding.ts` |
| ABEMA replay lengths (#672) | `abema_replay_length_slot`, `abema_replay_length_manifest`, `abema_manifest_seconds`, `reveal_abema_media_token` | `AbemaMetadataRuntimeCoordinator.kt` (`replayLengths`, #1340); the provider's selector still runs in `metadata-runtime.js` | `abema-app-guest.ts`; desktop main's CORS rules (`policy.ts`) |
| ABEMA media URLs | `abema_cdn_host`, `abema_media_source_verdict`, `abema_replay_source_bound`, `abema_declared_media_verdict`, `abema_replay_delivery_source_bound` and `abema_hls_request_verdict` (#1646, iPhone only: an HLS replay's selection, and what its player may ask for), `abema_license_allowed`, `abema_license_request_admissible` (the license rule bound to the content the URL names, #1494) | `AbemaCdnReview.kt`, `AbemaSlotNativePlayback.kt`, `AbemaReplayNativePlayback.kt`, `AbemaNativeBootstrapPolicy.kt`, `CachedPrototypeAbemaSession.kt`; `AbemaBootstrapDriver.kt` binds a configured replay's selection (#1373) | `abema-app-live.ts`, `abema-app-replay.ts`, and the app page's check of the player packet (`abema-provider-frame.ts`, #1373); desktop main's CORS rules for the player frame's media and license (`policy.ts`, #1373); the provider frame, whose policy does not let it compile the core, checks again with its tested copy in `abema-protected-binding.ts` |
| ABEMA timeline thumbnails (#673) | `abema_timeline_prefix`, `abema_timeline_geometry`, `abema_timeline_sheet_url`, `abema_timeline_sprite_allowed`, `abema_timeline_limits` (#1554); `abema_timeline_answer_prefix` (the web's read of a slot or program answer, which Android reads with its bootstrap) and `abema_timeline_sprite_possible` (desktop main, which sees a sheet's address without its item) | `AbemaTimelineThumbnails.kt` | `abema-app-guest.ts` (the prefix, after a replay's eligibility or a slot's catch-up plan), `scrub-preview-sources.ts` (the desktop app only); desktop main's `abema-timeline-sprite` CORS rule (`policy.ts`) |
| ABEMA guest chain (#1300) | `reveal_abema_guest_value`, `abema_guest_profile_user_id`, `abema_challenge_body_valid`, `abema_challenge_uri_valid`, `abema_device_challenge_expires_in`, `reveal_abema_device_challenge_value`, `abema_device_token_refusal` (the answers and request bodies `metadata-runtime.js` used to read itself; with `abema_token_body_valid` for the token request body) | `AbemaMetadataRuntimeCoordinator.kt` (guest sign-in and the account operations), `AbemaMetadataGuestReads.kt`; Android no longer calls `abema_account_challenge_deadline`, `reveal_abema_account_challenge_value` or `reveal_abema_validation_context_value`, which read the page's former projections | not used |
| ABEMA TV sign-in (#1989) | `abema_sign_in_methods` (TVs offer the QR code first, then ABEMA's email page; phones and tablets the email page; the email page only with a web view, so Apple TV offers the QR code alone, #2039), `abema_sign_in_choices` (`AbemaSignInChoices`: the main button's line and method, the other methods beside it and the menu's sign-in-again items, from `abema_account_controls`' main line; without a web view no Open account, so no main button while connected), `abema_device_sign_in_apply` (`AbemaDeviceSignInState`, `AbemaDeviceSignInEvent`, `AbemaDeviceSignInAction`, on Twitch's device sign-in steps; a 429 or 5xx poll is repeated as one that did not reach ABEMA), `abema_device_poll` (pending only on 400 `AUTHORIZATION_PENDING`, as seen; `SYNC_CODE_FLOW_EXPIRED` expired with the other expiry codes, which, like the remaining codes, are read from ABEMA's code list and not yet seen; otherwise 429 and 5xx unanswered), `reveal_abema_device_token_value` (a granted answer's bearer and user ID, as the 2026-12-26 runs showed the answer), and the challenge's user code from `reveal_abema_device_challenge_value`; the screen's: `abema_device_sign_in_account_progress` (the account status line's progress), `abema_device_sign_in_shows_activation` (the QR code and code show while requesting, waiting or paused), `abema_device_sign_in_progress_text`, `abema_account_device_help_text` (the TV's help, with the QR paragraph, and without the email sign-in's where there is no web view), and the settings lines `SignInWithQrCode`, `SignInAgainWithQrCode`, `SignInAgainByEmail`, `AbemaActivationQr`, `AbemaActivationQrHelp`, `AbemaActivationQrUnavailable` | `requestAbemaDeviceSignIn` (`AbemaDeviceSignIn.kt`), `AbemaAccountConnectionController.connectDevice`, `AbemaAccountConnectionScreen.kt` | not used |
| ABEMA TV session (#1989) | `abema_device_grant_check` (an approved answer is a grant the TV keeps: not the guest's account, an expiry ahead and the guest bearer's device), `abema_device_sign_in_grant_check` (that check, refused unless the answer also set a `user_session` cookie that reaches the renewal), `reveal_abema_device_grant_device_id`; `reveal_abema_device_session_cookie` (`AbemaDeviceSessionAnswer`: the `user_session` cookie kept after an answer's `Set-Cookie` headers, by RFC 6265 domain and path matching; an empty value or `Max-Age` of zero or less deletes it, and `Expires` is not read); `reveal_abema_set_cookie_headers` (#2039: the headers again from the one value Apple's `HTTPURLResponse` joins them into, for the Apple host); the renewal: `abema_device_renewal_url`, `reveal_abema_device_renewal_body`, `abema_device_renewal_answer` (`AbemaDeviceRenewal`: renewed, signed out on any 401, since the renewal sends no bearer and only the saved cookie can be refused; temporary on 429, 5xx or an unread body, otherwise refused), `reveal_abema_device_renewal_bearer`. The saved account keeps the device ID and cookie in its grant record (`abema_grant_replace_device`, `reveal_abema_device_id`, `reveal_abema_device_cookie`, [data model](core-data-model.md#abema-grant)) | the renewal and the record: `AbemaDeviceRenewalOperation`, `AbemaAccountGrantStore.replaceDeviceSnapshot`; the sign-in: `requestAbemaDeviceSignIn` | not used |

- **Helix pages.** Status 200 with a body of at most 128 KiB holding a JSON
  object whose `data` is an array of at most 100 objects. Only the listed
  public fields are read; each read field must be a scalar, and a string of
  at most 2,048 units. Every other field is ignored, whatever its value.
  `pagination`, when present, is an object whose optional `cursor` is 1 to
  2,048 UTF-16 units without control or format units; its other fields are
  ignored. IDs are digits without a leading zero (1 to 32), logins
  `[a-z0-9_]{1,64}`, and display names and titles 1 to 160 units, trimmed,
  without control or format units. Search rows must state `is_live`; stream
  rows must be `live` and carry their broadcast ID; videos are `archive`,
  `highlight` or `upload`, with a length such as `1h2m3s` of 1 second to 7
  days when well formed. Duplicate rows are kept for the adapter.
- **Following.** Read whole, then ordered (#1178): followed-channel pages
  until more than 500 channels are known or none remain (a repeated channel
  keeps its first place), then, unless none is followed, the followed live
  streams until more than 500 are known or none remain (#1190: a live
  channel not read is listed from its stream). A cursor an endpoint gave
  before, more than 32 followed-channel or 16 live-stream pages refuse it.
  The result is at most 500 channels in Following's order, chosen live
  first (in the streams' order) and then the read offline ones newest follow
  first, and, when more are known, the next of them, which
  `catalog_page_apply` withholds as truncated.
  The order is live first, then by name upper- then lower-cased with
  Unicode's full case mappings and compared by code point, then login, then
  ID: no locale collation or normalization, so it is the same everywhere.
- **Schedule.** 404 is no schedule. The earliest segment start after now that
  has no cancellation and does not overlap the vacation; every segment is
  checked. Timestamps are RFC 3339 with seconds, an offset of at most 18
  hours and up to nine fraction digits, truncated to milliseconds.
- **Rate limits.** `Ratelimit-Reset` of 1 to 20 ASCII digits is the reset in
  epoch seconds; otherwise a minute from now. The result stays within the
  next day and not before now.
- **ABEMA requests.** The fixed URLs of the requests Android's runtimes and
  the web's guest make: guest login, program, playback resources, the
  channel list, a slot (`?include=payperview`), the three series content-list
  requests, the timetable, a search, the public region page and its two CDN
  checks. IDs are
  `[A-Za-z0-9][A-Za-z0-9_-]` up to 128 (programs, series, seasons, groups)
  or 64 (slots); an ARIN is `[A-Za-z0-9_:.~-]` up to 256 and not `.` or
  `..`. Contents ask for 20 rows, newest or oldest first, at an offset that
  is a multiple of 20 up to 9,980, for 1 to 4 distinct viewing types of 1 to
  99. A URL is read back by building the request it names and comparing the
  text exactly, so no other spelling (an explicit port, a changed query
  order, an escape) is admitted. A search (#946) is a summary of 8 rows a
  result group, or 20 rows of one of the six content groups at an offset
  that is a multiple of 20 up to 9,980; its query is 1 to 160 units without
  surrounding space or control or format characters, written as Java's
  `URLEncoder` writes it. The profile URL (the guest's private user
  ID) and the media-token query are not in the grammar and stay with the
  hosts.
- **ABEMA series.** As Android's metadata runtime reads them, with its
  bounded JSON reader (repeated keys and unpaired surrogates refuse). The
  structure (256 KiB, depth 24, 50,000 values) chooses the requested season,
  else the one holding the requested group, else the first with episode
  groups, else the first, and the requested group or the season's first;
  season and group IDs carry the series ID as a prefix, group names are 1 to
  64 units and a season name, kept when present, 1 to 160. Sections (64 KiB)
  give every section's viewing types in first-seen order, at most 4
  distinct. Contents (512 KiB, depth
  24, 50,000 values) give at most 20 episodes and broadcast slots, without
  live events, with their titles and lengths, and whether 20 rows came.
- **ABEMA timetable and search.** As Android's metadata runtime reads them
  (#946). The timetable (16 MiB, depth 24, 600,000 values, 40,000 slots;
  #1981)
  checks its channels, dates and slots and keeps the first 501 slots, of
  one channel when one is asked for, with a length from their times (1
  second to a week) and, for a channel, the times; a repeated slot refuses,
  and a slot whose title cannot be shown is left out (#1822).
  A search answer (512 KiB) is a summary's content groups, spot groups
  skipped, at most 8 rows each, or one group's page of at most 20 rows, with
  each group's total (at most 1,000,000). Rows are episodes, seasons
  (`seriesId/seasonId`), series, slots (`channelId/slotId`) and live
  events; a result listed twice must keep its title. The result Android's
  isolated process returns stays within its limit (256 KiB for a timetable,
  64 KiB for a search).
- **ABEMA program and slot titles.** As Android's metadata runtime read them
  before its page became a fetch wrapper (#1300). A program answer (512 KiB,
  depth 16, 4,096 values, 1,000 items per array) is an object whose `id` is
  the requested episode and whose `episode.title` is the title; a slot
  answer's `slot` has the requested `id` and `channelId` and its `title`.
  A title is 1 to 160 UTF-16 units, not surrounded by white space, without
  control or format characters.
- **ABEMA guest sources.** The channel list (at most 500 channels) gives the
  one configured channel's advertised playlists; a closed channel refuses as
  `channelClosed` and a DRM channel (or a mistyped `drm`) as `channelDrm`.
  The region page (512 KiB) must hold one `__CLIENT_REGION__` that is
  allowed, Japan and division 0, naming one of the two CDN checks. A slot's
  plan takes the viewer's capabilities (`continuous` broadcast playback and
  `premium`) and an account's Chase authority IDs (none for a guest): a slot
  that has not started gives its start, one airing now plays its channel, and
  an ended one needs Free catch-up, Premium catch-up or Chase play. A slot
  without them is `notFree`, one past its window (or without a held Chase
  authority) `windowClosed`, and everything else `ineligible`. Replay
  eligibility needs a free, unrented, unpartnered program and, for a
  configured episode, its 1 to 64 advertising terms; the fixed diagnostic
  sample needs its own end instead. A program not labelled free is
  `notFree`, one past its free window `windowClosed`, and the other refusals
  `ineligible` (#1753).
  A playlist is read in its canonical form: lowercase `https://` on the CDN
  family without port or user information, a plain `.mpd` path (a channel's
  under `/channel/{id}/`, a slot's naming the slot); a channel's may end in
  an empty `#`, as Android's does.
- **ABEMA bootstrap reads.** Android's native bootstrap reads its guest
  sources with these rules and returns Android's closed refusals
  (`AbemaBootstrapReadError`): each names the page phase and category it
  reported before (#1300). The media token answer is at most 64 KiB and
  its token 1 to 8,192 printable ASCII characters, the rule
  `reveal_abema_media_token` and the web's player packet apply to the same
  token (#1373). The
  region page, configured channel list and answers 512 KiB, the fixed
  diagnostic sample's channel list 1 MiB with its earlier, looser rules. A
  slot read also takes whether a continuous run's Premium has lapsed, which
  refuses an ended slot as `premiumLapsed` but still plays one airing now. A
  program read gives the ARIN, when its earliest stated window closes and
  the timeline prefix. The selected-source checks are the page's
  former rules: the episode manifest names the episode with the single media
  token; a channel playlist keeps the core's canonical playlist, the closed
  legacy query and, for the modern context, the device type the page used;
  a slot manifest follows the replay-length manifest rule.
- **ABEMA replay streams.** A replay plays the provider's first available
  stream that is DASH with ABEMA's custom Clear Key system ID and not
  raw-key, as Android's native host chose before (#1373); its advertised
  manifest's ad mode is one the player opens directly: none, client-side
  ads (CSAI) or ABEMA's default. A MediaTailor manifest needs a server-made
  session manifest the player does not have. The provider's runtimes filter
  the gateway's streams; the native host or app page checks the chosen one
  with the core.
- **ABEMA replay lengths.** As Android's metadata runtime reads a listed
  broadcast's length (#672): its slot answer must be the requested slot and
  channel, ended by now, with `flags.timeshift` true and a `playback` object,
  which goes to the provider's selector unchanged (as JSON); a DRM mark is
  the selector's `isDrm`, not a refusal. The selected manifest must be on the
  CDN family, name the slot in a plain `.mpd` path and carry exactly the
  closed legacy query with the media token, each value read as
  `URLSearchParams` reads it (a host without the token, desktop main, admits
  any printable one). The selected catch-up manifest has one static DASH root; its
  length is the root's `mediaPresentationDuration`, else the sum of its
  periods' durations, in whole seconds rounded half up, from 1 second to 7
  days. Comments are skipped; a document type, entity or CDATA section
  refuses. The media token (`reveal_abema_media_token`, 64 KiB answer) is an
  object's `token` of 1 to 8,192 printable ASCII characters.
- **ABEMA guest chain.** As Android's metadata runtime read them before its
  page became a fetch wrapper (#1300); every answer is at most 64 KiB, strict
  JSON with escaped duplicate keys refused. The guest login answer is a flat
  object of only string `user_id` (an account ID), `access_token` (1 to 8,192
  printable ASCII characters) and optional `refresh_token` (up to 8,192). The
  guest's profile (depth 16, 4,096 values, 1,000 items per array) names its
  account ID in `profile.userId`; an escaped unpaired surrogate elsewhere is
  accepted, as the page's reader did. The device-authorization request body is
  exactly `{"client_id": ...}` for that ID (1 KiB). The challenge has exactly
  `device_code` (1 to 2,048 printable ASCII characters), `user_code` (1 to
  64), `verification_uri`, `verification_uri_complete` and `expires_in` (a
  whole number of 1 to 3,600 seconds, read as JavaScript reads numbers). Both
  URIs are at most 2,048 printable ASCII characters under `https://abema.tv/`
  that Chromium's URL serialization leaves unchanged, with no `.` or `..`
  segment and, decoded, valid UTF-8 without control or format characters or
  `\`. A token refusal body is `OVERSIZED`, `MALFORMED`, `UNVERIFIED` (not a
  flat object of `code`, `message` and `reason` of the reviewed types),
  `EMPTY` or the `FLAT_` set it holds, with its code and reason `ABSENT`, a
  reviewed word (by name or number) or `UNRECOGNIZED`.
- **ABEMA media URLs.** Each rule is the stricter of Android's and the web's
  before the move. A media URL is `https://` on the CDN family (one lowercase
  label of 1 to 55 letters, digits or hyphens, not starting with a hyphen,
  then `-abematv.akamaized.net`) with no port, not even `:443`, no user
  information or fragment, and a plain path without escapes, repeated
  slashes or dot segments. A selected manifest is the content's own `.mpd`
  with its closed query: a replay's `t` and `enc=clear` without `dtid`, a
  channel's legacy selector keys, a broadcast slot's with `ccf=0`. A replay
  is also bound to the provider's advertised manifest with only the
  provider's manifest-query pairs (`getManifestQuery`), `t` and `enc=clear`
  added, on every platform: Android's bootstrap driver, the web's app page
  and its provider frame (#1373). Declared files stay on the
  manifest's host with no query. The ClearKey license is a `POST` or its
  preflight to the exact endpoint, bound to the content. Route host
  allowlists are tables of the purposes' hosts; matching lowercases a host
  and drops one trailing dot, as the Go route bridge does.
- **Twitch catalog requests.** Each request is a fixed `GET
  https://api.twitch.tv/helix/…` URL with its fields form-encoded (as Java's
  `URLEncoder` and `URLSearchParams` write them) in a fixed order: listed
  pages ask for 20 rows after Twitch's cursor, and Following's followed
  channels and followed live streams for 100; users and streams name 1 to
  100 IDs, each once; a search is 1 to 160 units without surrounding white
  space, a cursor 1 to 2,048, both without control or BMP format units; a
  schedule starts at a millisecond instant of years 1970 to 9999, written as
  Java's `Instant.toString`. The route guard admits exactly those URLs
  (`twitch_helix_url_valid`): Android's `TwitchHelixTransport` and the web
  account's closed fetch (`admittedTwitchAppApi`), which loads the core
  before it admits a Helix request and refuses it if the core cannot load. 200
  is read, and a schedule's 404; the first 401 refreshes the grant and
  repeats the whole operation, a second needs access, as 403 does; the first
  503 is retried after 250 ms; 429 waits for the reset; anything else is
  temporary. The web's account refreshes the grant and repeats the request
  itself, so a 401 reaching its catalog needs access.
- **Twitch paging and page checks.** A listing refuses a cursor it has
  followed before (kept as SHA-256 keys) or a 257th page. Live status reads
  the listed broadcasters' streams together (at most 100 to a request,
  `twitch_live_batches`), at most 16 pages, refusing
  another broadcaster's stream or a repeated cursor (Following reads its
  followed live streams instead, below). An exact user or video
  lookup is one matching row or none on a single page; a channel's own
  streams page is live with one exact row and offline only when empty
  without a next page. Both hosts keep each continuation once, for the
  listing that received it, at most 32 per account, forgotten when access
  is lost.
- **Twitch Continue watching.** The request is a fixed GQL body (the
  first-party shelf query for 20 videos, identity and progress fields only);
  the host adds the token header. The answer is at most 64 KiB of strict JSON
  (no repeated key or unpaired surrogate escape) nested at most 16 deep, with
  at most 2048 values, strings of at most 4096 UTF-16 units and numbers of
  at most 64 characters within a double; over a limit is `ResponseLimit`. It
  has no non-`null` `error` or `message`, `errors` is absent or empty, and
  `data.currentUser.id` must be the account (`UserMismatch`). At most 20
  edges, each a unique video ID (digits), the owner's ID and login, a title
  of 1 to 160 units that is plain once trimmed as Kotlin trims, a position
  and `lengthSeconds` of 0 to a year, and `updatedAt` as integer epoch
  milliseconds or an instant as Java 17's `Instant.parse` reads it. The shelf
  keeps, in Twitch's order, the videos started, watched within 14 days
  (inclusive) and at most 95% through; a length rounding to 1 second to 7
  days is its display duration.
- **Seek previews.** Twitch's request is a fixed anonymous GQL body naming
  the video. Its answer (200, `errors` absent, `null` or empty) names the
  storyboard: `https://` on a storyboard host (`d` and 8 to 32 lowercase
  letters or digits, then `.cloudfront.net`, the route table's pattern), no
  user information, port, query or fragment (an empty port, which Java's URI
  reads as none, as Android did), and the path
  `/{1 to 160 of [A-Za-z0-9_-]}/storyboards/{video}-info.json`. The
  storyboard is an array of 1 to 8 qualities; one missing `images` or an
  integer field refuses it, and the first usable `high` quality is
  preferred, else the first usable `low` one: 1 to 1000 of the video's sheet
  names (`{video}-{quality}-{0 to 9999}.jpg`) in the storyboard's directory,
  1 to 100,000 tiles, an interval of 1 second to a day, 1 to 64 columns and
  rows, tiles 16 to 1024 by 9 to 1024. Numbers are read as Java's `int`
  reads them (fractions truncate, integers wrap); Android's decoder also
  read numeric strings, which now refuse the storyboard. ABEMA's prefix is
  `https://image.p-c2-x.abema-tv.com/media/{slots|programs}/{id}/{1 to 64 of
  [A-Za-z0-9_-]}/timeline` for the selected slot or program; its sheets are
  10 × 6 tiles of 192 × 108, one per 10 seconds, at `{prefix}/{600·k}.png`
  through the host's resizer (`?width=1280&quality=50`), at most nine digits
  of seconds. Hosts fetch only the sheets the allowlists admit.
- **Catalog search and rate limits.** A search is 1 to 160 units without a
  control or BMP format unit, trimmed of white space as Kotlin trims it. A
  rate limit's retry time is kept within the next day and not before now,
  or a minute from now when the provider states none.
- **ABEMA channel catalog.** 200 is read, 429 waits for `Retry-After` and
  anything else is temporary. A search lists the channels whose name or ID
  contains it, ignoring case as Kotlin's `contains(ignoreCase = true)` does
  (each UTF-16 unit's simple case mapping). Listings are shown 20 channels a
  page. A lookup takes a public link's channel or the input without
  surrounding spaces, and must be a channel ID.
- **ABEMA Schedule and Search paging.** A schedule snapshot of at most 501
  slots is shown 100 a page. A search first reads the summary of every result
  group, then continues through the groups with more rows than the summary
  answered, in its order: each from offset 0, 20 rows on while its stated
  total goes beyond them, then the next group, until none remain. A row is
  listed once, at its first place, unless an earlier page listed it; over 600
  rows in all, a 65th group request or an offset past 9,980 fails the page as
  temporary. Hosts keep each continuation's position (its groups, offset,
  listed rows and request count) and send the requests.
- **JSON.** A leading byte-order mark is skipped, as both platforms' decoders
  do. A repeated key keeps its last value, as Android's `org.json` and
  `JSON.parse` do. Other malformed JSON, including trailing text, is refused.
- **Privacy.** A refusal is one error variant carrying nothing from the body.
  Results hold only public metadata; Android keeps its redacted model
  descriptions.
- **ABEMA JSON.** ABEMA bodies (at most 512 KiB) are checked strictly before
  anything is read: RFC 8259 only (no byte-order mark or trailing text), no
  repeated key, no unpaired surrogate escape, at most 32 levels and 16,000
  values counting ignored fields, and no number beyond a double as an object
  member (Android's `org.json` refuses one). Over a nesting or value limit is
  `InvalidResponse` for the channel list and `ResponseLimit` for My List and
  History, as Android had it.
- **ABEMA channels.** `channels` holds at most 500 objects; IDs are
  `[A-Za-z0-9][A-Za-z0-9_-]*` of 1 to 64 characters and unique, names 1 to 160
  units without control or BMP format units, trimmed and not blank. Every
  other field is ignored.
- **ABEMA My List and History.** At most 20 references and 500 dataset rows
  (and 500 slot IDs in a reference). References join their dataset rows by
  type and exact ID (`[A-Za-z0-9][A-Za-z0-9_-]*`, at most 64 characters for
  slots and timeshifts, 128 otherwise); a slot's identity is
  `channelId/slotId`. A missing join, repeated dataset ID or unknown type
  refuses the page; repeated references are listed once. Titles are 1 to 160
  units, not blank and without control or format characters in any plane,
  returned trimmed. History types are names or numbers (`TIMESHIFT` or 1,
  `VOD` or 2, `LIVE_EVENT` or 3); `histories` must be present and `null` is
  empty, as are `null` dataset arrays. `paging.next` is absent, `null` paging
  or empty for none, otherwise 1 to 2,048 BMP units without control or format
  units. A page's request (#946) asks for 20 entries with live events (My
  List newest updated first, with its dataset), and a continuation follows
  as `next`, written as Java's `URLEncoder` writes it.
- **ABEMA Retry-After.** 1 to 19 digits of seconds (at most a day), or an RFC
  1123 date (weekday optional and checked, one- or two-digit day, four-digit
  year, `HH:mm` with optional `:ss`, `GMT` or a `±HHMM` offset) kept within
  [now, now + 1 day]; otherwise unknown, and the adapter waits a minute.
  Android's lenient `java.time` also read two-digit years, one-digit times
  and two-digit offsets; those are now unknown.
- **ABEMA manifests.** Lexical hints only, for the diagnostic access probe:
  a DASH body is an `MPD` element (`<MPD` or `<prefix:MPD` followed by
  white space or `>`), protected when it has such a `ContentProtection`
  element; its `schemeIdUri` values (case-insensitive, the last in each
  element) name Widevine, PlayReady, ClearKey or Marlin, several of them,
  or common encryption. An HLS playlist's non-blank trimmed lines start with
  `#EXTM3U`; a key naming `abematv-license://` or any key but
  `METHOD=NONE` is a protection marker, otherwise it is a master or media
  playlist. A master's first variant is the line after its first
  `#EXT-X-STREAM-INF`; the host resolves and allows it.
- **ABEMA News sources.** The `abema-news` channels' advertised `dash` or
  `hls` URLs in list order, for hosts that take the first (the probe) or
  require exactly one (News native playback). The host checks the URLs.
- **ABEMA bearer claims.** Unverified: TLS issuance and a matching profile
  establish acceptance. A bearer of 1 to 6144 printable ASCII characters in
  three base64url parts (Java's decoder: a lone final character is refused,
  unused bits ignored), whose middle part is strict UTF-8 account JSON with
  `sub` equal to the account's user ID and an integer `exp`. Expired when
  `exp` is not positive, is beyond 9,007,199,254,740 seconds (what
  JavaScript holds exactly in milliseconds) or is not after now. The device
  ID is the `dev` claim, 1 to 256 printable ASCII characters, from a bearer
  that still gives the stored expiry.
- **ABEMA account answers.** Account JSON is a strict object of at most
  64 KiB (8 KiB for claims), nested at most 16 deep, with at most 4096
  values, 1000 elements per array and every number within a double. The
  content type is `application/json` with at most `charset=UTF-8`
  (optionally quoted, ASCII case-insensitive, Java's ASCII `\s`). A profile
  answer is read for 200, rejected for 401 or 403 and inconclusive
  otherwise; its `profile.userId` is `[A-Za-z0-9_-]{1,256}`. An email answer
  is rejected for 401 or 403, unregistered for 404 and inconclusive for
  other statuses; a 200 body with only `email` and an optional boolean
  `hasPassword` is unregistered for a `null` or empty email and registered
  for one of at most 320 UTF-16 units without white space, control or BMP
  format characters, else inconclusive. The email is never returned. Hosts
  pass bearers and bodies in; only the expiry, device ID, user ID and
  registration come out, as plain values the hosts already keep.
- **ABEMA device authorization.** Account JSON as above. The runtime's
  challenge (24 KiB) has exactly `guestId` (equal to `clientId`, an account
  ID), `guestBearer` (1 to 8192 printable ASCII characters), `deviceCode` (1
  to 2048), `tokenBody`, `verificationUri` and an integer `expiresIn` of 1 to
  3600 seconds; it is expired at its deadline. Its token body (8 KiB) has
  exactly this `client_id` and `device_code`, the device-code `grant_type`
  and `device_type` 3. The verification page is `https://abema.tv` (no port)
  with a path and optional query in Java's URI character classes, no
  repeated `/` or dot segment (also decoded), and decodes to UTF-8 without
  control or format characters, `\` or U+FFFD. A validation context has
  exactly `guestId` and `guestBearer` and is expired unless its deadline is
  at most 45 seconds ahead. A poll's 400 answer of exactly a string `message`
  and `code` 16 or `"AUTHORIZATION_PENDING"` is pending; its 200 answer of
  exactly `access_token`, a `Bearer` `token_type`, a `refresh_token` of at
  most 8192 units and a non-guest `user_id` is granted when the bearer's
  claims give an expiry; anything else is refused.
- **ABEMA subscription profile.** For the expected account and clock, from
  a 64 KiB account JSON profile: premium is the latest unexpired
  subscription with an `isPremium: true` viewing authority; Chase claims are
  unexpired subscriptions' feature authorities of type 2 or
  `FEATURE_AUTHORITY_TYPE_CHASE_PLAY` with IDs of 1 to 256 units, unverified
  when an authority is malformed or there are more than 1000 IDs or 65,536
  units of them. A malformed subscription, expiry or viewing authority is
  inconclusive.
- **ABEMA account approval browser.** URLs are read as Android's
  `java.net.URI` reads them, from the raw text, so every platform gets the
  same answer: 1 to 8192 printable ASCII characters without `\`, `https://`,
  a host with no user info and at most an explicit `:443`, then a path,
  query and fragment in Java's URI character classes with valid escapes; no
  repeated `/` and no `.` or `..` segment, also once the path is decoded;
  decoded (a `+` stays a `+`), UTF-8 without control or format characters,
  `\` or U+FFFD. Hosts compare exactly (no case folding, trailing dot or
  IDN). Pages stay on `abema.tv` and `auth.abema.tv`; resources may also be
  provider-owned `*.abema-tv.com` hosts (lowercase DNS labels, at most 253
  characters) with any method, and the two region resources exactly, with
  `GET`. The email request is
  `https://api.p-c3-e.abema-tv.com/v1/users/{id}/email` exactly, captured from
  an `abema.tv` page with at most one `Origin`, `https://abema.tv`, and
  exactly one `Authorization` of 8 to 6151 UTF-16 units starting with
  `Bearer` (in any case) and a space. The region request carries no credential header and at most
  one account-page `Origin`; its answer is refused on a redirect, a status
  outside 100 to 599 or an `Access-Control-Allow-Origin` other than one `*`
  or account page. An automatic renewal fails when its main frame or the
  captured account's email `GET` fails, or when its page has not committed
  within 30 seconds (never past its deadline). Desktop previously refused
  an explicit `:443` and a pathless URL that Android accepts (WHATWG
  parsing, which Electron's URLs come from, never yields either) and
  accepted some URLs Android refuses, such as `|`, `^` or `{}` in a path or
  query, a repeated `/`, or `..` hidden behind an escaped `/`; it now
  refuses them as Android does.
- **ABEMA account status and readiness.** A saved grant is usable from its
  acceptance until its expiry, and never before the latest wall time the
  session found it usable or accepted one: a clock set back before that
  needs reconnection (Android's rule; desktop now applies it too). With
  nothing validated the status is paused in the background, else unverified
  with a saved account, else missing; a failed action leaves reconnection
  for an expired grant, storage for storage, not verified for a refused or
  unverified answer, and temporary otherwise. Both apps keep the session as
  the core's state (#1374) and send it each change: a read, a return to or
  from the foreground, a grant about to be used (the host says whether its
  own checks passed: Android's route owner and the bearer's expiry), a
  validation, a replacement or restored grant, a lost store revision, Forget
  and a failure, which keeps a validated grant still usable. The hosts keep
  the grant, its store revision and which work is stale. Desktop's account
  flow sends the same events at Android's steps. Which action starts is
  also the core's (#1374): nothing starts once the section has closed, in
  the background, while another action runs or while Forget runs; reading,
  checking and an automatic renewal through the sign-in page also wait for
  any sign-in or renewal in progress; a new sign-in starts while another
  waits and replaces it (the host ends the waiting one, and cancels a
  renewal joined to it); an action still busy when it ends shows idle,
  while a sign-in already handed to ABEMA's page keeps what it showed. The
  readiness memo is Android's coordinator: one renewal at a time per
  sign-in profile, each with a deadline of at most 90 seconds, at most 32
  remembered, each result remembered for a minute (a temporary failure with
  confirmed cleanup for 10 seconds), and a monotonic clock that goes
  backwards refuses everything after. The host passes the profile's key:
  Android passes the approval slot its browser runs in
  (`abema_approval_slot_key`, #1483), each slot's process holding one
  browser at a time because WebView's proxy override is process-wide, and
  desktop the instance. Android also passes the renewal's route identity
  (#1483): renewals over one route take turns whatever their profile, since
  the main process holds one route engine per conflict identity. Each renewal is known to the core only by a number
  the host assigns; its one-shot ticket, scope and account projection stay
  in the host. Which Android WebView profile an approval browser uses, and
  in which slot, is the core's too (#1467, #1483): an instance's own
  profile, `abema-<instanceId>`, for every interactive sign-in where the
  WebView supports profiles, and for its renewals once a saved sign-in moved
  it there, in its home slot (a moving sign-in picks the slot home to the
  fewest instances); otherwise the shared one, in slot 0. So are the steps
  when an instance is deleted (its own profile deleted from every slot, the
  shared one cleared once no remaining instance uses it) and the document
  recording each moved instance's home (version 1, from one approval
  process, reads as slot 0).
- **ABEMA account texts.** The account section's one-line status, help and
  sign-in line, the readiness notices every Android screen shows and the
  approval browser's lines are Android's English, written once.
- **Secrets.** Functions whose results are secrets (bearers, device codes,
  token bodies, user IDs, Chase authority IDs) are named `reveal_*` and
  return one plain value per call, never a record; each call checks the
  whole input again.
- **ABEMA runtime projections.** The app-owned JSON Android's isolated
  metadata runtime returns over IPC, read in its exact shape: only space,
  tab, CR and LF between tokens, escapes that pair their surrogates, each key
  once. Search is strict JSON (`abema_json_check`) of at most 64 KiB: six
  at most six modules, each `id`, `title`, an integer `total` and at most 8 rows (20 on
  one module's page) of `kind`, `id` and `title`. A series page (32 KiB) and
  a schedule (256 KiB, 501 slots) take keys in any order; their titles are
  1 to 160 UTF-16 units, not surrounded by white space, without control or
  format characters in any plane; episode IDs are `[A-Za-z0-9][A-Za-z0-9_-]`
  up to 128 and slot and channel IDs up to 64; lengths are 1 second to a
  week. A channel's schedule adds its `channelId` and each slot's `startAt`
  and `endAt`, both `null` or both epoch seconds up to 99,999,999,999 that
  differ by the slot's length. Replay lengths (8 KiB) are in key and request
  order, with `unread` at most the request's size.
- **ABEMA source bindings.** At most 4096 UTF-16 units without white space:
  `{"episodeId"|"channelId":…,"uri":…}` naming the expected source, the
  canonical `{"channelId":…,"slotId":…,"uri":…}` (optionally `,"chase":true`,
  or `,"linear":true` where allowed) written without escapes, and a
  playback window `{"uri":…,"expiresAtMs":…}` for the exact URI, its expiry
  `null` (unless one is required) or after now and at most 2^53 − 1. URIs
  come out as plain strings, never inside a record. Hosts keep the requests,
  the ID checks, the URI policies and their catalog types' own checks.

Adapters send the requests, carry out the status plans (the refresh, the
retry's wait), and keep their continuations, listings and snapshots.
Android's Helix transport returns the 200 body instead of a projected field
map.

On 2026-12-08 the user decided, on #1300, that the shared core is the
application and native code only a wrapper; information passing into the core
is not a concern, which retires the limit that only closed results may leave
Android's isolated ABEMA pages. Android's metadata runtime is now a fetch
wrapper: Kotlin builds each discovery URL with `abema_request_url`, the page
fetches it and returns the body, and Kotlin reads it with the core's functions
above ([the fetch wrapper](abema-metadata-runtime.md#fetch-wrapper-and-the-shared-core)).
Its runtime policies still admit each request only when it matches exactly.
Android's native bootstrap is a fetch wrapper too: `AbemaBootstrapDriver.kt`
asks the page for each provider request, reads the held answer back through
the page's handle, reply and body calls, and reads it with the core's
bootstrap functions on a worker; the page keeps the provider modules, the
legacy selector and the licence exchange. The web app reads them all with
the core. Android's
IPC between the isolated process and the app still carries the runtime
projections, which it checks with `abema_json_check` before decoding them.

## Translation and text in the video

`packages/core/src/translation` holds the rules of translation (#643, #765)
and of text in the video (#664), ported from Android, whose results are the
shared rule (#1383). Android and the iPhone (#1751) translate provider text;
a web or desktop version (#950) would use the same functions. Recognized text and translations pass
through the core in memory only: neither the core nor a host logs, stores or
sends them. Text recognition, translation and their models stay native.

| Area | Exports | Android adapter |
| --- | --- | --- |
| A name's printed reading (#664) | `japanese_kana_only`, `japanese_short_kanji_only`, `japanese_kanji_only`, `romanize_kana`, `frame_text_romanizes` (romanized unless the target is Japanese, #1496) | `JapaneseReading.kt`, `FrameTextOverlay.kt` |
| Pairing readings with names (#664) | `frame_text_names_start`, `frame_text_names_pair`, `frame_text_name_tuning` | `JapaneseReading.kt` |
| Translate text in video (#664) | `frame_text_notice_text`, `frame_text_tuning`, `frame_text_enabled`, `frame_text_run`, `frame_text_main_feed` | `FrameTextTranslation.kt`, `NativePairViewer.kt` |
| Sample and chip geometry (#664) | `frame_text_sample_size`, `frame_text_detail_size`, `frame_text_view_box`, `frame_text_clear_area`, `frame_text_chip_place`, `frame_text_chip_text_px`, `frame_text_detail_crop`, `frame_text_detail_box` | `FrameTextTranslation.kt`, `FrameTextOverlay.kt` |
| Stable text (#664) | `frame_text_block` (a block's text and line height from the recognizer's lines, #1496), `frame_text_unchanged`, `frame_text_normalized`, `frame_text_same_box`, `frame_text_boxes_overlap`, `frame_text_stability_start`, `frame_text_stability_update`, `frame_text_stability_clear` | `MlKitFrameTextRecognizer.kt`, `FrameTextTranslation.kt` |
| Translating provider text (#643, #765) | `translation_source_languages`, `translation_source_language_valid`, `translation_source_language_label`, `translation_limits`, `translation_wanted`, `translation_target_language`, `translation_source`, `translation_keeps_original`, `translation_model_retry_due`, `translation_availability`, `translation_settings_text`, `translation_identify` (the Auto Source language for a translator without identification, #1751: `whatlang`, kept only at `translation_limits`' confidence) | `ProviderTextTranslation.kt`, `ProviderTextTranslationSettings.kt`, `MlKitTextTranslationEngine.kt`; on the iPhone `ProviderText.swift`, `ProviderTextTranslator.swift`, `ProviderTextPage.swift` |
| The translator's state (#643, #664; #950, #991) | `translator_state_new`, `translator_state_apply` (a text is asked of the engine once at a time; answers other than unavailable are kept in a cache of the last entries used, keyed by the text sent, its Source language, both targets and whether the glossary applied; a literal is its own text; each pair's model is downloaded once, waited for, and tried again `translation_model_retry_due` after a failure; model and device-language changes carry the availability to show), `translator_state_availability`, `translator_prepare_sources` | `ProviderTextTranslation.kt`; on the iPhone `ProviderTextTranslator.swift`. The hosts run the engine and keep the work they started (coroutines, tasks) by key |
| Glossary (#1752) | `glossary_new`, `glossary_from_batches` (batches with their own title-match words, boundary terms and entries with a `standalone` option), `glossary_applies` (a batch's title-match words in a stream's names: sumo programmes only, user decision 2026-12-16), `glossary_select` (only the batches that apply), `glossary_airing` (a live channel's airing programme among those names, and when to look up its schedule), `glossary_mismatches`, `glossary_merge`, `sumo_terms_glossary`, `sumo_glossary_words`, `frame_text_glossary`, `provider_text_glossary` (one provider text with the batches that apply to it or its stream's names, #1771) | `FrameTextTranslation.kt`, `FrameTextAiringLookup.kt`, `FrameTextOverlay.kt`, `ProviderTextTranslation.kt` |
| Glossary lists (#1752) | `glossary_lists_recent` (the two most recent editions, user decision 2026-12-15), `glossary_lists_entries` (them combined with `glossary_merge`, newer first) | Used through `sumo_glossary` |
| JSA rikishi names (#1752) | `sumo_glossary` (two batches from `providers/jsa/sumo-glossary.json`: the sumo terms, then the shipped and given name lists' two most recent basho, one-kanji names standalone), `sumo_names_recent`, `jsa_banzuke_requests`, `jsa_profile_url`, `jsa_banzuke_parse`, `jsa_profile_name_parse`, `jsa_names_needed`, `jsa_names_list` (names only: id, kanji, kana and official romaji per basho, user decision 2026-12-16) | `FrameTextTranslation.kt`; on the iPhone `SumoGlossary.swift`; `tools/jsa-names` writes the shipped `providers/jsa/rikishi-names.json`, which the core embeds |
| JSA names list update (#1752) | `jsa_names_update_limits` (about once a day, retries 1 h doubling to a day, one request at a time 1.5 s apart, timeouts, answer sizes, 120 profiles per check, a generic User-Agent; user decision 2026-12-16), `jsa_names_check_delay_ms`, `jsa_names_check_record`, `jsa_names_profiles_wanted` (new or renamed rikishi only), `jsa_names_update` (the basho's list beside the stored ones, and whether every name was read), `jsa_names_store_encode`, `jsa_names_store_decode` (the stored text: the check and the lists worth storing, the two most recent basho the shipped copy lacks), `jsa_names_check_start`, `jsa_names_check_next`, `jsa_names_check_answer` (one check's requests in order and what each answer means: a refused or unreadable division or a network failure ends it, a refused or unreadable profile is skipped, a stop ends it before the next request; #1796), `jsa_names_request_wait_ms`, `jsa_names_checked` (what is stored after a check), `jsa_names_check_line`, `jsa_names_error_line` (the Debug log's `NAMES_UPDATE` lines) | `JsaNamesUpdates.kt`, `FrameTextTranslation.kt`; on the iPhone `JsaNamesUpdates.swift`, `SumoGlossary.swift` |
| Picture jumps (#723) | `frame_text_position_check`, `frame_text_stream_position_ms`, `frame_text_discontinuity_action`, `frame_text_discontinuity_resets` | `FrameTextTranslation.kt` |

Android reads text one UTF-16 unit at a time, so a character outside the
Basic Multilingual Plane is never kana, kanji or white space in these rules.
Words split, and recognized text's spaces collapse, at white space as
Android's regular expressions (ICU) match `\s`: tab, line feed, form feed,
carriage return and the Zs, Zl and Zp separators, but not a vertical tab.
A letter is what Kotlin's `Char.isLetter` reports.

The stability filter and name pairing are pure functions of a state record
the host keeps. Pairing may need higher-resolution reads of the regions above
names: `frame_text_names_pair` returns the next region to read, and the host
calls it again with the reads so far until it returns the pairing. The host
computes frame signatures from its own pixels; the core only compares them.

The translator's language names are English names as Java 21's locale data
gives them (for example Bangla for `bn`), the names Android showed; a
device's own locale data could word a few of them differently.

### Shared translator

The iPhone, and later desktop and web, translate with Mozilla's Bergamot in
the core rather than a platform translator, so one engine serves them (user
decision, [2026-12-16](https://github.com/altendky/tachiai/issues/1751#issuecomment-7776108553)).
Android keeps ML Kit for now (#754).

`packages/translator` compiles Bergamot (`inference/` of
`mozilla/translations`, with its Marian fork, SentencePiece, Ruy, intgemm on
x86-64, simd_utils and ssplit-cpp) and PCRE2 with the `cc` crate, without
CMake, in the configuration Firefox ships: single-threaded, no BLAS. On ARM,
integer and float products use Ruy and the SSE code goes through simd_utils'
NEON mappings, as Bergamot's Android build does; PCRE2 is built without its
JIT, which iOS does not allow. `bergamot-sources.json` pins each source
archive by commit and SHA-256, and `scripts/fetch-bergamot-sources.py`
downloads and unpacks them under ignored `build/bergamot/` (no clones or
submodules); `bergamot-notices.json` lists the compiled components and
their licenses, which the Apple build's notices retain
(`collect-licenses.py --translator`). Not compiled: the SentencePiece
trainer, ONNX export, faiss, fbgemm, zlib, cpuinfo and ssplit-cpp's LGPL
nonbreaking-prefix data.

`TextTranslator` loads one direction's files (model, shortlist, vocabularies)
into memory, translates a batch of plain-text strings in order and unloads.
Errors name only their kind; the engine logs nothing and its failures throw
instead of aborting. Text and translations stay in memory.
`packages/translator/tests/model.rs` translates with a downloaded model
(`TACHIAI_TRANSLATOR_MODELS`; ignored by default). On 2026-12-16 it passed
with Firefox's Japanese-to-English 3.1 `base-memory` model on x86-64 Linux
and on an arm64 Mac in CI (the Ruy and NEON path iOS uses), four texts in
about 0.16 s. The iPhone translates provider text with it (`BergamotEngine.swift`):
one model set per pair through English, at most two loaded, its Simulator
tests with a stand-in translator.

The models are Firefox's, from the Remote Settings collection
`translations-models-v2`, downloaded zstd-compressed from its attachment
CDN as Firefox fetches them, and never bundled. The core decides; the host
does the HTTP requests and file effects:

| Area | Exports |
| --- | --- |
| Where models come from, size and time bounds | `translation_model_limits` (also where a host keeps the records list as fetched) |
| Language tags | `translation_model_language` (a provider text's language as the models name it: `zh` is `zh-Hans`, `no` is `nb`), `translation_model_target` (the device locale as a target: `zh-Hant` for Traditional Chinese), `translation_model_target_supported` (whether any model translates into it) |
| Which files translate a pair | `translation_model_choice` (the records list as fetched, a pair and whether the host is low-memory: the newest released complete set, Firefox's Android models on phones and TVs, through English when there is no direct model) |
| When a host may fetch | `translation_model_download_due` (only while a translation switch is on, as ML Kit's models, #643; five minutes after a failure), `translation_model_records_due` (a week) |
| Accepting what was fetched | `translation_model_records_accepted` (a records list answered with `200`: at most `records_max_bytes`, UTF-8 and readable, or the list the host had stays), `translation_model_fetch_allowed` (a file only from the attachments server), `translation_model_fetched_accepted` (a fetched file's size known and at most the record's before it is decompressed) |
| Checking a download as it arrives | `translation_model_download_new`, `translation_model_download_push` (compressed bytes in, decompressed bytes out; sizes and both SHA-256 checked at the end), `translation_model_download_progress` |
| Storage | Each file at its `path`, `translation-models/<source>-<target>/<version>-<architecture>/<name>`; `translation_model_installed_text` (the marker written once every file is checked), `translation_model_installed`, `translation_model_stale` (other versions of a pair in use, and stray entries) |
| Loading a set (#950, #991) | `translation_model_engine_files` (which file the translator loads as the model, shortlist and each vocabulary: the first of each type, a shared vocabulary before separate ones) |
| The models' lifecycle on a device (#950, #991) | `translation_model_lifecycle_new`, `translation_model_lifecycle_apply` (the records list is fetched once at a time when `translation_model_records_due` and `translation_model_download_due` allow, from the time the host stored it; each set is downloaded once at a time, waited for, and not while a pair whose download failed (it started the download or waited for it) is within five minutes of it, keyed by the pair as the host asked for it; a preparation refused while the pair is held does not hold it again (#1872); at most two sets stay loaded, the least recently used unloaded first; a set removed as stale is unloaded), `translation_model_lifecycle_loaded`. On the iPhone `BergamotEngine.swift`, which keeps the requests, files, tasks and loaded translators by directory |

The records carry no license field; Mozilla publishes the models under
MPL-2.0 (the archived `mozilla/firefox-translations-models` repository).
Translation quality relies on the glossary (#1752).

Bergamot bundles protobuf-lite inside SentencePiece. ONNX Runtime, which the
shared text recognizer links into the same Apple library, has its own, newer
protobuf: unchanged, the two archives define 230 of the same `google::protobuf`
symbols, so one library would fail to link or bind one copy's calls to the
other's code. `packages/translator` therefore compiles all of Bergamot with
`-Dgoogle=tachiai_bergamot_google`, moving SentencePiece's copy into a
namespace of its own (Bergamot's sources use `google` only as that namespace;
include paths are not macro-expanded). ONNX Runtime's library stays as
published, and `scripts/check-core.sh` links both (`core-ffi` with
`translator,ocr`).

### Shared text recognizer

The iPhone reads text in video (#1607) with PaddleOCR's PP-OCRv5 mobile
models through ONNX Runtime in the core, rather than Apple's Vision, so one
recognizer serves it and later desktop; Android keeps ML Kit (#664). The
adoption waits on the phone speed check and on reading small sumo kana
readings at least as well as ML Kit (user decision,
[2026-12-15](https://github.com/altendky/tachiai/issues/1751)).

`packages/ocr` links ONNX Runtime 1.31 statically from pyke's prebuilt
archives (the ones the `ort` crate's `ort-sys` would download), pinned by
SHA-256 in `onnxruntime-binaries.json` and fetched by
`scripts/fetch-onnxruntime.py` into ignored `build/onnxruntime/` (Linux
x86-64 for tests, iOS device and Simulator). Neither publishes one for tvOS,
so the manual **ONNX Runtime for tvOS** workflow builds tvOS archives from
source with pyke's recipe and publishes them as a release here, whose device
and Simulator archives are pinned beside the others
([#2052](https://github.com/altendky/tachiai/issues/2052);
[ONNX Runtime for Apple TV](on-demand-builds.md#onnx-runtime-for-apple-tv)).
`onnxruntime-notices.json` lists the components the library carries
(protobuf, ONNX, Abseil, RE2, FlatBuffers, Eigen and others, all from ONNX
Runtime's ThirdPartyNotices) and the models' licenses, which the Apple
build's notices retain (`collect-licenses.py --ocr`). ONNX Runtime runs on the
CPU, its logger discards everything and its telemetry is off.

`TextRecognizer` loads the detection and recognition models (the recognition
model carries its character list) with a thread count and an optional mask
to the characters Japanese text uses (cp932). `recognize` takes one frame's
pixels, size and row stride and returns lines in reading order: text,
confidence, the four corners, the bounding box, whether it is vertical, and
the milliseconds spent detecting and recognizing. Detection, cropping and
decoding follow PaddleOCR's defaults (long side at most 960, threshold 0.3,
box score 0.6, unclip 1.5, height-48 recognition, greedy CTC, lines under 0.5
confidence dropped). Frames, crops and text stay in memory and are never
logged. `text_character_accuracy` and `text_lines_accuracy` score recognized
lines against known ones for measurements. `packages/ocr/tests/model.rs`
reads the speed check's synthetic frames with downloaded models
(`TACHIAI_OCR_MODELS`; ignored by default).

The models are RapidOCR's ONNX conversions of PaddleOCR's, fetched from
ModelScope (`RapidAI/RapidOCR` at tag `v3.4.0`), about 21 MB in all, and
never bundled. Both are downloaded, and each is checked against the size and
SHA-256 built into the core, so a new model comes with an app update (user
decision, [2026-12-18](https://github.com/altendky/tachiai/issues/1751#issuecomment-7852852373)).
ModelScope answers each address with one redirect to a signed, time-limited
address on its download CDN (`cdn-lfs-cn-1.modelscope.cn` in December
2026). The core allows that redirect for these files alone; every other
download keeps refusing redirects. As for the translator, the core decides
and the host fetches:

| Area | Exports |
| --- | --- |
| Where models come from, size and time bounds | `frame_text_model_limits` |
| Which files | `frame_text_model_set` (each file's address, size and SHA-256) |
| Which redirect to follow | `frame_text_model_redirect_allowed` (only from one of the set's addresses, so once, to a strict `https` address on a `cdn-<name>.modelscope.cn` host; never logged, as it carries a key) |
| When a host may fetch | `frame_text_model_download_due` (only while Translate text in video is on; five minutes after a failure) |
| Which files a host may fetch | `frame_text_model_fetch_allowed` (only from the models' address, within `file_max_bytes`) |
| Checking a download as it arrives | `frame_text_model_download_new`, `frame_text_model_download_push` (size and SHA-256 checked at the end), `frame_text_model_download_progress` |
| Storage | Each file at its `path`, `text-recognition-models/<set>/<name>`; `frame_text_model_installed_text`, `frame_text_model_installed`, `frame_text_model_stale` (other sets and stray entries) |
| Loading the set (#950, #991) | `frame_text_model_engine_files` (the detection and recognition models) |
| The models' lifecycle on a device (#950, #991) | `frame_text_model_lifecycle_new`, `frame_text_model_lifecycle_apply` (installed models are ready; otherwise downloaded once at a time, waited for, while `frame_text_model_download_due` allows), `frame_text_model_lifecycle_failed_at`. On the iPhone `FrameTextModels.swift` |

On x86-64 Linux, with one thread, the recognizer read the 108 rendered sumo
captions of the #1751 spike at 960×540 with 0.983 character accuracy (98
exact) and a median of about 300 ms a frame (160 ms with four threads), the
same as the spike's Python pipeline. A Debug iPhone build measures the phone
(`-frame-text-speed-check`, [apps/apple](https://github.com/altendky/tachiai/tree/main/apps/apple#text-recognizer-speed-check)).

## Behavior and platform boundary

The core receives only explicit optional millisecond clocks and capabilities.
Signed window-relative positions can be stale or outside a moving live window.
Unknown values are absent, not Android unset-time constants. Plans are typed
variants: requested, clamped, unchanged, unavailable, unsupported, advertisement
blocked or outside the window. Only target-bearing variants carry a target.

Event-mark offset measurement compares each feed's progress from its own marked
event clock: `(current A - marked A) - (current B - marked B)`. A positive result
means A is ahead. The four clocks must be nonnegative; arithmetic overflow makes
the measurement unavailable. Unrelated feed clock origins are never compared.
Today the host keeps ephemeral marks and checks their source/clock continuity;
pauses and seeks remain part of measured progress. A measurement does not seek
either player or establish acoustic synchronization.

Today a host checks whether it may dispatch, executes the actual operation,
observes completion and applies existing lifetime/ownership checks. In
particular, a live-default plan must use the player's default-position command;
its observed target is not permission to use arbitrary seeking. Nothing in a
plan establishes acoustic synchronization or extends a media budget.

`command_seek_step` decides how a dispatched command seek ends, from what the
host's media element reports (vectors in
`conformance/seek/command-seek-step.json`). A seek completes when it settles
within the host's tolerance and fails elsewhere. If a player's gap jumper
moves it before the player has seen its `seeking` event, the host seeks the
same target again, at most eight times (#1251). A jump after that event is the
player's own. The web's `seekTo` (`player-commands.ts`) reports Shaka's
`gapjumped` events. Android does not call it, because Media3 has no gap
jumper that moves a pending seek.

Android's existing timing snapshot retains buffered ranges, playback state and
other platform observations for its current callers. Its adapter sends only
the portable subset to Rust and translates the returned plan. Media3 state
numbers, `Prototype` identities, routes and provider session data do not enter
the shared API.

The open-source licenses page's rules are the core's too (#879, #1382):
where the source is and Tachiai's own license files (`license_source`), a
numbered build's corresponding source (`corresponding_source_url`: a release
number above zero and a full lowercase commit hash), each shipped notice's
group and label by its path (`license_file`, and `license_label` outside its
group, #1559) and the order of the notices (`license_groups`: groups by name
and files by label, in Unicode code-point order). Each host finds its own notice files: Android's
assets, the web build's index and the desktop package's.

Android's provider browser pane (`platform/web`) keeps the WebView, the
provider adapter's scripts and address parsing native. The core decides the
rest (#1382): the user agent each `BrowserAgentIdentity` presents
(`browser_user_agent`). The pane's sign-in popup, its per-pane command
acknowledgment wait and the core's popup policy and wait went with their last
callers (#1561). Provider
content gets browser permissions by `browser_permission_granted` (#1500):
protected media only, for an origin the provider's adapter allows, and only
when it is the sole resource asked for; the desktop's provider frames use the
same rule. A configured feed's events name it by
`configured_feed_source_name`.

### AVPlayer

The core also reads AVFoundation's values for the iPhone app
([#1606](https://github.com/altendky/tachiai/issues/1606)), so that no Swift
rule is needed. The host passes them as AVFoundation gives them.

**Evidence: Apple's documentation and SDK headers** (`AVError.h`,
`NSURLError.h` and `AVPlayerItem.h`, iOS 18.1), **and AVPlayer in the
Simulators** playing this repository's own clips from a loopback server
(`AVFeedPlayerTests`, [#1604](https://github.com/altendky/tachiai/issues/1604)).
Nothing has been observed on a device or with either provider.

`av_player_failure` takes a failure's `NSError` and its underlying errors, as
domains and codes without text, URL or user info:

- An `AVError` for protected or unauthorized content, an unauthorized app, or
  a content key request that failed or was cancelled is the license failure.
- A live playhead before the oldest seekable point fell behind the live
  window, as the web reads Shaka's seek range. An empty range is no window.
- `NSURLErrorDomain` gives the I/O categories Media3 has: a timeout, a failed
  connection (with the TLS failures, which Media3 also counts there), and any
  other as unspecified. A request App Transport Security refused is no
  category, like Media3's refused cleartext request.
- An HTTP refusal is `NSURLErrorDomain`'s too: 401, 403 and 404 have their own
  codes, and 400, 410, 429, 500 and 503 were all reported as
  `resourceUnavailable`, without a status. These are the rejected media
  request, as on Android.
- `AVError`'s failed media load is unspecified I/O unless a network error is
  underneath. An unknown error and reset media services are unspecified, which
  offers Retry. Every other `AVError` is no category, as Media3's parsing,
  decoding and format codes are none.
- CoreMedia's and the system's own status numbers are undocumented, so they
  name nothing, even where they differ by HTTP status. Apple's numbers
  are not passed on as a player number.

`av_player_sample` makes a `TimingSample` from the item's status, time,
duration, seekable and loaded ranges and date, and the player's control status
and rates:

- An indefinite duration is a live window, which is the span of the seekable
  ranges. A live item's duration stayed indefinite, also once its playlist had
  ended.
- The window's start and the live offset come from the playlist's program
  date-time (`currentDate()`), as Media3's do, and are unknown without one.
  Skips on a live window then stay unavailable, as on Android.
- The live point is the window's end. The seekable range starts at the oldest
  segment and ends `configuredTimeOffsetFromLive` before the newest one's end,
  where an item starts. AVPlayer raises an offset below its recommended one to
  that, and gives no seekable range while the playlist is shorter than the
  offset. The range grows only when the playlist is read again, a segment at a
  time, while the footage goes on with the clock. So the live point moves on
  with the device's clock, as Media3's does
  ([#1731](https://github.com/altendky/tachiai/issues/1731)): the host carries
  `av_player_live_edge`, the least the range's end was ahead of the clock
  (just before a reading of the playlist moved it on), from one reading of an
  item to the next. So the live point never passes the range's end. A feed at
  live then stays at the bar's end, and one behind live stays the same
  distance behind, instead of passing the range's end and falling back when
  the playlist is read again. A playhead past the live point is at live, and
  the window then reaches it
  ([#1623](https://github.com/altendky/tachiai/issues/1623)).
- A paused player's rate is 0, so its speed is the default rate it will play
  at. AVPlayer reports no advertisement stitched into a playlist.

AVPlayer keeps asking for a live playlist that is refused while it plays. It
plays what it has, waits, and reports the failure about 30 seconds after the
first refusal. A live feed played through the app's gateway (#1630) fails at the
refusal instead, as on Android. Still unconfirmed anywhere is what a lost
connection and a refused key report, and a device needs to repeat what the
Simulators showed.

## Compatibility choices

The user requested that migration cost not determine the shared language, and
asked for compatibility-driven choices to be explicit.

| Choice | Reason | What could differ without compatibility concerns |
| --- | --- | --- |
| Keep current Kotlin wrapper entry points | Limit the first integration to replacing the rules behind existing callers | A later Android cleanup can use the generated model directly; the Rust API does not require the wrappers |
| Preserve current seek outcome precedence | Keep user-visible planning/refusal behavior comparable during phone acceptance | A fresh design could report clamping separately from an unchanged action, or choose a different reason when several refusals apply |
| Require a known current position for an absolute seek | Preserve the existing Android rule, including its unchanged-position check | A fresh design could permit a bounded absolute seek with an unknown current position, returning a requested/clamped plan without checking for no change |
| Preserve signed stale-window arithmetic | Existing recovery logic can observe a position outside the new live window; overflow and direction reversal must remain safe | A different host could normalize observations differently, but must not discard moving-window information without reviewing recovery semantics |
| Keep the generated Kotlin API (names, types, nullability) when moving to `#[export]` | Android callers needed no change; plans still arrive as `SeekPlan` sealed classes | Nothing: the generated shape follows from the Rust definition |
| Keep the web interface's internal `bigint` seek deltas and targets | Limit the binding migration to its one caller (`player-commands.ts`), which converts at the boundary | A later web cleanup can use `number` milliseconds throughout. Deltas beyond the safe-integer range are now refused at planning (`invalid`) rather than at dispatch, which already refused them |
| Keep API 26 and ARM64/x86-64 in Android packaging | Match current Android native support and in-place installation | These are Android build choices, not limitations on the Rust domain model |
| Keep current application ID, signer and stored records | Preserve the phone's configured providers, grants and routes | The Rust core neither reads nor defines those records; a different application can use its own storage and identity |

There is no old Rust API, binary consumer or Rust persistence format to emulate.
No obsolete Android naming or wire protocol is introduced solely to preserve
compatibility. Future core extractions should use normalized capabilities rather
than importing platform enums or provider/browser implementation details.

## Build and verification

Use the pinned Rust/tooling configuration through mise.

The binding build verifies the active Rust version against `rust-toolchain.toml`
and requires its pin to agree with `mise.toml`; a toolchain update therefore does
not require a second version literal in the build script. An unpinned or
mismatched compiler still fails before compilation.

Provision the check tools and Wasm target explicitly on a fresh machine: mise
selects the toolchain but does not necessarily install the components requested
by `rust-toolchain.toml`.
From the repository root:

```sh
mise exec -- rustup component add rustfmt clippy
mise exec -- rustup target add wasm32-unknown-unknown
mise run core
cargo run --locked -p tachiai-core --example seek
```

The core check runs formatting, Clippy, the Rust tests and conformance vectors
(with the binding features and as a plain library), native binding generation,
Wasm compilation for the browser and Node, the export checks and the JavaScript
binding tests (`node --test packages/core-web/tests/*.test.mjs`). Generated
outputs are under ignored `build/core/`: native host/Android libraries,
Kotlin/Swift sources, the browser (`web/`) and Node (`node/`) modules and
`exports.json`. The compiler and generators are pinned; Cargo.lock is committed.

The Node modules are CommonJS and load their wasm from a plain path beside
them, so they also work inside Electron's app archive. `apps/desktop` packages
them there
(`electron-builder.yml`) and `apps/desktop/tests/core.test.mjs` calls them from
main-process code, including the model from inside an `app.asar` laid out the
same way; run `bash scripts/build-web-core.sh` before building the
desktop app. CI builds them once in the web job and hands them to the desktop
jobs.

### Size

The model and the core's exported types are most of the shipped code, so the
release build keeps them small without changing behavior or losing names:

- `tachiai-model` and `tachiai-core` are built with `opt-level = "z"` in one
  codegen unit (`Cargo.toml`). None of it is hot.
- The model is its own WebAssembly module, so the viewer, which loads only
  `tachiai_core_web`, does not download it.
- The shared translator, which only the Apple library links, adds about
  5.5 MB of code and constants to the iPhone app (arm64 `__TEXT` of the
  unsigned CI build, 2026-12-16) and about 5.6 MB to an x86-64 host library,
  which also has intgemm. Its models are downloaded, never bundled.
- Every build keeps its function names, so stack traces show Rust names: the
  WebAssembly modules keep their name section and the Android libraries their
  symbol tables (user decision, 2026-12-03, that readable traces matter more
  than a few megabytes).

Link-time optimization and `wasm-opt` were measured and left out: LTO saved
nothing over one codegen unit, and `wasm-opt -Oz` made the gzip-compressed
module larger. Panics still unwind on native targets, as UniFFI turns them
into exceptions.

Before building Android, provision its targets in the selected toolchain
(before mounting that toolchain read-only in a build container):

```sh
mise exec -- rustup target add aarch64-linux-android x86_64-linux-android
```

Then, in the documented Android SDK/NDK environment:

```sh
bash scripts/build-android-core.sh
bash scripts/build-android-routebridge.sh
cd apps/android
./gradlew --no-daemon test lint :app:assembleDebug :core:assembleRelease
```

The Android module also prepares its native inputs before compilation. JVM
tests load the host Rust library through the generated production bindings;
they do not substitute a second implementation. `:core:testDebugUnitTest` runs
the export reachability check and the conformance vectors through the Kotlin
binding. Provider-free instrumentation
tests exercise the same Android timing facade with the packaged device library.
Continue the [Android signing and deployment procedure](android-development.md).

`apps/android/core` configures a release Maven publication and source artifact
for other Android applications. Its native binaries and generated bindings must
be consumed together, along with the declared JNA dependency and license assets.
This does not publish an external package or establish an artifact registry.

Swift source/header/module-map generation runs on Linux; Apple target
compilation and packaging need macOS/Xcode. There, `scripts/build-core-apple.sh`
builds iOS and tvOS device and Simulator static libraries into an XCFramework
and packages it with matching bindings as one Swift module, `TachiaiCore`, in
the generated package `build/core/apple/TachiaiCore`. The Apple library also
links the shared translator: the script fetches the pinned Bergamot sources
first, and its Swift bindings join the same module. The `apps/apple` seed calls both the core and model
namespaces; on 2026-12-05 CI checked their results on iPhone 17 and Apple TV 4K
Simulators (Xcode 26.6, iOS/tvOS 26.5) and compiled and linked unsigned device
apps. No physical Apple device has run the library.
Wasm/JavaScript checks do not establish provider playback in a browser. The
library adds no new ABEMA/Twitch account, DRM, origin or route capability.

Required native dependency notices accompany the library; the repository
commit the application's `SOURCES.md` names also holds the Rust workspace and
rebuild inputs.
Rust and JNA native libraries must meet the application's ABI and 16 KiB page
requirements, as well as its existing APK certificate checks.

The user accepted the initial implementation after an in-place Pixel 6 phone
trial. Automated binding checks complement that acceptance; they do not
establish behavior on other platforms.
