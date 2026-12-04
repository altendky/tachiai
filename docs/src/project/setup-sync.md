# Setup sync design

Status: **design accepted as a starting point** (2026-11-29), tracked by
[#794](https://github.com/altendky/tachiai/issues/794). This page turns the
decisions recorded there into a design. The user accepted the proposals for
D1 to D6 as a starting point; see [Decisions](#decisions). The schema and merge
engine are implemented in `packages/sync`; nothing else is implemented yet.

Sync keeps a user's Tachiai setup in step across their own devices: providers,
saved streams and route shells. It is opt-in, has no Tachiai server, and never
moves provider sign-ins or route secrets between devices. The first transport
is a direct connection between two devices on the same home network, paired
with a QR code. Cloud storage comes later and uses the same format.

## Principles

- **One sync schema, defined once.** The sync format is its own versioned
  schema, owned by the shared Rust core. It is not any platform's storage
  format (see [Relation to local storage](#relation-to-local-storage)).
- **The merge engine does not need to understand the schema.** It merges
  records as sets of fields with change tracking. That lets an older app carry
  and merge data a newer app wrote without understanding it. The schema layer
  on top validates and interprets the fields it knows.
- **Every device computes the same result.** Both devices in a session run the
  same deterministic merge on the same inputs. Choices the user makes become
  ordinary changes, so the devices converge even if a session is cut short.
- **Nothing is lost silently.** Unknown data is preserved, conflicts are shown,
  deletions of set-up routes ask first, and nothing falls back to the system
  network.

## What syncs

Every synced record has a type, a stable ID and named fields.

| Record type | ID | Fields | Notes |
| --- | --- | --- | --- |
| `provider` | Provider instance UUID | `service`, `defaultName`, `customName`, `routes` (ordered pool of route references), `sourceLanguage` | Provider sign-ins never sync. Each device signs in itself |
| `stream` | Saved stream UUID | `provider` (instance ID), `resource` (`kind`, `identity`, `intent`), `title`, `quality` (video and audio requests) | `availability`, `scheduledStart` and duration are cached snapshots and stay local |
| `providerOrder` | Singleton | `order`: provider IDs in the user's order | |
| `streamOrder` | Provider instance UUID | `order`: that provider's stream IDs | |
| `route` | Route UUID | `name`, `protocol`, `lead` (optional `note`) | A shell only; the configuration and secrets never sync. No server-host lead for now (D5) |
| `device` | Device UUID | `name` | Lets the review screen name each side |

Decided in D1. The bold choice applies:

| Data | Proposal | Reason |
| --- | --- | --- |
| A/B selections (what's chosen for Watch) | **Local** | What you watch on the TV right now isn't what you want selected on the phone |
| Per-stream quality preferences | **Sync** (included above) | They describe the stream, not the screen. A device that can't play a requested format falls back as it already does |
| Global provider-text translation on/off | **Local** | Depends on the device's on-device models and capability |
| Per-provider source language | **Sync** (included above) | Describes the provider's content |
| Pair offsets | **Local for now** | Their keys include instance IDs and their evidence is session-specific. A later version could sync just the offset |
| Replay positions | **Local for now** | Written very often. Resuming on another device is appealing but would need its own design for frequent small changes |
| Android `previousRoutes`, the copied route name in route choices, legacy slots | **Local** | Derived or legacy data |

## Identity

- **Random UUIDs** (provider instances, saved streams, route profiles) are
  globally unique and become sync IDs as they are. No migration is needed.
- **Built-in default providers** (reserved IDs `…0001` to `…0003`) and
  **legacy seeded streams** (name-derived UUIDs) have the same ID on every
  device. They are treated as the same record, which is correct: they are the
  same default provider or stream. If both devices changed them, that is an
  ordinary conflict.
- **Android route profile IDs** become route shell IDs. Android's route choice
  also stores a copy of the route name; sync ignores the copy and uses the
  shell's `name`.
- **Device ID:** each device creates one random UUID when sync is first turned
  on. It is stored locally and appears in version vectors.
- **Device clock:** each device also keeps one change counter that only
  increases, stored in the sync-state store. Every change it makes, to any field
  of any record, takes a new value from that counter. Counters are never reused,
  even across deletions, restores and interrupted sessions.

### Uniqueness rules a merge can break

Local storage enforces rules that two separately valid devices can violate
together: provider names are unique per service (ignoring case), each
provider has at most one saved stream per `(kind, identity, intent)`, and a
setup holds at most 16 providers and 32 streams per provider (the
[data model](core-data-model.md)'s limits). After merging, the schema layer
checks these rules. A violation becomes a review item,
like a conflict:

- **Same name, different provider:** this / that / merge, where merge renames
  one, or combines the two providers if they're duplicates.
- **Same resource saved twice under one provider:** keep one / keep the other /
  merge into one. Merge keeps the stream, applies field-by-field choices, and
  removes the other ID with a tombstone.

The same check finds likely duplicates on first pairing, as #794 describes.

## Relation to local storage

The sync schema is related to local storage, but it isn't any platform's
storage format.

- **Why not reuse a storage format:** Android and the web draft already store
  the same concepts differently, as shown in the table below. Both also carry
  legacy formats. Tying the sync format to either one would force the other,
  and the future Apple apps, to imitate it. Local formats also change for local
  reasons, such as file size limits or splitting records into separate files.
- **How they relate:** every platform has an **adapter** that converts its
  current local state into canonical sync records, and applies merged records
  back through its existing stores and their validation. The canonical model,
  its field names, enum values and validation rules live in the shared Rust
  core, so platforms can't drift apart.

| Concept | Android | Web draft | Sync schema |
| --- | --- | --- | --- |
| Service | `ABEMA`, `TWITCH`, `YOUTUBE` | `'abema'`, `'twitch'` | `abema`, `twitch`, … (lowercase; unknown values preserved) |
| Route reference | Object with mode, ID and a copied name | `'system'` or a UUID string | `{ "system": true }` or `{ "route": "<uuid>" }` |
| Streams | One file per provider | Nested inside each provider | Separate `stream` records plus a `streamOrder` record |
| Quality | Per item, inside the stream file | Keyed by `instanceId:itemId` | A field on `stream` |

### A separate sync-state store

Each device keeps a new local **sync-state store**, which is the only storage
change sync needs. It holds:

- this device's ID and name, and its paired devices with their pairing keys;
- for each synced record: the canonical fields as last synced, the version
  vector of each field, and tombstones;
- for each paired device: what it has acknowledged, so tombstones can be
  dropped;
- **unknown fields and record types** received from newer app versions, kept as
  opaque values and sent back out unchanged.

**Local edits are detected when a sync starts.** The adapter exports the
current local state. Any field that differs from the stored last-synced value
becomes a change stamped with a new tick of this device's clock. A record that
was deleted and is present again starts from the deletion's history, so its
values are newer than the ones the deletion replaced. Records this version can
carry but not store, such as a provider for a newer service, are missing from
the export; that is never read as a deletion. Existing store write paths don't need sync
hooks, and an edit made while sync is off is still detected. The cost is one
export per sync, and the data is small: at most 16 providers × 32 streams on
Android today.

The sync-state store uses the canonical encoding from the Rust core. Over time,
other local stores could adopt the canonical model as well, but sync doesn't
require that.

## Encoding

UTF-8 JSON, with a size limit of a few hundred KB. Example:

```json
{
  "format": "tachiai-setup-sync",
  "schema": { "major": 1, "minor": 0 },
  "device": "d-7c1e…",
  "records": [
    {
      "type": "provider",
      "id": "p-81aa…",
      "fields": {
        "service":    { "value": "abema",            "vv": { "d-7c1e…": 1 } },
        "customName": { "value": "ABEMA (Tokyo)",    "vv": { "d-7c1e…": 3, "d-02bf…": 1 } },
        "routes":     { "value": [{ "route": "r-3f9c…" }], "vv": { "d-02bf…": 2 } }
      }
    },
    { "type": "stream", "id": "s-19d0…", "deleted": { "value": true, "vv": { "d-02bf…": 4 } } }
  ]
}
```

- **Version vectors per field** (`vv`) map device IDs to change counters. With a
  handful of paired devices they stay small.
- **Deletion** (`deleted`) is a tracked true/false value with its own version
  vector, so deleting and restoring merge by the same rules as any field. A
  record is deleted when that value is true and its version vector covers every
  field's. When it doesn't, one device deleted while another edited, and the
  record is kept until the user chooses.
- **Lists that need ordering**, such as route pools and order records, are a
  single field: the whole list is one value.
- The same envelope is used for a live session and, later, for a file in cloud
  storage.

## Versions across apps and schemas

Two devices may run different app versions, and therefore different schema
versions.

| Case | Behavior |
| --- | --- |
| Same `major`, different `minor` | Sync normally. `minor` changes are additive only: new optional fields, new record types, new enum values |
| Unknown field or record type from a newer app | The older device keeps it in its sync-state store, merges it with the generic engine, and sends it on. It can't show or edit it. A conflict on it offers only "this / that" and is described as a setting this version doesn't understand |
| Unknown enum value in a known field (a new service or route protocol) | Keep the record and show it as unsupported on this version. Preserve it; never drop or rewrite it |
| A field a newer app no longer writes | It stays in older devices' records. A `minor` change never removes a field's meaning |
| Different `major` | Sync is refused, and both devices say which one to update, for example "Update Tachiai on Living room TV" |

- **Major versions:** a breaking change bumps `major`. Each app supports its
  own `major` and the previous one (D2), with the Rust core converting between
  them, so updating one device never blocks syncing with a device that hasn't
  updated yet.
- **Local storage across app versions:** local storage keeps its own versions,
  as now. Adapters map whatever the local version holds to canonical records.
  A field this version of the app doesn't store locally is still kept in the
  sync-state store, so a round trip through an older device loses nothing.
- **Validation:** incoming data is strictly validated, even from a paired
  device. That covers known field types, string and list limits, the total size
  limit, and limits on unknown values. Invalid records are rejected and
  reported; they never partly apply.

## Merging

The merge is the one described in #794, made exact.

- **Records only one side has** are added.
- **Fields:** if one side's version vector contains the other's, the newer
  value applies automatically. If the vectors are concurrent and the values
  differ, it's a **conflict**. Identical values never conflict.
- **Different fields** of the same record merge independently.
- **Deletions:** a tombstone dominates edits it has seen. A tombstone concurrent
  with an edit is a delete-versus-edit conflict. Undecided, the record is kept.
  Both devices describe it the same way, naming the devices that deleted and
  the devices whose changes the deletion hasn't seen. The screens show "this"
  and "that" with device names, and send the choice as Keep or Delete, which
  mean the same thing on every device.
- **Order records:** after a merge, IDs missing from the chosen order are
  appended, sorted by ID so every device gets the same result. IDs of deleted
  records are dropped.
- **Route references:** a reference to a route shell this device has but hasn't
  set up shows **needs setup** and refuses playback, as decided. A reference to
  a route that has been deleted everywhere becomes "route removed" on the
  provider, also with no fallback.
- **Resolutions:** every choice, including "merge" results, is a new change.
  It carries a tick from the deciding device's clock, so both devices apply
  exactly the same change, and later syncs accept it without asking. A Delete
  covers everything either side had seen, so a stale copy can't reopen it.
- **Tombstones are dropped** once every paired device has acknowledged them.
  Unpairing a device removes it from that requirement.

The merge engine is a pure function in the Rust core:
`(local state, remote state, decisions) → (merged state, review items)`. It is
testable with fixtures and identical on every platform.

## Sessions over the home network

1. **Pairing:** the device that will receive shows a QR code containing its
   address, port, a one-time pairing secret and its key fingerprint. The phone
   scans it and connects. Both screens show the same short confirmation code,
   and the user confirms on either one. Devices exchange long-term public keys,
   which are stored in each sync-state store. Data never travels in the QR code.
2. **Transport:** TLS 1.3 between the devices. On first pairing the key is
   checked against the fingerprint from the QR code; after that, both devices
   authenticate with the stored keys. Data is never sent over an
   unauthenticated or unencrypted connection, even though the payload itself
   isn't encrypted.
3. **Exchange:** both devices send their full canonical state. It's small, so
   there's no need for deltas. Each computes the same merge.
4. **Review:** the summary and "needs your choice" items appear on both
   screens. Decisions are sent between the devices as they're made, and the
   first answer for each item counts.
5. **Apply:** after the user approves, each device applies the merged state
   through its adapter, atomically on that device, then records it as
   last-synced. If the connection drops, decisions made so far are kept and the
   session resumes later. A device that applied before the drop simply has
   newer changes next time.

- **Typed-code pairing:** for devices without cameras, the typed short code
  needs a password-authenticated key exchange (for example SPAKE2 or CPace). A
  plain short code could be guessed by someone on the network. The first pass
  is QR only (D3).
- **When sessions happen:** only when the user opens Settings → Sync on both
  devices. There is no background listening in the first pass.
- **During playback:** if the viewer is open on a device, applying waits until
  it returns to Sources, and the screen says so (D4).

## Platforms

The per-platform check is recorded in
[#794](https://github.com/altendky/tachiai/issues/794#issuecomment-7265294603).

| Platform | Notes |
| --- | --- |
| Android (phone, tablet, TV) | Plan for the Android 17 local-network permission |
| iPhone/iPad | Plan for the Local Network privacy prompt |
| Apple TV | No local-network permission is enforced |
| Desktop (Electron) | A Windows Firewall prompt may appear; test macOS behavior on real machines |
| Web (plain browser) | Can't host a listener, so it uses the cloud storage options only, later |

## Cloud storage, later

- **Same envelope:** a device reads the shared file, merges it with its own
  state, shows the review, and writes the merged result back with a
  compare-and-swap on the provider's file version.
- **Conflicts on a file:** they appear only on the device doing the sync, since
  there is no shared session.
- **Peer acknowledgements:** these are inferred from version vectors in the
  file, so tombstones can still be dropped.
- **Unchanged format:** the format and engine stay the same; only the transport
  differs.

## Screens to design with the user

These must be common across phone, tablet, TV and desktop, and usable with a TV
remote:

- the Settings → Sync entry and the paired-device list (rename this device,
  unpair);
- pairing: the QR code, the confirmation code, and later the typed code;
- the summary and review, including "needs your choice", the this/that/merge
  editors and the bulk choices;
- the route "needs setup" state, with import-into-shell and link;
- errors: not on the same network, firewall or permission denied, an app update
  needed on one device.

## Implementation slices

Sync has its own PR series, separate from the web app (#817) and the desktop
app (#818).

1. **Rust core:** the canonical schema, validation, version handling and merge
   engine, with fixture tests covering cross-version cases.
2. **Android adapter** and sync-state store: export, apply, and edit detection.
3. **Pairing and transport** on Android (QR, TLS, sessions).
4. **Screens** on Android: phone, tablet and TV.
5. **Other implementations:** desktop and web adapters, then the Apple apps when
   they exist.

## Decisions

The user accepted these proposals as a starting point on 2026-11-29:

- **D1:** sync providers, saved streams, provider and stream order, route
  shells, per-stream quality and per-provider source language. A/B selections,
  the global translation switch, pair offsets and replay positions stay local.
- **D2:** each app supports its own `major` schema version and the previous
  one.
- **D3:** QR pairing only in the first pass. Typed-code pairing comes later,
  with a password-authenticated key exchange.
- **D4:** applying a sync waits while the viewer is open.
- **D5:** route shells don't carry the server-host lead for now; `lead` holds
  only an optional `note`. A server field can be added later as a `minor`
  change.
- **D6:** the canonical model and merge engine live in the shared Rust
  workspace, as the separate `tachiai-sync` crate, so `tachiai-core` stays
  dependency-free. Since 2026-12-03 `tachiai-core` depends on `serde` for its
  canonical form ([shared Rust core](shared-rust-core.md#dependencies)), so
  that reason no longer holds. Phase 2 of
  [#991](https://github.com/altendky/tachiai/issues/991) keeps the separate
  crate and makes it depend on `tachiai-model`, whose rules now validate the
  sync fields: UTF-16 text lengths with Cc and BMP Cf refused, resources,
  route pools, Android's quality bounds, source languages (other well-formed
  tags are unsupported, not invalid) and services and route kinds (the retired
  `youtube` is carried as unsupported).
