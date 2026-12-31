# Core data model

Status: **design proposal** for Phase 2 of
[#991](https://github.com/altendky/tachiai/issues/991). Nothing here is
implemented. The questions this proposal raised (**Q1**–**Q8**) were decided
on 2026-12-03; see [Decisions (2026-12-03)](#decisions-2026-12-03). Rules that
cite them depart from Android, or choose between Android rules that disagree
with each other.

Phase 2 moves Tachiai's persisted setup and account records into one typed
Rust model, with one canonical serialized form and one set of validation
rules. Android is the reference: where the platforms disagree today, the shared
rule is Android's unless a decision below says otherwise. Platforms keep their storage
locations, locks and encryption (Android Keystore envelopes, browser
IndexedDB with an origin key, Electron `safeStorage`). The core parses,
validates and serializes; it never reads files, encrypts, logs or sends.

This page builds on the [shared Rust core](shared-rust-core.md) and the
[setup sync design](setup-sync.md). Phase 1 (binding infrastructure) supplies
the Kotlin and TypeScript bindings and the conformance-vector harness used
here.

Path abbreviations used below:

| Prefix | Path |
| --- | --- |
| `A/` | `apps/android/app/src/main/kotlin/net/fstab/tachiai/` |
| `W/` | `apps/web/src/` |
| `D/` | `apps/desktop/src/` |
| `S/` | `packages/sync/src/` |

Line numbers refer to `main` at 035883f.

## Scope

In scope:

- provider instances, their route pools, names and order;
- configured streams, their resource identity, cached metadata, quality
  preference and order;
- the A/B viewer selection, including a collection's chosen episode;
- per-instance provider-text settings (source language and switches);
- saved route profiles of all five kinds, with import and restore rules;
- pair-offset records and replay positions, including their hashed keys;
- Twitch and ABEMA grant records, and Twitch token-response validation;
- name and count limits, text rules, resource identity and public-link parsing;
- canonical serialization, versioning, forward compatibility and migration
  from every current platform format;
- convergence of `tachiai-sync` onto these types.

Out of scope (Phase 3 or later): decision engines (feed failures, route
ownership and walk, timing, account schedules, catalog paging, picker
transitions), the ABEMA renewal ledger (`abema-renewal-jobs-v1.bin`), Twitch
device-flow arithmetic, and the shared string catalog. Where this page records
drift in those areas it does so only so the later phases inherit the list.

## Decisions at a glance

| # | Topic | Shared rule | Basis |
| --- | --- | --- | --- |
| M1 | Crate | New crate `tachiai-model`; `tachiai-sync` depends on it | Organization (**Q8**) |
| M2 | Text length unit | UTF-16 code units | Android and web; sync changes |
| M3 | Forbidden characters | Cc anywhere; Cf checked per UTF-16 unit, so only BMP format characters are refused | Android (**Q1**) |
| M4 | Enum spellings | Lowercase tokens in canonical JSON; legacy uppercase only inside hash-key inputs | Sync already lowercase |
| M5 | Serialization | One JSON document type per store, each with `format` and `schema {major, minor}` | Sync envelope style |
| M6 | Forward compatibility | Unknown fields and unknown enum values are preserved and written back | Sync requirement |
| M7 | Admit and restore | New input is *admitted* with the full rules; stored data is *restored* with parse rules only | Android `admitImport` |
| M8 | Secrets | `Secret` type: redacted `Debug`, no `Display`, no serde, zeroized, explicit reveal | #991 principle 3 |
| M9 | Migration | Write new, read back and verify, then delete the legacy record | PR #987 pattern |
| M10 | Times | Integer milliseconds, `0..=2^53-1`, so JavaScript can hold them exactly | Web/desktop interop |
| M11 | Capacity | Count limits bind; document byte limits are sized to fit the maximum count | **Q3** |
| M12 | Route references | `{"system": true}` or `{"route": id, "nameSnapshot": name}` | Sync shape plus Android's cached name |
| M13 | Twitch refresh marker | Holds no usable credentials (Android); the old access token waits only for revocation (**Q4**) | Android |
| M14 | Public links | Android's parsers, both trimming Unicode white space and accepting any scheme case | User decision (**Q2**) |
| M15 | Pair-offset playback kind | A BROADCAST feed is REPLAY (Android); web keys are migrated by dual lookup | Android |

## Crate and module layout

`tachiai-model` lives in `packages/model`. It depends on `serde`,
`serde_json`, `zeroize` and `sha2`, pinned to exact versions like
`tachiai-sync` (`packages/sync/Cargo.toml`), and forbids `unsafe`. It has no
logging dependency. It is a separate crate for organization, so that
`tachiai-sync` can depend on the model without the engines (**Q8**). It is not
kept separate to keep `tachiai-core` dependency-free: #991 Phase 1 may add
`serde` to the core for wasm marshalling.

The model depends on `tachiai-core` for the items both need, which Android
and the web already call through the core (#1014): the playback kind, the
pair-offset preference, correspondence, timeline evidence and identity, and
the pair-offset and replay-position key derivations. The model checks
configured feeds and records and uses them (`pair_offset_feeds_identity`,
`replay_position_resource_key`); it defines none of them again. The core does
not depend on the model, so the viewer's module never carries it, and the
model's WebAssembly module is built without the core's exports.

```text
packages/model/src/
  lib.rs
  limits.rs            every numeric limit as a named constant
  text.rs              BoundedText, UTF-16 length, Cc/Cf and trim rules
  id.rs                canonical UUIDs, reserved provider IDs
  secret.rs            Secret, reveal functions
  error.rs             ModelError, FieldPath, Reason
  token.rs             lowercase enum tokens and Unsupported values
  resource.rs          ProviderId, ResourceKind, Identity, Intent, Resource (PlaybackKind is the core's)
  link/{abema,twitch}.rs   public-link parsing
  provider.rs          Service, ProviderInstance, RouteRef, RoutePool, ProviderRegistry
  stream.rs            Availability, ConfiguredStream, StreamList
  quality.rs           QualityPreference, VideoRequest, AudioRequest
  selection.rs         FeedChoice, EpisodeChoice, ViewerSelection
  text_settings.rs     SourceLanguage, ProviderTextSettings
  route/{mod,ip,wireguard,http_connect,socks5,openvpn,openconnect,inventory}.rs
  pair_offset.rs       key derivation, records, PairOffsets
  replay_position.rs   key derivation, ReplayPositions
  provider_data.rs     ProviderDataStore: provider reads with read times, freshness
  grant/{twitch,abema,jwt}.rs
  document.rs          envelope, schema versions, unknown-field preservation
  legacy/{java_data,android,web,desktop}.rs   decoders and migrate_from_* helpers
packages/model/vectors/*.json   conformance vectors
```

The binding facades (`packages/core-ffi`, `packages/core-web`) re-export these
types through the Phase 1 mechanism (UniFFI derives behind a feature, serde
plain objects with generated TypeScript). No type is mirrored by hand.

## Common rules

### Text

One rule set covers every user-visible stored name and title.

| Rule | Definition |
| --- | --- |
| Length | `1..=max` **UTF-16 code units** (`s.encode_utf16().count()`), matching Kotlin `String.length` and JavaScript `length` |
| Trimmed | `s == trim(s)`, where `trim` removes Unicode `White_Space` at both ends; values are trimmed by the UI before validation, never silently by the core |
| No controls | No code point in general category Cc (U+0000–001F, U+007F–009F) |
| No format characters | No **BMP** code point in category Cf. Supplementary-plane Cf code points (for example the tag characters in subdivision flag emoji) are accepted, as Android accepts them today (**Q1**) |

| Text | Max | Android source |
| --- | --- | --- |
| Provider default and custom name | 64 | `A/presentation/SourceSetup.kt:42-43` |
| Route name snapshot in a route reference | 64 | same rule, `A/presentation/SourceSetup.kt:13-16` |
| Stream title, episode title | 160 | `A/provider/catalog/ProviderCatalog.kt:36-37` |
| Route profile name | 48 | `A/platform/network/ConnectionProfile.kt:67-68` |
| Device name (sync) | 64 | `S/schema.rs:192` |

Notes:

- Kotlin `trim()` and Rust `str::trim` agree for every string that passes
  the control rule; they differ only on U+001C–001F and U+0085, which are
  refused anyway.
- The Cf table is generated from a pinned Unicode version and checked into
  the crate. Older Android releases may classify a newer Cf code point (for
  example U+0890) as unassigned; such a value would fail restore. This is
  accepted as negligible.
- Rust strings cannot hold lone surrogates. Kotlin and JavaScript strings can,
  and both binding conversions replace them silently (Kotlin's UTF-8 encoder
  with `?`, wasm-bindgen's with U+FFFD). Each facade must therefore refuse a
  string that is not well formed before converting it (JavaScript
  `String.prototype.isWellFormed`, a Kotlin surrogate scan) and report
  `Reason::Text`. Web config names currently accept lone surrogates
  (`W/app-config.ts:26`); a stored one fails migration (see
  [Migration risks](#risks)).
- Case-insensitive comparison uses Rust `str::to_lowercase` on both sides.
  Android uses `lowercase(Locale.ROOT)` (`A/presentation/ProviderInstance.kt:7-8`)
  and the web uses `toLowerCase()` (`W/app-config.ts:98`); all three apply
  Unicode default lowercasing, differing only by Unicode version.

### Identifiers

- Instance, stream and route IDs are canonical lowercase UUID text
  (`8-4-4-4-12` hex). Any version nibble is accepted: Android's legacy stream
  IDs are name-based v3 UUIDs (`A/presentation/ConfiguredSources.kt:108-111`).
  Android's check is `UUID.fromString(id).toString() == id`
  (`A/presentation/ProviderInstance.kt:16-18`); the web's is a regex without a
  version check (`W/app-config.ts:27`). Both accept the same set.
- Reserved provider IDs: `00000000-0000-0000-0000-000000000001` is ABEMA and
  `…0002` is Twitch. An instance with a reserved ID must have that service
  (`A/presentation/ProviderInstance.kt:11-14, 30`; `W/app-config.ts:30, 82`).
  A grant record for one service must not use the other service's reserved
  ID. The web Twitch store enforces this (`W/twitch-app-account-store.ts:4-5`);
  the desktop ABEMA store did not (`D/abema-account-policy.ts:284-285`) until
  it kept the model's record, which applies the shared rule.
- Stream IDs must be unique across the whole setup, not only within their
  provider. Both platforms already produce globally unique IDs (random UUIDs,
  or name-based UUIDs that include the instance ID), and sync uses the stream
  ID as a global record ID (`S/schema.rs:124`). The web validator checks only
  per-provider uniqueness (`W/app-config.ts:86`). This is a tightening (**Q7**).

### Numbers and times

- Canonical JSON numbers are integers. `1.0`, exponents and fractions are
  refused, as Android's typed readers refuse them.
- Epoch and duration milliseconds are `0..=9_007_199_254_740_991`
  (`Number.MAX_SAFE_INTEGER`), so TypeScript bindings hold them exactly.
- `scheduledStartMs` is at most `99_999_999_999_000`, the bound other Android
  layers already use (`A/presentation/PrototypeFeedFailure.kt:260`). Android's
  stored `CatalogEntry` checks only `>= 0`
  (`A/provider/catalog/ProviderCatalog.kt:38`).
- Listed and replay lengths are `1..=604_800` seconds
  (`MAX_CATALOG_DURATION_SECONDS`, `A/provider/catalog/ProviderCatalog.kt:44`).

### Limits

All limits are constants in `limits.rs` and are exported to every binding.

| Constant | Value | Applies to | Android source |
| --- | --- | --- | --- |
| `MAX_PROVIDER_INSTANCES` | 16 | instances across all services | `A/presentation/ProviderInstance.kt:5` |
| `MAX_PROVIDER_ROUTES` | 8 | routes in one instance's pool | `A/presentation/ProviderSetup.kt:3` |
| `MAX_PREVIOUS_ROUTES` | 32 | one instance's historical routes | `A/presentation/ProviderInstance.kt:31` |
| `MAX_ROUTE_PROFILES` | 8 | saved route profiles | `A/platform/network/ConnectionProfileStore.kt:40, 124` (unnamed literal) |
| `MAX_STREAMS_PER_PROVIDER` | 32 | one instance's configured streams | `A/presentation/ConfiguredSources.kt:8` |
| `MAX_DISCOVERY_RESULTS` | 500 | search and browse results (paging rule is Phase 3) | `A/feature/connections/StreamManagementController.kt:13` |
| `MAX_TEXT_SETTINGS_ENTRIES` | 64 | each set in text settings | `A/feature/connections/ProviderTextTranslationStore.kt:73` |
| `MAX_PAIR_OFFSET_RECORDS` | 64 | pair-offset records | `A/feature/connections/PairOffsetStore.kt:22` |
| `MAX_PAIR_OFFSET_MS` | 86_400_000 | offset and residual magnitude | `A/presentation/PairOffsetPreference.kt` |
| `MAX_REPLAY_POSITIONS` | 200 | replay-position entries | `A/presentation/ReplayPositions.kt:15` |
| `MAX_REPLAY_POSITION_MS` | 604_800_000 | one position | `A/presentation/ReplayPositions.kt:17` |
| `MAX_PROVIDER_DATA_RECORDS` | 5000 | provider-data records | none: new in #1995 |
| `ROUTE_IMPORT_LIMIT` | 8192 bytes | one route import and one stored configuration | `A/platform/network/ConnectionProfile.kt:9` |
| `MAX_LINK_INPUT` | 2048 UTF-16 units | one public-link input | `A/provider/abema/AbemaPublicResourceParser.kt:26` |

The 500-result rule itself (truncated when more than 500, or exactly 500 with a
next cursor) is the Phase 3 catalog-paging engine's (`catalog_page_apply`,
[shared Rust core](shared-rust-core.md#catalog-paging)), which Android and the
web (`W/app-catalog-paging.ts`) use.

Per-document byte limits (`MAX_*_DOCUMENT_BYTES`) are not fixed by hand. A
unit test builds the largest valid document of each type (every count at its
maximum, every string at its longest four-byte-per-unit form) and the limit is
set to the next power of two above it. Platforms must accept that size in
their encrypted containers. Android's global 8192-byte plaintext limit
(`A/platform/storage/PrivateSecretStore.kt:9`) therefore becomes a per-slot
limit for the new slots. Today Android's 8 KiB limit binds before the count
limits for streams and pair offsets; under **Q3** the counts are the real
limits, and each new slot is sized so a store full to its counts fits.

## Records

Field names are canonical JSON names. "Local" means the value never enters a
sync document (sync decision D1).

### Service

`Service` is `abema`, `twitch` or `Unsupported(token)`. A token is
`[a-z][a-z0-9-]{0,31}` (`S/schema.rs:206-211`). An unsupported service keeps
its record, shown as unsupported, never dropped or rewritten. `youtube` is
known to sync (`S/schema.rs:30`) but retired on Android, where registry
entries are parsed and dropped (`A/feature/connections/ProviderInstanceStore.kt:95, 105`);
migration follows Android and drops them. Restoring YouTube
([#813](https://github.com/altendky/tachiai/pull/813)) adds the variant in a
minor version.

### Provider instance

| Field | Type | Rule | Sync |
| --- | --- | --- | --- |
| `id` | UUID | reserved IDs carry their own service | record ID |
| `service` | `Service` | | yes |
| `defaultName` | text ≤ 64 | | yes |
| `customName` | text ≤ 64 or null | null means use `defaultName`; the UI maps an empty entry to null | yes |
| `routes` | `RoutePool` | see below | yes |
| `previousRoutes` | list of `RouteRef`, ≤ 32 | historical, never used for routing; no `inherit` | local |

Display name is `customName ?? defaultName`. Account bindings are not fields:
every grant record is keyed by the instance ID, as Android's per-instance file
names are (`configured-provider-instance-<id>`, `abema-account-<id>`,
`twitch-catalog-instance-<id>-authorization`). Removing an instance is
followed by the platform deleting those records; the core reports which
record keys belong to an instance.

`ProviderRegistry` is the ordered list of instances; list order is the
provider order.

- At most 16 instances, distinct IDs.
- Display names unique within a service, case-insensitively
  (`A/feature/connections/ProviderInstanceStore.kt:117-125`). The same name in
  different services is allowed.
- `ProviderRegistry::next_default_name(service)` returns `"<Title>"`, then
  `"<Title> 2"`, `"<Title> 3"`, skipping collisions
  (`A/feature/connections/ProviderInstanceStore.kt:127-134`; the web matches,
  `W/app-config.ts:144-152`). Titles are `ABEMA` and `Twitch`.
- **Absent registry.** Android shows an uncommitted view of the two default
  instances, named `ABEMA` and `Twitch`, with routes derived from the legacy
  per-stream settings (normally `[system]`), and writes it only on the first
  change (`A/feature/connections/ProviderInstanceStore.kt:79-80`). The web
  instead seeds six legacy streams and a default A/B pair
  (`W/app-config.ts:32-50`). The shared rule is Android's: two default
  instances with `[system]`, no streams, empty selection.

### Route references and pools

```json
{ "system": true }
{ "route": "3f9c…", "nameSnapshot": "Tokyo" }
```

- `nameSnapshot` is optional, text ≤ 64. Android stores a copy of the profile
  name in each reference (`A/presentation/SourceSetup.kt:8-18`) and shows it as
  the route title. Sync ignores it (setup-sync "Identity") and the sync
  projection omits it. The web stores no copy (`W/app-config.ts:6`).
- Android's third mode, `SOURCE_DEFAULT`, exists only in the legacy per-stream
  store and is never valid in a pool (`A/presentation/ProviderSetup.kt:16`).
  It is not part of the model; the legacy decoder resolves it.
- `RoutePool`: ordered, at most 8, distinct by `(system | route id)`. The first
  entry is the primary route and the rest are fallbacks
  (`A/feature/connections/ProviderInstanceStore.kt:106`). An empty pool is
  valid and means "route choice required"; it never falls back to the system
  network.
- Routing granularity (per instance on Android, per service on desktop,
  UX-014) is a Phase 3 capability flag, not a data rule.

### Resource identity

```json
{ "kind": "slot", "identity": "abema-sumo/abc123", "intent": "broadcast" }
```

| Part | Rule | Source |
| --- | --- | --- |
| provider | `ProviderId`, `[a-z][a-z0-9_-]{0,31}`, equal to the service token; implied by the owning instance and not stored in stream records | `A/provider/catalog/ProviderCatalog.kt:20` |
| `kind` | `[a-z][a-z0-9_-]{0,31}` | `:21` |
| `identity` | `[A-Za-z0-9][A-Za-z0-9._/-]{0,255}` | `:22` |
| `intent` | `channel`, `broadcast`, `video`, `collection`, or unsupported token | `:9` |

Equality is exact and case-sensitive on all three parts. Kinds in use: ABEMA
`channel`, `slot` (identity `<channel>/<slot>`), `episode`, `series`,
`slot_group`, `live_event`; Twitch `broadcaster` (numeric user ID), `video`,
and legacy `channel` (a login, from built-in samples; it cannot refresh and is
not playable on Android, `A/presentation/ConfiguredSources.kt:130-135`).

`playback_kind(resource) -> Option<PlaybackKind>` follows Android
(`A/presentation/ConfiguredPrototypeSelection.kt:79-91`): `channel` intent is
`Live`, `broadcast` and `video` are `Replay`, `collection` is `None`. The web
mapped only `video` to `Replay` (formerly `W/app-playback.ts:168`), so its
pair-offset keys for ABEMA slots differed from Android's (drift 18). It now
takes its keys from `pair_offset_feeds_identity`.

### Configured stream

| Field | Type | Rule | Sync |
| --- | --- | --- | --- |
| `id` | UUID | unique across the setup (**Q7**) | record ID |
| `resource` | resource identity | unique within the stream list | yes |
| `title` | text ≤ 160 | | yes |
| `availability` | `unknown`, `upcoming`, `live`, `offline`, `available`, `expired`, `unavailable` | display cache | local |
| `scheduledStartMs` | ms or absent | see times | local |
| `durationSeconds` | 1..=604800 or absent | listed length, display only | local |
| `replayLengthSeconds` | 1..=604800 or absent | only for `broadcast` intent (`A/presentation/ConfiguredSources.kt:22-23`) | local |
| `quality` | `QualityPreference` | | yes |

`StreamList` belongs to one instance: `{instance, provider, streams}` with at
most 32 streams, distinct IDs and distinct resources
(`A/feature/connections/ConfiguredSourceStore.kt:88-94`). List order is the
stream order. Titles may repeat. The picker shows instances in registry order,
then each instance's streams (`A/feature/presentation/PrototypeActivity.kt:3084-3088`).

### Quality preference

```json
{ "video": { "codec": "hevc", "bitrateBps": null, "width": 1920, "height": 1080 },
  "audio": null }
```

`null` means Auto. Rules from `A/platform/media/NativeQualityPreference.kt:5-21`
and `A/platform/media/NativePlayerQuality.kt:173-175`:

| Track | Codecs | Numbers |
| --- | --- | --- |
| video | `avc`, `hevc`, `av1`, `vp8`, `vp9` | `bitrateBps` 1..=1e9 or null; `width`, `height` 1..=16384, required |
| audio | `aac`, `opus`, `vorbis`, `ac3`, `eac3`, `mp3` | `bitrateBps` as video; `channelCount` 1..=64 and `sampleRateHz` 1..=768000, required |

An unknown well-formed codec token is unsupported and preserved. The web's
`kind: 'video' | 'audio'` field (`W/quality.ts:22-34`) is dropped. Quality
belongs to the stream (Android, sync); the web's separate store keyed
`<instanceId>:<streamId>` (`W/app-quality-store.ts:4-5`) is merged in by
migration.

### Viewer selection

Local. One record holds both slots.

```json
{ "a": { "stream": "…", "instance": "…",
         "episode": { "provider": "abema",
                      "collection": { "kind": "series", "identity": "…", "intent": "collection" },
                      "episode": { "kind": "episode", "identity": "…", "intent": "video" },
                      "title": "Day 12" } },
  "b": null }
```

- A slot is `null` (empty) or a `FeedChoice` (`stream`, `instance`) with an
  optional `EpisodeChoice`. Both slots may name the same stream.
- `EpisodeChoice`: the collection's intent is `collection`; the episode's is
  `video` or `broadcast`; one provider; title ≤ 160 under the common text rule.
  Android's episode title check omits the Cf rule
  (`A/presentation/ConfiguredSources.kt:43`); titles come from catalog entries
  that already passed it, so the full rule loses nothing.
- Transitions (`A/presentation/ConfiguredSources.kt:85-105`): changing a slot's
  stream clears its episode; re-checking the same stream keeps it; unchecking
  empties the slot.
- `ViewerSelection::resolved_in(registry, stream_lists)` empties a slot whose
  stream or instance is gone, and drops an episode whose stream no longer
  holds that collection. Android persists the emptied slot; the web keeps
  stale choices "for visible repair" (`W/app-config.ts:101-102`). The shared
  rule is Android's.

### Provider text settings

Local. Android only today (`A/feature/connections/ProviderTextTranslationStore.kt:18-80`).

```json
{ "languages": { "<instance>": "ja" }, "frameText": ["<instance>"], "providerText": ["<instance>"] }
```

- `languages`: map from instance to `SourceLanguage`, at most 64 entries. A
  missing entry means the service default: ABEMA `ja`, Twitch `auto`
  (`A/presentation/ProviderTextTranslation.kt:40-43`). Choosing the default
  removes the entry.
- `SourceLanguage` is `auto` or one of `ja en ko zh es pt fr de it ru th vi id`
  (`A/presentation/ProviderTextTranslation.kt:20-34`). Another well-formed
  BCP 47 tag is unsupported and preserved.
- `frameText`, `providerText`: sets of instances with that switch on, each at
  most 64. Absent means off.
- Entries for removed instances are pruned by `without_instance`.
- Sync exports `languages` as each provider's `sourceLanguage`, with `null` for
  the default (setup-sync D1). The switches stay local.

### Sign-in settings

Local: each device keeps its own, never synced
([#1936](https://github.com/altendky/tachiai/issues/1936)).

```json
{ "translate": true }
```

- `translate`: the sign-in header's Translate checkbox, as the device last
  left it. Absent, and with no document stored, it is off: the checkbox is
  off the first time (`sign_in_settings_new`).

### Saved route profiles

#### Inventory

`RouteInventory` is at most 8 `RouteProfile`s in saved order:

| Field | Type | Rule |
| --- | --- | --- |
| `id` | UUID | distinct |
| `name` | text ≤ 48 | not unique on any platform today; the model keeps that |
| `kind` | `wireguard`, `http-connect`, `socks5`, `openvpn`, `openconnect`, or unsupported token | |
| `configuration` | `Secret`, canonical text | ≤ 8192 UTF-8 bytes; must *restore* as `kind` |

Profiles are added and removed, never edited or renamed, on every platform.
Android has no inventory-level byte limit other than its 8 KiB record
envelope, which the JSON form would exceed sooner. The new inventory slot is
sized for 8 profiles of 8 KiB each (**Q3**).

The route shell that sync carries (`name`, `protocol`, `lead`) is a projection
of a profile; the configuration never syncs.

#### Import and restore

```rust
pub fn admit_route_import(bytes: &[u8], offered: &RouteKindSet) -> Result<ParsedRoute, RouteImportError>;
pub fn restore_route(kind: &RouteKind, configuration: &Secret) -> Result<ParsedRoute, RouteImportError>;
```

Import follows Android (`A/platform/network/ConnectionProfile.kt:54-63`,
`A/platform/network/RouteProtocol.kt:38-70`):

1. More than 8192 bytes: `Size`.
2. Strict UTF-8 decode, else `Text`. Remove one leading BOM, then trim
   (Kotlin `trim`, Unicode white space).
3. Any Cc character other than CR, LF and tab: `Text`.
4. Exactly one kind's recognizer must match; none or several is `Format`.
5. Parse with that kind's rules (below).
6. *Admit* (new imports only): the kind's extra rules, today WireGuard's.
7. If `offered` does not contain the kind: `Kind`. This is the capability flag
   behind desktop's UX-016; Android offers all five.

*Restore* (stored records) runs steps 3 to 5 against the stored kind, with no
admit step and no byte-equality requirement, so a profile saved before a rule
tightened stays usable (`A/platform/network/RouteProtocol.kt:38-40, 65-70`).
The web and desktop require the stored text to equal the parser's canonical
output (`W/app-route-store.ts:35-36`, `D/route-store.ts:37-38`); the shared
rule is Android's.

`ParsedRoute` holds the public summary (`kind`, display `endpoint`, WireGuard
`publicKey`), the canonical configuration as a `Secret`, a configuration key
`sha256(kind + ":" + configurationIdentity)` and, for WireGuard, a conflict key
over the private and peer public keys
(`A/platform/network/RouteProtocol.kt:82-104`). Keys are never persisted.

The stored text stays as the user gave it; it is parsed when the route is used
(user decision, 2026-12-10, #1499). `reveal_route_transport(route)` gives the
native transport (the Go route bridge on Android and in the desktop sidecar) the
route's canonical values as one JSON object of its kind's fields, every field
present, `null` when absent: WireGuard's hex keys, canonical addresses and DNS,
masked `AllowedIPs`, MTU (1280 when absent), keepalive (`off` is 0) and the
endpoint host and port; a proxy's host, port and credentials (HTTP CONNECT's as
its `Proxy-Authorization` value); OpenConnect's server, bootstrap and PEM
blocks; OpenVPN's canonical profile. The transports keep no route grammar. It
refuses a stored route where a transport refused one at start: WireGuard's admit
rules, an unspecified or single-label WireGuard endpoint, HTTP credentials that
cannot form a header (a colon in the decoded user, CR, LF or NUL) and text over
8192 bytes. Spellings only the model reads, such as a prefix written `/+24` or
`/024`, run with their canonical value.

`RouteImportError` has a category (`Size`, `Text`, `Format`, `Option`, `Peers`,
`Value`, `Kind`) and a fixed detail enum, for example `WireGuardOnePeer` or
`WireGuardDnsNotRouted`. It never contains imported text
(`A/platform/network/ConnectionProfile.kt:24-38`). Android's `SOURCE` category
(content-URI read failures) stays native.

Shared validators (`A/platform/network/ConnectionValidation.kt:7-18`):

- `literal_ip`: IPv4 is four parts `0|[1-9][0-9]{0,2}`, each ≤ 255. IPv6 is at
  most 45 characters of `[0-9A-Fa-f:.]` (so no zone), parsed with
  `std::net::Ipv6Addr`, refusing IPv4-mapped addresses. Android uses
  `InetAddress`, which returns an `Inet4Address` for mapped forms; the web
  uses a hand-written parser (`W/app-route-profile.ts:81-105`). Equivalence on
  unusual spellings is settled by differential vectors (below), not assumed.
- `endpoint_host`: a literal IP, or a hostname of 1..=253 characters, not all
  digits and dots, labels `[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?`.

#### WireGuard (`wireguard`)

Source: `A/platform/network/WireGuardRouteProtocol.kt`.

- Recognized when any line, with `#` comments removed and trimmed, is
  `[Interface]`. Lines split on CRLF, LF or CR (Kotlin `lineSequence`); the web
  splits on LF only (`W/app-route-profile.ts:144, 255, 259`), so CR-only files
  fail there.
- A configuration whose line breaks were lost (Apple TV's keyboard has no
  Return) is also read when its lines can be rebuilt and then parse (user
  decision, 2026-12-30, #2054). It applies only to text with no line break and
  both `[Interface]` and `[Peer]`. A line starts at each section header and at
  each key name above followed by `=` (white space allowed before it), so the
  breaks may have become spaces or nothing; values keep their spaces and
  commas. A `#` starts a comment that runs to the next line start, as Proton's
  exports need (`# Key for …`, `# Bouncing = 12`, `# NL#123`); no accepted key,
  address or endpoint can hold a `#`. A key entry whose value would be blank or
  only a comment stays in the previous value: that is a base64 key whose
  padding follows letters such as `MTU` or `Address`. Text that is not rebuilt
  or still does not parse is refused with the error it had before (usually
  `Format`). The rebuilt lines exist only during the parse; the route's
  canonical text is the same as for the file with its lines.
  Accepted risk: on one line, a commented-out known setting (`# DNS = 1.1.1.1`)
  ends the comment and is read as written. A copy of an active setting is
  refused as a duplicate and the admit rules still apply; the import is
  previewed before it is saved, though the preview shows the endpoint and
  public key, not every setting. Files with their line breaks are unaffected.
- `[Interface]` first and once; exactly one `[Peer]` (a second is `Peers`,
  "supports exactly one WireGuard peer"); other sections `Option`.
- Interface keys `PrivateKey`, `Address`, `DNS`, `MTU`; peer keys `PublicKey`,
  `PresharedKey`, `AllowedIPs`, `Endpoint`, `PersistentKeepalive`. Any other
  key is `Option` (so `PostUp`, `Table`, `ListenPort` and the like are refused).
  Empty or duplicate values are `Value`.
- Required: `PrivateKey`, `Address`, `PublicKey`, `AllowedIPs`, `Endpoint`.
- Keys: strict base64 of exactly 32 bytes, not all zero, re-encoding
  identically.
- `Address`, `AllowedIPs`, `DNS`: 1..=16 comma-separated items. Address and
  AllowedIPs are CIDRs (literal IP plus prefix 0..=32 or 0..=128; a leading `+`
  in the prefix is accepted, as Kotlin `toIntOrNull` accepts it); DNS items are
  literal IPs.
- `MTU` 576..=9000; `PersistentKeepalive` `off` or 0..=65535.
- `Endpoint` `host:port` or `[v6]:port`, port 1..=65535, equal to its
  canonical respelling (no leading zeros, IPv6 bracketed).
- Canonical text: `[Interface]` lines, a blank line, `[Peer]` lines, original
  key order, comments removed, values trimmed. Display endpoint is `Endpoint`
  as written.
- **Admit** (`:71-87`), every failure `Value` with detail
  `WireGuardDnsNotRouted`: at least one DNS server; no DNS server or interface
  address unspecified (`0.0.0.0`, `::`); every DNS server inside some
  `AllowedIPs` prefix of its family; every DNS server's family present among
  the interface addresses; if any interface address is IPv6, MTU (default
  1280) at least 1280. Web and desktop lack this today; desktop saves the
  profile and fails at sidecar start (`apps/android/routebridge/wireguard.go:174-190`).
- Secrets: `PrivateKey`, `PresharedKey`; the whole configuration is stored as
  a `Secret`.

#### HTTP CONNECT (`http-connect`)

Source: `A/platform/network/HttpProxyRouteProtocol.kt`.

- Recognized when the text starts with `http://`.
- URI with scheme `http`, a host, an explicit port 1..=65535, no query or
  fragment, path empty or `/`. Host passes `endpoint_host` (IPv6 bracketed).
- Optional userinfo is non-empty, contains `:` and has a non-empty user; the
  password may be empty and may contain `:`.
- Canonical text is the input with non-ASCII percent-encoded (Java
  `toASCIIString`); host case is kept. Display endpoint `host:port`.
- Secrets: user and password.

#### SOCKS5 (`socks5`)

Source: `A/platform/network/Socks5RouteProtocol.kt`.

- Recognized when the text starts with `socks5://` (`socks5h://` is not).
- Scheme `socks5`, host lowercased and passing `endpoint_host`, port of 1–5
  digits in 1..=65535, no query or fragment, path empty or `/`.
- Optional userinfo has exactly one `:`; each part is unreserved characters or
  `%HH`, decoding to 1..=255 bytes of UTF-8 with no Cc or Cf code points.
- Canonical text re-encodes credentials with uppercase `%HH` for every
  non-unreserved byte and normalizes the port.
- Secrets: user and password.

#### OpenVPN (`openvpn`)

Source: `A/platform/network/OpenVpnRouteProtocol.kt`.

- Recognized when a LF-split line, trimmed of space, tab and CR, is `client`.
- Lines split on LF and trimmed of space, tab and CR; lines starting with `#`
  or `;` are comments.
- Inline blocks `<ca>`, `<cert>`, `<key>`, each exactly once; their lines may
  not contain `<` or `ENCRYPTED`. PEM structure is not checked.
- Options, each at most once: `client`, `nobind` (optional), `dev tun`,
  `proto udp|tcp-client`, `remote <numeric IP> <port>`,
  `remote-cert-tls server`, `verify-x509-name <[A-Za-z0-9._:-]{1,253}> name`,
  `tls-version-min 1.2|1.3`. Anything else is `Option`; a repeat is `Value`.
- Remote: IPv4 not `0.x`, not 224–239, not broadcast; IPv6 not unspecified,
  multicast, link-local or IPv4-mapped, re-emitted compressed lowercase.
  Hostnames are refused.
- Canonical text: the seven required options in fixed order, `nobind` if
  present, then the three blocks; at most 8192 bytes.
- Secrets: the `<key>` block.

#### OpenConnect (`openconnect`)

Source: `A/platform/network/OpenConnectRouteProtocol.kt`.

- Recognized when a line (CR/LF/CRLF split) trimmed of space, tab and CR is
  `[OpenConnect]`; parsing splits on LF. A CR-only file is therefore recognized
  and then refused with `Value` on Android, and refused with `Format` on the
  web. The shared rule keeps Android's behaviour.
- `[OpenConnect]` first and once; fields `Server` and `Bootstrap`, each exactly
  once, split at the first `=`; blocks `<ca>`, `<cert>`, `<key>` once each.
- `Server`: 10..=512 printable ASCII starting `https://`; host IPv4 or DNS
  labels (no IPv6); optional port 1..=65535, default 443; path
  `/[A-Za-z0-9/_.-]*` without `..`. Canonical `https://<lowercase host>:<port><path>`.
- `Bootstrap`: strict IPv4, not `0.x`, not 224–239, not broadcast.
- `<ca>` and `<cert>` are one or more `CERTIFICATE` PEM blocks; `<key>` is
  exactly one `PRIVATE KEY`, `RSA PRIVATE KEY`, `EC PRIVATE KEY` or
  `DSA PRIVATE KEY` block; body lines `[A-Za-z0-9+/]+={0,2}`; no headers, so
  encrypted keys are refused.
- Secrets: the `<key>` block.

### Pair offsets

Local. Record shape follows Android (`A/feature/connections/PairOffsetStore.kt`,
`A/presentation/PairOffsetPreference.kt:10-26`) and the web
(`W/pair-offset-record.ts:21-98`), which already agree:

```json
{ "records": [ { "key": "<64 hex>", "offsetMs": -1200, "enabled": true,
  "correspondence": { "aMs": 0, "bMs": 0, "aLive": false, "bLive": true,
    "aTimeline": { "kind": "replay", "durationMs": 3600000 },
    "bTimeline": null, "residualMs": 3 } } ] }
```

- At most 64 records, distinct keys, sorted by key.
- `offsetMs` and `residualMs` within ±86 400 000; `aMs`, `bMs` ≥ 0.
- Timelines: `dash {availabilityStartTimeMs, periodStartMs}`; `hls {samples}`
  with 1..=8 samples `{sequence, startTimeMs, durationMs > 0, discontinuity}`,
  sequences strictly increasing; `replay {durationMs > 0}`.

Key derivation stays byte-exact so existing records remain reachable
(`A/presentation/PairOffsetPreference.kt:49-75`, `W/pair-offset.ts:23-53`):

1. For each feed, concatenate `[u32 BE length][UTF-8 bytes]` for: instance ID,
   provider ID, resource kind, identity, the intent's **uppercase legacy
   name** (`CHANNEL`, `BROADCAST`, `VIDEO`, `COLLECTION`) and the playback
   kind's uppercase name (`LIVE`, `REPLAY`).
2. Order the two blobs by unsigned byte comparison; `reversed` is true when B
   sorts first. Equal blobs keep A/B orientation.
3. Key = lowercase hex of SHA-256 over the same length-prefixed fields:
   `tachiai:pair-offset:v1`, first blob, second blob.
4. When reversed, offsets and residuals are negated and A/B correspondence
   fields swapped on read and write.

The key includes the instance ID but not the stream ID or title.

### Replay positions

Local. Android only (`A/feature/connections/ReplayPositionStore.kt`,
`A/presentation/ReplayPositions.kt`).

```json
{ "entries": [ { "key": "<64 hex>", "positionMs": 8045000 } ] }
```

- At most 200 entries, most recently saved first, distinct keys; recording
  moves an entry to the front and drops the least recent beyond 200.
- `positionMs` 0..=604 800 000.
- Key = SHA-256 over `[u32 BE length][UTF-8]` fields
  `tachiai:replay-position:v1`, provider ID, kind, identity, uppercase legacy
  intent name. No instance ID, so accounts share a position.
- An unreadable document reads as empty and the next save replaces it, as on
  Android (`A/feature/connections/ReplayPositionStore.kt:29-31`). Only this
  record and [provider data](#provider-data) have that rule.

### Provider data

Local, a cache of what Tachiai last read from providers
([#1995](https://github.com/altendky/tachiai/issues/1995), step 2 of
[#1988](https://github.com/altendky/tachiai/issues/1988)). The model has the
record, the merge, freshness, the bounds and the document. Android keeps it in
its `model-provider-data` slot, desktop under `provider-data` in its setup's
IndexedDB store (`tachiai-app-public` / `setup`), and the iPhone and iPad app
in its `model-provider-data` record; all three send every provider read
through the merge.

```json
{ "records": [ { "instance": "<UUID>", "resource": { "kind": "slot", "identity": "…", "intent": "broadcast" },
  "title": { "readAtMs": 1800000000000, "value": "…" }, "availability": { "readAtMs": 1800000000000, "value": "available" },
  "scheduledStartMs": { "readAtMs": 1800000000000, "value": null }, "durationSeconds": null, "replayLengthSeconds": null } ] }
```

- One record per provider instance and resource. Each of its five fields
  (title, availability, scheduled start, listed duration, real replay length)
  is never read (`null`), read as none (`value` `null`) or read with a value,
  with the time it was read. Values have the configured stream's bounds; only
  a `broadcast` has a replay length. Titles are the provider's own text, and
  times and lengths numbers: no rendered text is kept.
- **The merge** (`provider_data_merge`) is `merge_read`'s rule with read
  times. A read names the fields it did not read. Each field it read takes
  its value, including none, and its read time, unless the record holds a
  later read of that field; every other field keeps both. A read that read
  no field changes nothing.
- **Bounds:** at most 5,000 records, the most recently read first. Each read
  moves its record to the front and the least recently read are dropped
  beyond 5,000; a merge, and `provider_data_prune`, drop any record whose
  latest read is 30 days or more old.
- **Freshness** (`provider_data_stale`) is one function, with its windows
  kept together in `provider_data.rs`. A field never read, or read after
  now, is stale. Live status is a live resource's (`channel` intent's)
  availability: 1 minute. A schedule slot's start and length (a `broadcast`'s
  or a live resource's): 1 hour. Other availability: 6 hours. Titles and
  other starts and lengths, such as an episode's: 1 day. A real replay length
  read with a value never goes stale; one read as none waits on the broadcast
  ending, so it ages like availability, 6 hours.
- **Saved streams** keep their own copy, which shows offline and before the
  store has anything. `stream_merge_provider_data` and
  `stream_list_merge_provider_data` merge the record of the stream's
  resource into it by `merge_read`: a field the record never read keeps the
  saved value, and every other field is the record's, as every read reaches
  the store before a saved stream. Two fields follow `merge_read`'s own
  rules: a title read as none keeps the saved title, as a saved stream always
  has one, and a saved replay length is kept unless the record has one.
- **Reads** are built by the model too, so every platform reads the same
  fields. `provider_data_listed`: a listing or lookup reads the title (as none
  when it is Tachiai's own, `catalog_title_is_tachiai`), and availability
  unless `unknown`, the start and the listed length only when it states them,
  as listings differ in what they read. A listed broadcast's start from its
  broadcast times (`broadcastTimes`, which ABEMA's schedule states in place
  of a start) is its start when it states none of its own, as Add saves it
  (`catalog_scheduled_start`,
  [#2028](https://github.com/altendky/tachiai/issues/2028)).
  `provider_data_refreshed`: a refresh reads every field but those it names
  unread (#1990), `unknown` availability as none.
  `provider_data_replay_lengths` reads only replay lengths and
  `provider_data_live_status` only a channel's availability, `live` or
  `offline`. None reads a replay length but the replay-length reads.
- The store crosses the bindings as an opaque handle (`ProviderDataStore`);
  a merge or prune returns a new one. As with replay positions, an absent or
  unreadable document, a newer major included, loads as empty
  (`provider_data_load`) and the next save replaces it.

### Twitch grant

One record per instance. The record shape follows Android
(`A/provider/twitch/catalog/TwitchCatalogGrantStore.kt:39-50, 173-239`), with
the web's extra fields reconciled.

| Field | Type | Rule |
| --- | --- | --- |
| `instance` | UUID | equals the store key; not the ABEMA reserved ID |
| `clientId` | text | `[A-Za-z0-9]{10,64}`; any value other than the Smart TV client `ue6666qo983tsx6so1t0vnawi233wa` decodes as `ClientMismatch`, without reading credentials |
| `scopes` | list | exactly `["user:read:follows"]` |
| `generation` | UUID | changes when the credential pair changes: connect, refresh, reconnect marker, forget |
| `state` | `ready`, `refreshing`, `reconnect`, `cleared` | |
| `ready` | object, present only in `ready` | below |
| `retiringAccessToken` | `Secret` or absent | an old access token kept only until its revoke attempt, then cleared whether or not Twitch confirmed it; never used for requests (**Q4**) |

`ready` fields:

| Field | Type | Rule |
| --- | --- | --- |
| `userId` | text | `[A-Za-z0-9_-]{1,128}` |
| `login` | text or absent | `[a-z0-9_]{1,64}`; display cache only (web stores it, Android does not) |
| `savedAtMs` | ms | wall time when the pair was accepted (Android, `A/provider/twitch/catalog/TwitchCatalogSession.kt:223, 852`); the web recorded the request start before it kept this record (`W/twitch-app-account.ts:371, 445, 466` at d4bfc7c) |
| `providerExpiresAtMs` | ms or absent | absent when Twitch stated no lifetime; otherwise greater than `savedAtMs`, and `providerExpiresAtMs - savedAtMs` at most `2^31-1` seconds |
| `accessToken` | `Secret` | `[A-Za-z0-9._~+/=-]{1,2048}` |
| `refreshToken` | `Secret` | printable ASCII 0x21–0x7E, 1..=2048 |

Rules:

- **Refresh marker** (`refreshing`) holds no usable credentials: it is written
  before the single-use refresh request so the old pair is durably gone
  (`A/provider/twitch/catalog/TwitchCatalogGrantStore.kt:415`). The web's
  marker keeps the old pair with `refreshing: true` (`W/twitch-app-account.ts:356`);
  the shared rule is Android's, and migration drops the old refresh token. The
  web and desktop now write the model's marker. The
  old access token stays only as `retiringAccessToken`, for revocation (**Q4**).
- **Forget** writes `cleared` with a new generation; the record is never
  deleted, so a stale writer's compare-and-set fails.
- **Compare-and-set** is on `(generation, state)`, as on Android. Each
  platform's store adds its own write token outside the canonical record
  (Android's process revision and envelope digest, the web's IndexedDB
  `revision`).
- The legacy local deadline (Android v2 `hasLegacyLocalDeadline`, web
  `retentionUntilMs`) is read and ignored by migration and never written
  (twitch-catalog-authorization "Provider-limited lifetime").
- Not persisted: `validatedAtMs` (the web's; Android's validation lease is in
  memory, at most one hour) and the device-flow state.

Token-response validation moves into the core with the record, following
Android (`A/provider/twitch/catalog/TwitchCatalogAuthorization.kt:64-115`):

- Token response: HTTP 200; `error` and `message` absent or null;
  `token_type` equals `bearer` ignoring ASCII case; `scope` a list equal to the
  required set (non-string items `Invalid`, otherwise `ScopeMismatch`);
  `access_token` and `refresh_token` valid; `expires_in` optional, an integer:
  0 means none, otherwise 1..=2^31-1; null, negative, fractional (including
  `3600.0`, which the web accepts, `W/twitch-app-account.ts:32`) is refused.
- Validate response: `client_id` equal (`ClientMismatch`); `user_id` valid and
  equal to the expected user (`UserMismatch`); `scopes` exactly the required
  set; `login` optional, validated when non-null, JSON `null` accepted (the web
  refuses `null`, `W/twitch-app-account.ts:283`); `expires_in` required,
  0 means none.
- A provider expiry only tightens: `tighten(existing, started_at + ttl)` keeps
  the earlier bound and never changes the generation.
- Android classifies its responses through the core's metadata-only check and
  keeps the response text native, so it hands the accepted pair to
  `twitch_token_grant`, which applies the same token and lifetime rules, before
  completing a connection or refresh.

The device-flow challenge rules and polling arithmetic are Phase 3; their
drift is listed in the register (items 36–37).

### ABEMA grant

One record per instance. Android: `A/provider/abema/account/AbemaAccountGrantStore.kt:66-92, 229-239`;
desktop, which keeps this record since #991: `D/abema-account-store.ts`.

```json
{ "instance": "…", "account": null }
```

| `account` field | Type | Rule |
| --- | --- | --- |
| `userId` | `Secret` | `[A-Za-z0-9_-]{1,256}`; kept out of UI and diagnostics as on Android (`A/provider/abema/account/AbemaAccountAuthorization.kt:19-20`) |
| `bearer` | `Secret` | printable ASCII 0x21–0x7E, 1..=6144 |
| `expiresAtMs` | ms | from the bearer's `exp` claim, see below |
| `acceptedAtMs` | ms | ≥ 0 (Android); desktop requires > 0 |
| `generation` | integer ≥ 1 | previous + 1 on every replacement |
| `deviceSession` | object, optional (1.1) | a TV's QR sign-in (#1989): `deviceId` and `cookie`, below |

| `deviceSession` field | Type | Rule |
| --- | --- | --- |
| `deviceId` | `Secret` | printable ASCII 0x21–0x7E without `"` or `\`, 1..=256; the bearer's `dev` claim |
| `cookie` | `Secret` | exactly `user_session=<value>`, the value 1..=2048 RFC 6265 cookie-octets (printable ASCII without `"`, `,`, `;`, `\` or space) |

- `account: null` is a forgotten or never-connected record. Android writes it
  with a pending-forget marker; desktop deletes the file, which reads as the
  same record. The shared rule is Android's.
- `AbemaGrantRecord::replace(new, now, previous)` requires `new.expiresAtMs > now`,
  `now >= previous.acceptedAtMs` (clock rollback guard) and generation
  `previous + 1` (`A/provider/abema/account/AbemaAccountGrantStore.kt:93-129`).
  Desktop's former store had no rollback guard; it now replaces through the
  model and refuses as Android does.
- A successor (renewal) must have the same user, a later expiry and
  generation `+1` (`:133-142`).
- **Device session** (schema 1.1, #1989): a TV's QR sign-in keeps the bearer's
  device ID and ABEMA's `user_session` cookie with the account, in protected
  storage on that TV, to renew the bearer without a browser (the user's
  2026-12-26 decision). The cookie is sent only on the renewal and never
  logged, shown or exported. `abema_grant_replace_device` applies the
  replacement rules above and requires the bearer's `dev` claim to be the
  device ID (`DeviceMismatch` otherwise; a device ID or cookie outside the
  rules is `Malformed`). `abema_grant_replace` (the email sign-in and the
  browser's renewal) leaves the account without one. `AbemaGrantInfo` shows
  only whether there is one (`deviceSession`). A 1.0 reader keeps the object
  as an unknown account field, and drops it with the account when it
  replaces the bearer; the 16 KiB limit holds the largest record with one.
- **Bearer decoding** (`A/provider/abema/account/AbemaAccountAuthorization.kt:106-116`,
  `D/abema-account-policy.ts:120-149`): three dot-separated base64url parts
  without padding; a part whose length is `1 mod 4` is refused; the payload is
  strict UTF-8 JSON (at most 8192 bytes, depth 16, 4096 nodes, no duplicate
  keys); `sub` equals `userId`; `exp` an integer with
  `0 < exp <= floor((2^53-1)/1000)`; `expiresAtMs = exp * 1000`, which must be
  after `now`. The signature is not verified; acceptance relies on TLS issuance
  and profile agreement. Android's upper bound is `Long.MAX_VALUE / 1000`; the
  JavaScript-safe bound only refuses expiries after the year 287 000.
- Not persisted on any platform, and not part of the model: the registered
  email (checked during sign-in only), profile IDs (must equal `userId` at
  acceptance), device and guest tokens, the device-flow refresh token (Android
  type-checks and discards it), the `dev` claim (derived at use; a device
  session keeps it as its `deviceId`).
- The renewal plan (Android `abema-renewal-jobs-v1.bin`; in memory on desktop)
  is Phase 3.

## Secrets

`Secret` wraps `zeroize::Zeroizing<Box<str>>`.

- `Debug` prints the constant `Secret(<redacted>)`, so records can derive
  `Debug` safely; there is no `Display` (**Q6**).
- No `Serialize` or `Deserialize`. Secret-bearing documents (`RouteInventory`,
  `TwitchGrantRecord`, `AbemaGrantRecord`) implement neither; they serialize
  only through `to_storage_bytes(&self) -> Zeroizing<Vec<u8>>` and parse only
  through `from_storage_bytes(&[u8])`. Sync exports take public document types
  only, so a secret cannot reach a sync document by construction.
- `PartialEq` compares in constant time over the byte length. `Clone` is
  allowed; every copy zeroizes on drop.
- Reading the value requires a named function: `Secret::reveal(&self) -> &str`
  inside Rust, and `reveal_*` functions in the bindings for the few native
  effects that need it (the HTTP `Authorization` header, sidecar configuration).
  A test lists every `reveal` call site and fails on a new one without review.
- Errors never hold values. `ModelError` carries a static field path, indices
  and a `Reason`; vector harnesses check that no error or `Debug` output
  contains the vectors' canary secrets.
- The core never logs (no logging dependency), persists or sends anything.
- Bindings hand storage plaintext to native code as bytes (Kotlin `ByteArray`,
  JavaScript `Uint8Array`); native code encrypts and then fills them with
  zeros. Kotlin and JavaScript strings cannot be erased, and `serde_json` may
  keep transient copies while unescaping, so there is no complete
  memory-erasure claim, matching the existing
  [security record](security-and-privacy.md#explicit-saved-own-client-authorization).

## Public links

`parse_abema_link(input) -> Result<LinkEntry, LinkError>` and
`parse_twitch_input(input) -> Result<TwitchInput, LinkError>` follow Android.
`LinkError` is value-free (`InvalidInput`).

### ABEMA

Source: `A/provider/abema/AbemaPublicResourceParser.kt:25-54`.

1. Raw input 1..=2048 UTF-16 units.
2. Trim Unicode white space at both ends, including tab, carriage return and
   line feed, then refuse any remaining Cc or Cf (BMP rule) (**Q2**). Android's
   ABEMA parser checks Cc and Cf before trimming and trims only ASCII spaces
   (`trim(' ')`); the web uses JavaScript `trim()`
   (`W/app-public-links.ts:7`).
3. Scheme `https`, ignoring case. Host `abema.tv`, ignoring case; `www.`,
   `m.`, a trailing dot and other hosts are refused.
4. Port absent or 443 (`:443`, `:0443` and a bare `:` are accepted, as Java's
   URI parser accepts them).
5. Refuse any userinfo, including an empty one (`https://@abema.tv/…`, which
   the web accepts, `W/app-public-links.ts:12`), any query or fragment
   (including a bare `?` or `#`), and `%` in the path.
6. Split the raw path on `/`; it must start with an empty segment. A trailing
   slash adds a segment and is refused. Segment IDs match
   `[A-Za-z0-9][A-Za-z0-9_-]*`.
7. Forms:

| Path | Max ID length | Resource | Title |
| --- | --- | --- | --- |
| `/channels/<c>` | 64 | `channel`, `<c>`, `channel` | `ABEMA channel · <c>` |
| `/channels/<c>/slots/<s>` | 64 each | `slot`, `<c>/<s>`, `broadcast` | `ABEMA broadcast · <c>/<s>` |
| `/video/episode/<id>` | 128 | `episode`, `<id>`, `video` | `ABEMA episode · <id>` |
| `/video/title/<id>` | 128 | `series`, `<id>`, `collection` | `ABEMA series · <id>` |

Availability is `unknown`. Path words are case-sensitive; IDs keep their case.
A bare channel ID is a metadata lookup, not a link
(`A/provider/abema/AbemaChannelCatalog.kt:243-248`); Android's share-intent
envelope checks (`A/provider/abema/AndroidAbemaShareInput.kt:9-29`) stay
native.

### Twitch

Source: `A/provider/twitch/catalog/TwitchCatalogPublicInput.kt:32-50`.

1. Raw input 1..=2048; trim Unicode white space at both ends, including tab,
   carriage return and line feed, then refuse any remaining Cc or Cf (**Q2**).
   Android checks Cc and Cf before its Kotlin `trim()` today, so it refuses a
   trailing tab or line feed.
2. `[1-9][0-9]{0,31}` is `BroadcasterId`. Any other all-digit input is invalid.
3. Lowercased (`Locale.ROOT`), `[a-z0-9_]{1,64}` is `Login`. Reserved route
   names are not checked for bare input.
4. Otherwise a URI: scheme `https`, ignoring case, as the ABEMA parser does
   (**Q2**; Android's Twitch parser and the web's connected parser are
   case-sensitive today, the web's local import is not,
   `W/app-public-links.ts:9`);
   host `twitch.tv` or `www.twitch.tv` ignoring case; port absent or 443; no
   userinfo (empty included), query or fragment; raw path equal to the decoded
   path (no percent-encoding).
5. `/videos/<[1-9][0-9]{0,31}>` with optional trailing slash is `VideoId`.
6. `/<[A-Za-z0-9_]{1,64}>` with optional trailing slash, lowercased, is `Login`,
   unless it is a reserved route: `directory videos settings downloads login
   signup subscriptions inventory wallet search p jobs turbo prime friends
   messages moderator broadcast creatorcamp`.

Results are aliases: a login or broadcaster ID becomes the resource
`broadcaster`/`<numeric user ID>`/`channel` only after a Helix lookup; a video
ID becomes `video`/`<id>`/`video`. Without an account, only `VideoId` is
accepted, titled `twitchUncheckedVideoTitle(id)`
(`A/provider/twitch/catalog/TwitchLocalVideoImportCatalog.kt:76-82`). The web's
connected parser throws an uncaught `TypeError` on an unparsable URL
(`W/twitch-app-catalog.ts:36`); the shared parser returns `InvalidInput`.

## Canonical serialization

Every document is UTF-8 JSON without a byte-order mark:

```json
{ "format": "tachiai-stream-list", "schema": { "major": 1, "minor": 0 }, "instance": "…", "provider": "abema", "streams": [ … ] }
```

| Document | `format` | Contents | Secret |
| --- | --- | --- | --- |
| `ProviderRegistry` | `tachiai-provider-registry` | ordered instances | no |
| `StreamList` | `tachiai-stream-list` | one instance's streams | no |
| `ViewerSelection` | `tachiai-viewer-selection` | A/B slots | no |
| `ProviderTextSettings` | `tachiai-text-settings` | languages and switches | no |
| `SignInSettings` | `tachiai-sign-in-settings` | the sign-in header's Translate checkbox | no |
| `SetupBundle` | `tachiai-setup-bundle` | the four above in one document, for platforms that store setup as one record (the web) | no |
| `RouteInventory` | `tachiai-route-inventory` | profiles | yes |
| `PairOffsets` | `tachiai-pair-offsets` | records | no |
| `ReplayPositions` | `tachiai-replay-positions` | entries | no |
| `ProviderDataStore` | `tachiai-provider-data` | provider reads with read times | no |
| `TwitchGrantRecord` | `tachiai-twitch-grant` | one instance | yes |
| `AbemaGrantRecord` | `tachiai-abema-grant` | one instance | yes |

Rules:

- Field names are camelCase. Enum values are lowercase tokens (M4); Android's
  uppercase names (`ABEMA`, `CHANNEL`, `AVC`, `READY`) and the web's uppercase
  intents and codecs are converted by migration. Uppercase survives only inside
  the pair-offset and replay-position hash inputs, which are byte strings, not
  serialized enums.
- The serializer writes compact JSON, known fields in declaration order, then
  preserved unknown fields sorted by name. Vectors compare these bytes.
- The parser refuses duplicate keys, non-integer numbers, numbers outside each
  field's range and documents above the type's byte limit.
- **Unknown fields** are preserved per object in an `extra` map (at most 16
  per object, each value at most 16 KiB encoded, the sync limits of
  `S/document.rs:18-26` scaled down) and written back unchanged.
- **Unknown enum values** that are well-formed tokens are kept as
  `Unsupported(token)`; the object is marked unsupported, shown as such, and
  preserved. Malformed values are errors.
- **Versions**: a `minor` change is additive (new optional fields, new enum
  values, new documents). A reader accepts its own `major` and the previous one
  (converted on read, as sync decision D2); a newer `major` is
  `UnsupportedVersion` and the platform must leave the stored bytes untouched.
  A writer keeps the larger of the stored and its own `minor`, so a round trip
  through an older app loses nothing.

### Convergence of `tachiai-sync`

`tachiai-sync` keeps its envelope, merge engine and record types; it delegates
field validation to `tachiai-model`:

| Sync today | Change |
| --- | --- |
| `text` counts `chars()` and refuses only Cc (`S/schema.rs:214-218`) | `model::text`: UTF-16 units, Cc and BMP Cf |
| No count limits | New `Violation::TooManyProviders` (more than 16 present) and `Violation::TooManyStreams` (more than 32 for one provider); like uniqueness, two valid devices can break them together, so they are review items, not schema errors |
| `language` accepts any BCP 47-like tag (`S/schema.rs:233-244`) | `SourceLanguage`: known set valid, other well-formed tags unsupported and preserved |
| `quality_track` allows any token codec and optional numbers up to `u32::MAX` (`S/schema.rs:321-344`) | `QualityPreference`: closed codec set (unknown token unsupported), required dimensions, Android bounds |
| `routes`, `resource`, `order` validators | call the model's `RoutePool` and `Resource` rules; the wire shapes are already the canonical ones |
| Intents and services are lowercase | unchanged |

The sync wire format is not a storage format and has no users or bindings yet
(#991), so these tightenings land in schema 1.0 without a version bump.
Adapters build sync records from the canonical documents: `provider` from
`ProviderRegistry` plus `ProviderTextSettings.languages`, `stream` from
`StreamList` minus local fields, orders from list order, `route` shells from
`RouteInventory` summaries.

## Migration

Each platform keeps its storage location, locking and encryption. The core
provides decoders for every structured legacy format and `migrate_from_*`
helpers that return canonical documents. Platforms run them inside their own
locks.

### Procedure

For each legacy record L and its canonical replacement N (a new slot, file or
key next to L):

| State found | Action |
| --- | --- |
| N absent, L absent | Use the document's empty or default value |
| N absent, L present | Decode L to C; write N(C); read N back, decrypt and parse to C'; require C' = C; delete L. Any failure before the delete removes N and keeps L |
| N present, L present | Parse N. If valid, delete L (an interrupted migration). If the model refuses it, delete N and migrate from L again. A failure to read or decrypt N is reported and changes nothing |
| N present, L absent | Normal operation |

- A write that supersedes every earlier record without reading first (Forget,
  removing a provider instance) also deletes L, since no later read may come
  to finish the migration.
- An undecodable L is reported with the store's existing failure category and
  left untouched; nothing is reset. The single exception is replay positions,
  which read as empty today and continue to.
- Migration runs under the existing lock of L and the new lock of N, in every
  process that opens the store (Android's playback and approval processes
  included), so it is idempotent and race-free.
- A new Android slot never creates its Keystore key on a write path unless a
  read under the same lock found the slot absent. This avoids the existing
  hazard where `write()` creates a key over an unreadable record
  (`A/platform/storage/AndroidPrivateSecretStore.kt:54, 111`).
- After migration, L is gone. Installing an older version afterwards starts
  without that data, and data changed under the older version is discarded
  when N is found again (**Q5**).
- The web performs the final write of N and deletion of L in one IndexedDB
  transaction, with its revision check; encryption runs before the
  transaction because WebCrypto is asynchronous.

### Android

The core receives decrypted plaintext bytes and decodes Java `DataOutputStream`
data: big-endian integers, one-byte booleans (0 or 1 only) and `writeUTF`
strings (16-bit length, then *modified* UTF-8: `C0 80` for U+0000 and
supplementary characters as two three-byte surrogates). A lone surrogate fails
decoding. Every decoder requires end of input.

| Legacy binding | Versions | Helper | Notes |
| --- | --- | --- | --- |
| `provider-instances` | 1–3 | `migrate_from_android_provider_instances` | Layout `A/feature/connections/ProviderInstanceStore.kt:82-115, 159-179`. v1 has one optional route, v2+ a pool. v1/v2 require both default instances. Route modes `SYSTEM`/`SAVED_CONNECTION` (with ID and name snapshot); `YOUTUBE` entries dropped |
| *(absent registry)* `provider-setup`, `source-setup` | 1 | `migrate_from_android_legacy_setups` | Builds the default registry from the legacy per-service and per-stream routes, resolving `SOURCE_DEFAULT` (`A/presentation/ProviderSetup.kt:22-31`). A four-entry `source-setup` is the obsolete set Android refuses (`ObsoleteLegacy`), as today |
| `source-setup` | 1 | `decode_android_source_setup` | Not a migration: Android's `SourceSetupStore` reads the record through it (each former built-in source's name and routes, a `None` feed for `SOURCE_DEFAULT`) for the sample catalog. Same rules and `ObsoleteLegacy` refusal as above |
| `configured-provider-instance-<id>` | 1–2 | `migrate_from_android_stream_list` | Layout `A/feature/connections/ConfiguredSourceStore.kt:51-85, 153-179`. Drops legacy built-in Twitch live entries, as Android's read does (`:83-84`). Quality bitrate `-1` means null |
| `viewer-selection` | 1–2 | `migrate_from_android_viewer_selection` | Magic `TVSL`, fixed 36-byte ASCII IDs, v2 episode strings `e1\|…`/`e2\|…` (`A/feature/connections/ViewerSelectionStore.kt:47-92`, `A/presentation/ConfiguredSources.kt:39-73`). An undecodable episode is dropped, its slot kept (**Q9**) |
| `provider-text-translation` | 1–3 | `migrate_from_android_text_settings` | v1/v2's global switch is discarded, as Android discards it (`A/feature/connections/ProviderTextTranslationStore.kt:48`) |
| `connection-profiles` | 1–2 | `migrate_from_android_route_inventory` | Layout `A/platform/network/ConnectionProfileStore.kt:33-70`. v1 has no kind; it is inferred by recognition. Every profile must *restore* |
| `pair-offsets` | 1–2 | `migrate_from_android_pair_offsets` | Layout `A/feature/connections/PairOffsetStore.kt:50-129`; keys unchanged |
| `replay-positions` | 1 | `migrate_from_android_replay_positions` | 32-byte raw keys become hex (`A/feature/connections/ReplayPositionStore.kt:39-58`) |
| `twitch-catalog-instance-<id>-authorization` | 1–2 | `migrate_from_android_twitch_grant` | Layout `A/provider/twitch/catalog/TwitchCatalogGrantStore.kt:173-239`. Generation kept exactly; legacy deadline ignored; `ClientMismatch` is migrated as its own outcome, not an error |
| `abema-account-<id>` | 1 | `migrate_from_android_abema_grant` | Layout `A/provider/abema/account/AbemaAccountGrantStore.kt:66-92`. Generation kept exactly (the renewal ledger refers to it) |

Not migrated:

- `stream-quality` is no longer read or written: its store was removed
  (#1303). Leftover data is left in place, not deleted.
- The historical Twitch token slots (`twitch-provider-*-authorization`)
  belonged to diagnostics removed in #1372. Nothing reads them now; leftover
  data is left in place.
- `abema-renewal-jobs-v1.bin` is Phase 3.
- Transient state stays native: Activity saved state (`v2|item|instance` and
  episode strings) and the plaintext recovery checkpoint
  (`A/feature/presentation/ConfiguredRecoveryCheckpoint.kt`). The core exports
  the episode-string decoder because `viewer-selection` v2 embeds it.

### Web

The page decrypts where needed and passes plaintext JSON or structured-clone
objects to the helpers.

| Legacy store | Schema | Helper | Notes |
| --- | --- | --- | --- |
| `tachiai-app-public` / `setup` / `config` | 1 | `migrate_from_web_app_config(config, quality)` → `SetupBundle` | Implemented: the bundle's canonical JSON text is stored under `bundle` in the same store. Formerly `W/app-config.ts:17-187` (5d32f8d). Merges `tachiai-app-quality` / `defaults` / `record` (formerly `W/app-quality-store.ts:41-48`) into streams; a preference for a stream no longer in the setup is dropped. Intents, availability and codecs lowercased; a stream's scheduled start and length kept (#970). Built-in Twitch live entries dropped and stale A/B choices emptied (Android rules, as the web's former read did since #1045). Routes `'system'`/UUID become route references without a name snapshot. No text settings exist yet. The bundle is written and `config` deleted in one transaction; the quality record, in its own database, is deleted after that commits |
| `tachiai-route-profiles` / `profiles` / `inventory` | 1 | `migrate_from_web_route_inventory` | Implemented: decrypted with the origin key (AAD `tachiai-route-profiles-v1:<origin>:<revision>`, formerly `W/app-route-store.ts:17`, 5d32f8d); the document's storage bytes are re-encrypted under the same key as `model-inventory` (AAD `tachiai-route-inventory-v1:<origin>:<revision>`), written in the transaction that deletes `inventory` |
| `tachiai-pair-offsets` / `records` / `pairs` | 1 | `migrate_from_web_pair_offsets` | Implemented: the document is encrypted under the same key as `model-pairs` (AAD `tachiai-pair-offsets-model-v1:<origin>:<revision>`), written in the transaction that deletes `pairs`. Same shape as canonical (formerly `W/pair-offset-record.ts:81-98`, 5d32f8d). Keys for ABEMA slot feeds were derived with `LIVE` (drift 18). The web now derives the Android key (`pair_offset_feeds_identity`) and, where it differs, the legacy web key (`pair_offset_legacy_web_identity`); the store reads under the Android key and, when absent, moves a record found under the legacy key to it (`pair_offsets_adopt_legacy_key`) and writes the document. The fallback is removed after one release |
| `tachiai-replay-positions` / `records` / `positions` | 1 | `migrate_from_web_replay_positions` | Implemented: `item` becomes `key`, most recently saved first; the document is encrypted under the same key as `model-positions` (AAD `tachiai-replay-positions-model-v1:<origin>:<revision>`), written in the transaction that deletes `positions`. One the model refuses reads as empty, as before, and the next save replaces it |
| `tachiai-twitch-accounts` / `accounts` / `<instance>` | 1 | `migrate_from_web_twitch_grant` | Implemented: the record's canonical JSON text is stored with the store's write revision under `model-<instance>` in the same store, read back in the same transaction, and the former record deleted. Formerly `W/twitch-app-account-store.ts:19-66` (d4bfc7c). `grant: null` becomes `cleared` (new generation); `refreshing: true` becomes `refreshing`, keeping only the old access token as `retiringAccessToken`; `validatedAtMs` and `retentionUntilMs` dropped; the web `revision` becomes the generation. A former record the model refuses is kept (**Q9**); the desktop app deletes one instead (#1858, see [Desktop](#desktop)). A former record found beside the model's was written by a tab still running the former code: its Forget (`grant: null`) clears the model's record, and anything else it wrote is deleted |

Not migrated: `tachiai-fixture-quality`, `tachiai-provider-diagnostic-quality`
(developer fixtures) and `sessionStorage` history (`W/viewer-history.ts:24`).

### Desktop

The desktop page runs the web helpers against its `persist:tachiai` partition
for the setup bundle; its former IndexedDB Twitch grants move to the main
process, which migrates them with `migrate_from_web_twitch_grant`. A former
IndexedDB record the model refuses is deleted rather than kept, and the
account reads as not connected (desktop exception to **Q9**, #1858). The main
process runs its own:

| Legacy file | Schema | Helper | Notes |
| --- | --- | --- | --- |
| `userData/route-profiles.bin` | 1 | `migrate_from_web_route_inventory` | Implemented: same plaintext as the web (formerly `D/route-store.ts:25-43`, 5d32f8d); the document goes to `userData/route-inventory.bin`, which is read back before the former file is deleted |
| `userData/pair-offsets.bin` | 1 | `migrate_from_web_pair_offsets` | Implemented: the document goes to `userData/model-pair-offsets.bin`, which is read back before the former file is deleted. Same plaintext and key fallback as the web |
| `userData/replay-positions.bin` | 1 | `migrate_from_web_replay_positions` | Implemented: the document goes to `userData/model-replay-positions.bin`, read back before the former file is deleted. Same plaintext as the web; one the model refuses reads as empty and the next save replaces it |
| `userData/abema-accounts/<id>.bin` | 1 | `migrate_from_desktop_abema_grant` | Implemented: formerly `D/abema-account-store.ts:13-22` (0d74367); `acceptedAtMs` and the generation keep their values. The record goes to `userData/model-abema-grants/<id>.bin`, read back before the former file is deleted; a former file the model refuses stays untouched and the account reports a storage failure. Forget deletes the former file, then the record |
| `userData/twitch-accounts/<id>.bin` | 1 | `migrate_from_web_twitch_grant` | Implemented: same record as the web store. The canonical JSON text, with the store's write revision, is written to `userData/model-twitch-grants/<id>.bin`, read back, and the former file deleted; a former file the model refuses is deleted and the account reads as not connected (desktop exception to **Q9**, #1858). One that cannot be read or decrypted is kept |

Desktop writes stay temp-file-then-rename with mode 0600 and refuse to write
without OS encryption, as now (`D/route-store.ts:85-92`, `D/policy.ts:394-408`).
The migrating stores flush the temporary file before the rename, and the
directory before a former file is deleted (`D/durable-file.ts`), so a power
cut cannot leave an empty document after the former file is gone.

## Rust API sketch

```rust
// text.rs
pub struct BoundedText<const MAX: usize>(Box<str>);
impl<const MAX: usize> BoundedText<MAX> {
    pub fn new(value: &str) -> Result<Self, Reason>;
    pub fn as_str(&self) -> &str;
}
pub type ProviderName = BoundedText<64>;
pub type StreamTitle = BoundedText<160>;
pub type RouteName = BoundedText<48>;
pub fn utf16_len(value: &str) -> usize;

// resource.rs
pub enum Intent { Channel, Broadcast, Video, Collection, Unsupported(Token) }
pub struct Resource { pub kind: ResourceKind, pub identity: Identity, pub intent: Intent }
pub use tachiai_core::PlaybackKind; // { Live, Replay }
pub fn playback_kind(resource: &Resource) -> Option<PlaybackKind>;

// provider.rs
pub enum Service { Abema, Twitch, Unsupported(Token) }
pub enum RouteRef { System, Saved { route: Uuid, name_snapshot: Option<ProviderName> } }
pub struct RoutePool(Vec<RouteRef>);
pub struct ProviderInstance {
    pub id: Uuid, pub service: Service, pub default_name: ProviderName,
    pub custom_name: Option<ProviderName>, pub routes: RoutePool,
    pub previous_routes: Vec<RouteRef>, extra: Extra,
}
pub struct ProviderRegistry { /* private: Vec<ProviderInstance> */ }
impl ProviderRegistry {
    pub fn new(instances: Vec<ProviderInstance>) -> Result<Self, ModelError>;
    pub fn uncommitted_default() -> Self;
    pub fn next_default_name(&self, service: &Service) -> ProviderName;
    pub fn add(&self, instance: ProviderInstance) -> Result<Self, ModelError>;
    pub fn rename(&self, id: &Uuid, custom: Option<ProviderName>) -> Result<Self, ModelError>;
    pub fn remove(&self, id: &Uuid) -> Result<(Self, Vec<RecordRef>), ModelError>; // records to delete
    pub fn reorder(&self, order: &[Uuid]) -> Result<Self, ModelError>;
}

// stream.rs, quality.rs, selection.rs, text_settings.rs: same pattern
pub struct StreamList { /* instance, provider, streams */ }
impl StreamList {
    pub fn add(&self, stream: ConfiguredStream) -> Result<Self, ModelError>;
    pub fn remove(&self, id: &Uuid) -> Result<Self, ModelError>;
    pub fn reorder(&self, order: &[Uuid]) -> Result<Self, ModelError>;
    pub fn move_by(&self, id: &Uuid, delta: i8) -> Result<Self, ModelError>;
}
impl ViewerSelection {
    pub fn assign(&self, slot: Slot, choice: FeedChoice, checked: bool) -> Self;
    pub fn assign_episode(&self, slot: Slot, choice: FeedChoice, episode: EpisodeChoice, checked: bool) -> Self;
    pub fn resolved_in(&self, registry: &ProviderRegistry, lists: &[StreamList]) -> Self;
}

// route
pub fn admit_route_import(bytes: &[u8], offered: &RouteKindSet) -> Result<ParsedRoute, RouteImportError>;
pub fn restore_route(kind: &RouteKind, configuration: &Secret) -> Result<ParsedRoute, RouteImportError>;
impl RouteInventory {
    pub fn add(&self, id: Uuid, name: RouteName, parsed: ParsedRoute) -> Result<Self, ModelError>;
    pub fn remove(&self, id: &Uuid) -> Result<Self, ModelError>;
    pub fn summaries(&self) -> Vec<RouteSummary>; // no secrets
}

// keys and local records
// Checked configured feeds, keyed by the core's pair_offset_identity and
// replay_position_key; PairOffsetIdentity (digest + reversed) is the core's.
pub fn pair_offset_feeds_identity(a: PairOffsetFeed, b: PairOffsetFeed) -> Result<PairOffsetIdentity, RecordError>;
pub fn replay_position_resource_key(provider: String, resource: Resource) -> Result<String, RecordError>;
impl PairOffsets { pub fn put(&self, key: PairOffsetKey, record: PairOffsetRecord) -> Result<Self, ModelError>; }
impl ReplayPositions { pub fn record(&self, key: ReplayKey, position_ms: u64) -> Self; pub fn forget(&self, key: &ReplayKey) -> Self; }

// grants
pub fn parse_twitch_token_response(status: u16, body: &[u8]) -> Result<TwitchTokenGrant, TwitchResponseError>;
pub fn parse_twitch_validate_response(status: u16, body: &[u8], expected_user: Option<&str>) -> Result<TwitchValidation, TwitchResponseError>;
// A pair from a token response the platform checked itself (Android keeps the response text native).
pub fn twitch_token_grant(access_token: String, refresh_token: String, expires_in_ms: Option<i64>) -> Result<TwitchTokenGrant, TwitchResponseError>;
pub fn decode_abema_bearer(bearer: &Secret, user: &Secret, now_ms: u64) -> Result<u64 /* expiresAtMs */, AbemaBearerError>;

// documents (public types)
pub trait Document: Sized {
    const FORMAT: &'static str;
    fn to_json(&self) -> Vec<u8>;
    fn from_json(bytes: &[u8]) -> Result<Self, DocumentError>;
}
// secret-bearing types instead offer
//   fn to_storage_bytes(&self) -> Zeroizing<Vec<u8>>;
//   fn from_storage_bytes(bytes: &[u8]) -> Result<Self, DocumentError>;

// legacy
pub fn migrate_from_android_provider_instances(plain: &[u8]) -> Result<ProviderRegistry, MigrationError>;
// … one function per row of the migration tables above
```

Mutating methods return new values; the platform writes the result. Bindings
expose the same functions; Kotlin and TypeScript wrappers keep their current
entry points during the switch (as the timing core did).

## Errors

```rust
pub struct ModelError { pub path: FieldPath, pub reason: Reason }
pub enum PathSegment { Field(&'static str), Index(u16) }
pub enum Reason {
    Missing, WrongType, Empty, TooLong { max: u32 }, NotTrimmed, Control, Format,
    Pattern, OutOfRange, NotInteger, Duplicate, TooMany { max: u32 },
    ReservedId, ServiceMismatch, Unsupported, Text,
}
pub enum DocumentError { TooLarge, Malformed, WrongFormat, UnsupportedVersion { major: u32 }, Invalid(ModelError) }
pub enum MigrationError { Truncated, TrailingBytes, UnknownVersion { version: i32 }, Encoding, ObsoleteLegacy, Invalid(ModelError) }
pub struct RouteImportError { pub category: RouteImportCategory, pub detail: RouteImportDetail }
pub enum TwitchResponseError { Http, Invalid, ScopeMismatch, ClientMismatch, UserMismatch, Expiry }
pub enum AbemaBearerError { Malformed, SubjectMismatch, Expired }
```

None holds a value from the input. `Display` text is fixed English for
diagnostics only; user-visible text comes from Phase 4's catalog, keyed by the
category and detail. Until then each platform maps them to its existing
strings, except a refused route import: its message, with Android's wording,
is the model's `route_import_failure_text(category, detail, offered)`
(`packages/model/src/route/messages.rs`), which both platforms render
(drift 28). The same module words the route kinds' titles, the import field's
label and the Routes help.

Platform store failures keep their categories: Android's `STORAGE`,
`INVALID_RECORD`, `CAPACITY` and `CLIENT_MISMATCH`, the web's `STORAGE`,
`CONFLICT` and `LIMIT`. A `DocumentError` or `MigrationError` maps to
`INVALID_RECORD`, `TooMany` to `CAPACITY`.

## Conformance vectors

Vectors live in `packages/model/vectors/`, one file per suite:

```json
{ "suite": "links-abema", "version": 1,
  "cases": [ { "name": "trailing slash", "input": "https://abema.tv/channels/news/", "expect": { "error": "InvalidInput" } } ] }
```

| Suite | Covers |
| --- | --- |
| `text` | each limit at max and max+1 in UTF-16 units, surrogate pairs at the boundary, Cc, BMP Cf, supplementary Cf, trim, NBSP |
| `ids` | canonical UUIDs, uppercase, v3/v4, reserved IDs |
| `resource` | kind, identity and intent rules, `playback_kind` |
| `links-abema`, `links-twitch` | every rule and drift case above, including empty userinfo, `:0443`, NBSP, a trailing tab or line feed, `HTTPS://`, reserved routes, bare IDs and logins |
| `provider-registry` | limits, case-insensitive uniqueness, reserved IDs, default naming, absent registry |
| `stream-list`, `quality` | limits, duplicates, lengths, codec spellings, bounds |
| `viewer-selection` | assign, episode and resolve transitions |
| `text-settings` | defaults, known and unsupported tags, pruning |
| `route-wireguard`, `route-http-connect`, `route-socks5`, `route-openvpn`, `route-openconnect` | parse, canonical text, endpoint, admit, line endings, IPv6 spellings |
| `route-inventory` | limits, restore of older canonical forms |
| `pair-offset-key`, `pair-offsets` | key bytes and orientation, BROADCAST as REPLAY, timelines |
| `replay-position-key`, `replay-positions` | key bytes, MRU order, cap |
| `provider-data` | the merge with read times, freshness windows at their boundaries, 30-day and recency eviction (the 5,000 cap in Rust tests), round trips, the saved-stream merge, the reads built from listings, refreshes, replay lengths and live status |
| `twitch-grant`, `twitch-token-response`, `twitch-validate-response` | states, client mismatch, expiry rules, `3600.0`, `login: null` |
| `abema-grant`, `abema-bearer` | replace and successor rules, JWT decoding |
| `documents` | round trips, unknown fields and values preserved, version handling, size limits, duplicate keys |
| `migrate-android-*` | hex legacy plaintext per version, expected canonical JSON or error |
| `migrate-web-*`, `migrate-desktop-*` | legacy JSON, expected canonical JSON or error |

Secret fields in vectors use canary values (`CANARY-…`). Every harness asserts
that no error text or `Debug` output contains a canary.

**Differential runs.** While the Kotlin and TypeScript implementations still
exist, their test suites run the same vectors against both the legacy code and
the binding. Every disagreement must be either fixed or listed in the register
below before a platform switches. This is how the IPv6 and `java.net.URI`
edge cases are settled.

## Implementation order

| Step | Work | Risk and mitigation |
| --- | --- | --- |
| 2a | Crate skeleton: `limits`, `text`, `id`, `token`, `error`, `secret`, `document`; vector harness wired into the Phase 1 Kotlin and TypeScript test runs | Low. Needs Phase 1's binding derives and harness |
| 2b | Resource identity and public links; switch Android's two parsers, then the web's (`W/app-public-links.ts`, `W/twitch-app-catalog.ts`) | Low: pure functions, no persisted data. Visible on the web only where it now refuses empty userinfo |
| 2c | Route import and restore; switch Android's protocols behind the current Kotlin API; then desktop and web, which gain WireGuard admit | Restore must accept every profile Android has stored: run restore over the v1/v2 vectors and over the canonical output of every legacy-parser vector. Admit applies only to new imports |
| 2d | Public records and documents (registry, stream lists, selection, text settings, pair offsets, replay positions) with legacy decoders | Medium: largest surface. Differential vectors against the Kotlin stores before switching |
| 2e | Grant records, token-response validation, `Secret` through both bindings | High sensitivity. Review every `reveal` call site; canary checks in all three test suites |
| 2f | `tachiai-sync` delegates to the model | Low: no users yet |
| 2g | Migrations, one store family at a time: web, then desktop, then Android. On each platform: public records first, then routes, then grants last | Android carries the user's real phone data. Follow the procedure above; keep legacy until verified; device acceptance on the persistent emulator, then an explicit phone trial before release |

### Risks

- **Android data loss.** Losing route profiles forces reimporting secrets the
  user may not have at hand; losing a grant forces reconnecting. Hence the
  verify-before-delete rule, grants last, and no reset on decode failure.
- **Route owner verdicts.** The #745 store digests compare the
  `provider-instances` and `connection-profiles` envelopes
  (security-and-privacy "Route owner store verdicts"). They must switch to the
  new slots in the same change that migrates them, or every check will take
  the full-read path.
- **Generations.** The ABEMA renewal ledger and the Twitch grant compare-and-set
  depend on stored generations; migration copies them exactly.
- **Capacity.** Canonical JSON is larger than Android's binary. The new slots
  must accept the computed document limits before migration, or a full store
  fails to migrate (**Q3**).
- **Text conversions.** A stored string that is not well-formed UTF-16 (a lone
  surrogate) fails migration and stays in its legacy record with an
  `INVALID_RECORD` report. Android's UI cannot normally produce one; the web
  could from pasted text. Accepted (**Q9**).
- **Web origin keys.** Route and pair-offset ciphertext is bound to the page
  origin and a non-extractable key, so only the page can migrate them; desktop
  main cannot read IndexedDB.
- **Downgrades** after migration lose the migrated data on the older version
  (accepted, **Q5**).
- **Visible effects on web and desktop** from adopting Android's rules: no
  first-run sample streams or default pair, stale A/B choices emptied, empty
  userinfo links refused, WireGuard profiles without routed DNS refused at
  import. These remove existing differences rather than add new ones
  (#991 principle 8), but they should be named in the switch-over PRs.
- **Visible effects on Android** from the decisions: links with surrounding
  Unicode white space (including a trailing tab or newline) or an upper-case
  scheme are accepted by both parsers
  (**Q2**), Reconnect and Forget revoke Twitch tokens (**Q4**), and full
  stores hold their documented counts (**Q3**).

## Platform disagreements

Every place the platforms disagree today on Phase 2 data, and the shared rule.
"A" is Android, "W" web, "D" desktop (desktop uses the web code unless noted).

| # | Topic | Today | Shared rule |
| --- | --- | --- | --- |
| 1 | Text length unit | A and W: UTF-16 units; sync: code points (`S/schema.rs:216`) | UTF-16 units |
| 2 | Format characters | A: Cf per UTF-16 unit (supplementary Cf allowed); W/D: `\p{Cf}` per code point; sync: Cf not checked | A (**Q1**) |
| 3 | Lone surrogates | W config names accept them (`W/app-config.ts:26`); W My List titles and D route text refuse them | Refused at the binding |
| 4 | Count limits in sync | Sync lacks 16 instances and 32 streams | Added as violations |
| 5 | Enum spellings | A uppercase; W lowercase service, uppercase intent and codec; sync lowercase | Lowercase (M4) |
| 6 | Route reference shape | A `{mode, id, name}`; W `'system'` or UUID; sync `{system}` or `{route}` | Sync shape with optional `nameSnapshot` |
| 7 | Stream record fields | W lacks the replay length and quality; it gained availability, start and length in #970 (`W/app-config.ts`) | A's fields |
| 8 | Quality location | W separate store keyed `instance:stream`; A inside the stream | Inside the stream |
| 9 | Stale A/B choices | W keeps; A empties | A |
| 10 | First run | W seeds six streams and an A/B pair; A none | A |
| 11 | Stream ID uniqueness | W per provider; A per list; sync global | Global (**Q7**) |
| 12 | Reserved IDs in grant stores | W Twitch refuses `…0001`; D ABEMA accepted `…0002` until it kept the model's record | Both refuse the other service's ID |
| 13 | Empty registry | A uncommitted defaults; W defaults with seeds | A |
| 14 | Link trimming | A ABEMA ASCII space; A Twitch Unicode; W JavaScript `trim` | Unicode white space, both parsers (**Q2**) |
| 15 | Link scheme case | A ABEMA insensitive; A Twitch sensitive; W local insensitive; W connected sensitive | Any case, both parsers (**Q2**) |
| 16 | Empty userinfo in links | A refuses; W accepts | A |
| 17 | Unparsable Twitch URL | A `INVALID_INPUT`; W uncaught `TypeError` | `InvalidInput` |
| 18 | Pair-offset playback kind of `broadcast` | A `REPLAY`; W `LIVE` (formerly `W/app-playback.ts:168`; the web now uses the model's key) | A, with web key fallback |
| 19 | Pair-offset capacity | A 8192-byte binary (about 13 rich records fit, not 64); W/D 64 KiB JSON | 64 records (**Q3**) |
| 20 | Stream-list capacity | A 8192-byte record can fill before 32 streams | 32 streams (**Q3**) |
| 21 | Route inventory size | A 8 KiB of binary; W/D 8 KiB of JSON | 8 profiles × 8 KiB each (**Q3**) |
| 22 | WireGuard admit rules | A enforces; W/D do not | A |
| 23 | WireGuard line endings | A CR, LF, CRLF; W/D LF only | A |
| 24 | OpenConnect CR-only text | A recognized, then `Value`; W/D `Format` | A |
| 25 | Stored route check | A restore-parse; W/D canonical byte equality | A |
| 26 | IPv6 literal parsing | A `InetAddress`; W/D hand parser | Rust `Ipv6Addr`, settled by differential vectors |
| 27 | Route error taxonomy | A seven import categories; W/D add store categories and `Kind` | Import categories plus `Kind`; store categories native |
| 28 | WireGuard peer message | "This first importer…" vs "This importer…" (formerly `W/app-route-profile.ts`; both now render `route_import_failure_text`) | A's wording (Phase 4 catalog) |
| 29 | Twitch refresh marker | A no credentials; W keeps old pair | A, keeping the old access token only for revocation (**Q4**) |
| 30 | Twitch stored fields | W adds `login`, `validatedAtMs`, `retiringAccessToken`, scope list; A none | `login` optional, `retiringAccessToken` optional, scope list, no `validatedAtMs` |
| 31 | Twitch `savedAtMs` anchor | A acceptance; W request start | A |
| 32 | Twitch validation 400 or mismatch | A persists `reconnect`; W keeps the grant | A (W/D too, with the model's record) |
| 33 | Validate `login: null` | A accepts; W refuses | A |
| 34 | `expires_in: 3600.0` | A refuses; W accepts | A |
| 35 | Twitch revocation | W revokes on reconnect and Forget, keeping an unrevoked token to retry; A never | Revoke on Reconnect and Forget everywhere; the local copy is deleted even if revoke fails (**Q4**) |
| 36 | Twitch device flow | A: `interval` optional, default 5 s, at most 300 s; `user_code` `[A-Za-z0-9-]{4,64}`; host `www.twitch.tv` only; `slow_down` capped at expiry; 16 KiB responses; 10 s connect, 15 s read, 30 s budget. W: `interval` required, at most 60 s; `user_code` `[A-Z0-9]{4,16}`; `twitch.tv` also accepted; cap one hour; 64 KiB; 10 s total | Phase 3, A |
| 37 | Twitch poll `invalid_device_code` | A `INVALID_CODE`; W invalid response | Phase 3, A |
| 38 | ABEMA `acceptedAtMs` | A ≥ 0; D > 0 | A |
| 39 | ABEMA `exp` upper bound | A `Long.MAX/1000` (now the shared bound: both read bearers through the core); D `MAX_SAFE_INTEGER/1000` | JavaScript-safe bound (no realistic effect) |
| 40 | ABEMA forget | A writes an empty record; D deletes the file | A |
| 41 | ABEMA replace guards | A expected revision and clock rollback; D neither in the store | A |
| 42 | ABEMA renewal plan | A binary ledger; D an encrypted JSON ledger since #969. The plan checks, the recovery of an interrupted plan and deferral are the core's (`abema_renewal_plan_valid`, `abema_renewal_recovered`, `abema_renewal_defer`); each host keeps its own encoding | Phase 3 |
| 43 | Scheduled start bound | A stored entry ≥ 0 only; other A layers ≤ 99 999 999 999 000 | The bound |
| 44 | Episode title rule | A episode choice omitted Cf until #1378; catalog titles include it | Full rule |
| 45 | Episode encoding size | A encodes without a size check and refuses more than 1024 on decode | Not applicable to JSON |
| 46 | Retired YouTube | A drops `YOUTUBE` entries; sync knows `youtube` | A for migration; PR #813 adds it back |
| 47 | Case-insensitive names | Kotlin `lowercase(ROOT)`, JavaScript `toLowerCase`, Rust `to_lowercase` | Rust; Unicode-version differences only |
| 48 | 500-result truncation | A `> 500` or `= 500` with a cursor; W `>= 500` | Phase 3, A |
| 49 | Documentation | `connection-import.md:120` says the registry writes version 2; code writes 3 | Corrected separately |

## Decisions (2026-12-03)

Q1, Q3, Q6, Q7 and Q8 are technical decisions; Q2, Q4, Q5 and Q9 are the
user's. Q9 was decided on 2026-12-04.

- **Q1. Supplementary format characters (2a).** Keep Android's rule: Cc is
  refused everywhere, Cf only in the BMP. Android accepts Cf code points
  outside the BMP, such as the tag characters in subdivision flag emoji (for
  example the Scotland flag), because it checks each UTF-16 unit; the web
  refuses them. No stored Android name becomes invalid and flag emoji stay
  usable.
- **Q2. Link trimming and scheme case (2b).** User decision, "Accept both":
  the ABEMA and Twitch link parsers both trim all Unicode white space and
  accept any letter case in the scheme, on every platform. Android's ABEMA
  parser trimmed only ASCII spaces and its Twitch parser refused `HTTPS://`;
  both now accept these. Trimming includes tab, carriage return and line feed
  and runs before the control-character check, so a pasted link with a
  trailing tab or newline is accepted; control or format characters left after
  trimming are still refused (technical interpretation of "trim all white
  space", 2026-12-03).
- **Q3. Capacity (2d, 2g).** The stated counts (64 pair offsets, 32 streams per
  provider, 8 route profiles of at most 8 KiB each) are the real limits, and
  storage is sized so a store full to those counts fits. This fixes Android's
  8 KiB shared record, which overflows first today (about 13 rich pair-offset
  records, or fewer than 32 streams with long Japanese titles). A full Android
  store can therefore hold more than it does now.
- **Q4. Twitch revocation (2e, Phase 3).** User decision, "Revoke everywhere":
  every platform revokes the replaced access token on Reconnect and both tokens
  on Forget. If revocation fails, the local copy is still deleted;
  `retiringAccessToken` is cleared after the attempt. The refresh marker keeps
  the old access token as `retiringAccessToken` (2026-12-05), so Reconnect or
  Forget still revokes it after a lost or rejected refresh; a successful
  refresh drops it without a revocation. Android, the web and desktop do this
  (Phase 3); the web no longer keeps an unrevoked token.
- **Q5. Downgrades (2g).** User decision, "Accept it": after a verified
  migration the legacy record is deleted, so an older build installed in place
  starts without that setup, and its changes are discarded on the next upgrade.
  No second copy is kept in sync.
- **Q6. `Debug` on `Secret` (2a).** `Secret` has a `Debug` that prints only
  `Secret(<redacted>)`, so records can derive `Debug` without hand-written
  implementations that could leak. It has no `Display` and no serde.
- **Q7. Global stream IDs (2d).** Stream IDs must be unique across all
  providers, as sync already assumes. Existing data should satisfy it; a
  collision is treated as corrupt data and fails migration rather than being
  renamed.
- **Q8. Crate placement (2a).** Keep the separate `tachiai-model` crate, with
  `tachiai-sync` depending on it, for organization. The core's dependency-free
  rule is no longer the reason: #991 Phase 1 may add `serde` to `tachiai-core`
  for wasm marshalling.
- **Q9. Malformed legacy records (2g).** User decision, "Accept it": a legacy
  record holding a value the shared rules refuse fails migration. Examples are
  a lone surrogate in a name (drift 3) and a time or scheduled start beyond
  the shared bounds (M10, drift 43). The record stays untouched and its store
  reports it as unreadable, like any other undecodable record. In
  `viewer-selection`, an episode choice that cannot be decoded (for example a
  title with a format character, drift 44) is dropped and its slot kept;
  Android's old reader reported the whole selection as invalid.
  Desktop exception, user decision on 2026-12-19
  ([#1858](https://github.com/altendky/tachiai/issues/1858), “desktop should
  probably delete it”): a former Twitch sign-in record the model refuses, in
  the renderer's IndexedDB `tachiai-twitch-accounts` or main's former
  `twitch-accounts/<instance>.bin`, is deleted instead, and the account reads
  as not connected. Nothing is revoked for it, and a storage or read failure
  deletes nothing. The browser app keeps such a record as above.
