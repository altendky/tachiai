# Configured sources and provider catalogs

Tachiai's configured-source foundation separates provider discovery from the
items a user chooses to retain. It is an Android prototype foundation, not a
claim that either provider exposes a supported external catalog or account API.

## Ownership and identity

Each configured item has a Tachiai UUID and an owning provider-instance UUID.
The item's public provider resource has an adapter-owned kind and identifier,
plus an explicit selection intent: channel, exact broadcast, on-demand video,
or collection. Display metadata and availability are separate from identity.
Two instances can configure the same resource independently. Within an instance,
adding the same resource and intent selects the existing item instead of creating
a duplicate. Different intents remain distinct.

An ongoing channel is not a particular broadcast. A series or annual sumo title
is a collection, not a promise to play an arbitrary latest episode. On the main
picker the user may choose one of its exact episodes per feed
([collection episodes](prototype-ux.md#collection-episodes-on-the-picker--november-19-2026));
the saved item remains the collection. On-demand
items can include content that was never live. Unknown, upcoming, offline,
expired and unavailable resources remain configured until explicitly removed.
Refreshing status must preserve their identities and bindings.

Provider account collections are discovery inputs. Add creates a local item;
local removal does not change Following, My List or history upstream. Losing
account access or an upstream favorite does not remove a local choice.

## Polymorphic catalog boundary

`ProviderCatalog` is bound to a provider instance. Its implementation owns the
selected-route transport and account lifecycle. The shared surface exposes
capabilities, catalog pages, exact lookup, status refresh and playback resolution.
Consumers close their instance-bound catalog when its work ends; implementations
release or cancel owned resources without deleting configured selections.
Following, My List and future History collections carry provider-supplied labels
and independent access states. Unsupported, not verified, authorization required,
reconnection required and insufficient scope are distinct from an empty list.

The registry validates provider and instance ownership. Consumers receive
normalized public resources and bounded metadata, not provider response objects,
tokens or signed media URLs. Pagination cursors are transient adapter-owned
values; adapters must bind them to query, parent resource, account and session
revision. Cursors are not configured identities or diagnostic fields.
Resource-scoped browsing lets a saved series or channel expose explicit child
episode/video choices where the adapter advertises that capability.
Child support is declared for an exact resource kind and intent, with its own
access state, browse action and heading. A provider-wide child flag alone does
not make arbitrary channels or collections browsable. Current aggregate denial
overrides retained descriptors; composed adapters preserve inherited denials
when enabling a different kind of child operation.

The management surface presents provider browse groups as horizontal tabs.
Loaded root results and scroll contexts are retained only within the current
controller ownership. Provider-wide search has its own results context. Direct
URL/channel entry uses a separate transient dialog: resolving previews a public
resource, and a subsequent explicit Add persists it. Cancellation and failures
do not replace the active browse results. Privacy/access invalidation clears
retained discovery and drafts rather than carrying them into another owner.

Catalog resolution retains the exact selected public resource. The existing
browser `ProviderAdapter`, native `PrototypeFeedSession` and media-control
`NativePairMember` remain separate interfaces. A session factory prepares a
resolved resource behind those boundaries. Collection navigation and account
access do not automatically confer playback entitlement or native compatibility.

Product playback has no built-in sources or sample bridge. A saved item whose
resource matches a former built-in sample is an ordinary configured item: saved
ABEMA News plays as a configured channel with its instance's saved account
ownership (no guest path), and the former ABEMA and Twitch replays play as a
configured episode and video. Consumers validate the item's owning instance
before preparing playback. Exact Twitch videos use the bounded native replay
path described below.

## Persistence and migration

Configured lists use separate per-instance encrypted no-backup records under the
existing Android private-store infrastructure. Each record is versioned and
bounded to 32 items and 8192 encoded bytes. The global secret-store limit, existing
key aliases and other provider/route/grant records are unchanged. JVM and file
locks cover read-modify-write; writes use the existing encrypted AtomicFile path.
An invalid or unknown-version record fails rather than regenerating samples.
Version 2 ([#713](https://github.com/altendky/tachiai/issues/713)) adds each
item's optional listed length and a broadcast's optional real replay length,
as bounded whole seconds. Version 1 records stay readable with neither length
and are not rewritten on read; the next mutation writes version 2. A build
from before version 2 cannot read a version 2 record and reports a read
failure without replacing it.

An absent list is empty; built-in samples are never seeded. Lists saved by the
former legacy projection keep their deterministic item UUIDs (derived from
instance UUID and legacy source name) and play through the ordinary configured
paths. The exception is the former built-in Twitch live entries: they name a
login rather than the catalog broadcaster identity configured playback needs,
so a read drops exactly those entries and rewrites the list under the store
lock. An explicitly empty saved list remains empty on restart.

Routes and authorization remain owned by their existing stores. Legacy source
metadata and quality records keep decoding unchanged and are not rewritten. The existing
explicit reset/review policy for obsolete four-source settings is preserved;
the catalog does not guess routes from those records.

Configured feed references encode local item and instance UUIDs with a version
marker. Historical enum/instance references map deterministically to these IDs.
Null and malformed slots remain unassigned; stale references cannot select
another instance or item. Once provider setup loads, a restored selection or
checkpoint choice that no longer resolves becomes an empty slot, which is
persisted, so Watch is never blocked by an uncleared stale slot. The configured recovery reader accepts historical
and new formats on the same bounded private checkpoint path, and writes only
local identities. It consumes only valid records; malformed data remains visible
as a restoration failure.

## Delivery boundaries

The foundation in [issue #96](https://github.com/altendky/tachiai/issues/96)
provided models, contract, store, codecs, migration and the former exact legacy bridge.
[Issue #97](https://github.com/altendky/tachiai/issues/97) activates configured
lists and local item/instance references in the common management/selection flow.
Providers → Manage streams opens the selected instance's saved list and a shared
discovery surface. Add, remove and reorder affect only that local list. Explicitly
empty lists stay empty, and removed selections stay unresolved until the user
chooses another item. The picker reloads on return; Watch freezes exact item and
instance snapshots before preparation. Saved quality defaults are item-owned;
duplicate feeds share those defaults and retain independent session overrides.
Restart checkpoints use the same local references and accept old enum choices.

Historical sample catalog adapters retain **Prototype samples**, with unknown
availability and unverified account collections. The ABEMA manager now uses the
[public Channels adapter](abema-catalog-access.md#public-channels-adapter) for
real channel browsing, local search, lookup and refresh, while My List and
History remain unverified. The debug Twitch manager uses the separate
[connected catalog](twitch-connected-catalog.md),
including exact lookup and channel-video children when account access is available.
Connected exact channel lookup can include bounded [known schedule context](twitch-connected-catalog.md#known-schedule-context),
with the same optional Scheduled label used by the shared entry UI. This is a
saved metadata snapshot and does not change channel identity or current availability.
The explicit metadata-refresh action below can update that snapshot in place.
Shared controller and UI fixtures exercise paging,
account access states and explicit collection children. These fixtures do not
establish either provider's real API support. Arbitrary resources and collections
cannot silently resolve to another item. Known unavailable items
remain saved; the broadcaster-specific offline assessment below is the only
exception to blocking their saved availability state before preparation.

### Compact discovery and child navigation

Discovery uses compact rows with separate browse and Add targets. Adapter-owned
labels describe children: Twitch channels show **Videos**, while a leaf video has
no child-navigation target. Adding a channel leaves its videos accessible.
Configured-item remove, reorder and metadata-refresh controls retain their
existing behavior.

Child browsing names the parent and offers an explicit return action. Android
Back also returns to the preceding discovery context before leaving management.
The preceding query, loaded results, continuation and scroll anchor are retained
in memory; returning does not reload that list or undo an accepted local Add.
An accepted write continues to its existing atomic save boundary while returning.
Ordinary rows are about 72–80 dp high; long content and larger fonts may grow them.

A listing reads its next page automatically as the user nears its end (#1179):
one of its last five entries, or its end, comes on screen by scrolling or by
remote or keyboard focus moving down. There is no **More items** button. Rows
stay usable and focus stays where it is while the page is read and its rows are
added. A failed page shows its failure in place with **Retry catalog**; it is
not read again until then. The end of a listing says **No more items.**, or
when the 500-result limit withheld results, shows that notice in place of a
snackbar. The shared core decides each step, the same on every platform.

The controller retains at most eight preceding discovery contexts, each subject
to the existing 500-result bound. Starting a root query, refreshing metadata,
observing access loss or closing management discards retained navigation.
Scroll anchors and account-derived discovery are not serialized into Activity
saved state. This adds no provider-history collection or Tachiai usage tracking.

### Replay lengths of configured broadcasts

ABEMA lists a broadcast with its reserved slot span, which can be longer than
its replay; the real length comes from the replay manifest
([#672](https://github.com/altendky/tachiai/issues/672)). Since
[#713](https://github.com/altendky/tachiai/issues/713) a configured broadcast
keeps that real length with its saved item, and Configured streams shows it
in place of the span:

- **Add.** When the length is already known in the app session, for example
  from Episodes or Browse episodes, Add saves it with the item. A result whose
  row still shows the span, such as a search result, is saved with the known
  length too.
- **Missing lengths.** While Manage streams is shown, configured broadcasts
  without a saved length are filled from the session's known lengths, or else
  asked in the background after the shown listing, under the Browse episodes
  rules: at most 20 at a time, ended by any other catalog request, and never
  setting the loading or saving state. A broadcast is asked once per visit;
  one that is live, upcoming or unreadable keeps its span with no error.
- **Saving.** A length read this way is saved with its item in a separate
  locked write that only fills a missing length; it never recreates a removed
  item or changes order, metadata or quality.
- **Refresh metadata** replaces the listed metadata it read, including the
  span, and keeps a saved real length. A span the refresh did not read is
  kept ([#1983](https://github.com/altendky/tachiai/issues/1983),
  [#1990](https://github.com/altendky/tachiai/issues/1990)). A broadcast
  still without a real length is asked again.

The length is display metadata only, as whole seconds; it is never used for
playback, alignment or seeking, and no manifest, URL or token is saved.

### Scheduled starts of configured broadcasts — #2028

A listing that states a broadcast's times, such as ABEMA's Schedule and a
channel's **Browse programs**
([#1754](prototype-ux.md#broadcast-times-in-abemas-program-lists--1754)),
gives the broadcast no scheduled start of its own. Since
[#2028](https://github.com/altendky/tachiai/issues/2028) (user decision,
2026-12-28) its start is the broadcast's scheduled start, so a saved ABEMA
broadcast's Configured streams row shows "· Scheduled" with its date and
time, as a saved Twitch channel's does. For example, "Specific broadcast ·
Availability unknown · 2h 32m" becomes "Specific broadcast · Availability
unknown · Scheduled Dec 28, 2026, 9:00 PM · 2h 32m".

- **One rule.** The shared core's `catalog_scheduled_start`: an entry's own
  scheduled start, else the start of its broadcast times when they span
  forward. The Find streams session applies it to the entry Add saves, and
  the provider-data store's listed read (`provider_data_listed`) to every
  listed entry, so Android, iPhone and iPad and desktop only pass the times
  through.
- **Saved earlier.** A broadcast saved before this gains its start the next
  time a listing that states its times reads it, through the provider-data
  store ([core data model](core-data-model.md#provider-data)).
- **Boundaries.** Only the start is saved, never the end. Refresh metadata
  never reads an ABEMA slot's scheduled start, so it keeps the saved one.
  Find streams rows still show the times, not a scheduled start.

### Explicit metadata refresh

[Issue #124](https://github.com/altendky/tachiai/issues/124) adds **Refresh metadata**
for an existing configured item when its provider advertises refresh access.
It refreshes that item's exact public resource through the instance-bound adapter;
it does not repeat Add or change provider favorites. Metadata, availability and
the optional Scheduled date can change, while local UUID, current order, quality
defaults and feed bindings remain intact. One shared model function,
`stream_merge_read`, merges every refresh
([#1990](https://github.com/altendky/tachiai/issues/1990)). The refresh names
the fields it did not read (availability, Scheduled date, span), and those keep
their saved values. Every other field takes the refresh's value, including none
when the provider now states none, so a Twitch Scheduled date that has gone
away is cleared. An ABEMA episode or slot refresh reads the title and, when
ABEMA states one, the length: an episode's `info.duration` or a slot's
`endAt` − `startAt`. It never reads availability or a Scheduled date. A
configured broadcast's saved real replay length is kept
([above](#replay-lengths-of-configured-broadcasts)).
Unavailable items remain configured.
There is no automatic polling or refresh-all operation.

Unavailable refresh access is explained. Access, network and storage failures
retain the saved entry. A mismatched resource or an item removed while retrieval
was pending cannot replace another item or recreate the old one. After temporary,
rate-limit or save failure, Retry targets the same local UUID and respects a provider
retry deadline. Access loss clears that target; Retry reloads access, after which
the user explicitly selects Refresh metadata again. Starting retrieval
clears transient discovery and drafts; access loss and lifecycle closure discard
stale retrieval results. An accepted local write uses the existing tracked atomic
save/finish boundary. These checks do not make account and configured-source stores
one transaction or add an immediate idle account-change observer.

Connected Twitch can refresh immutable broadcaster and exact video resources,
including a locally imported video's metadata after account access is available.
Historical aliases are not silently converted. ABEMA can refresh exact channel
metadata through its saved route; absent channels preserve the saved entry/title.
Slot, episode and series refresh remains unverified. Public-link import alone
does not establish structured metadata or account access.
Refreshing metadata does not establish playback entitlement or native support.

### Twitch public video-link import

[Issue #120](https://github.com/altendky/tachiai/issues/120) adds local lookup of
bare HTTPS `twitch.tv/videos/{id}` links when catalog lookup access is unavailable.
The selected Twitch instance must still be current. Lookup normalizes only that
exact video identity, makes no provider request and previews a fixed label with
unknown availability. Add explicitly saves it through the existing configured
store; deduplication preserves an already configured video's metadata and quality.

Channel URLs, logins and bare numeric IDs still require connected lookup to obtain
an immutable broadcaster identity. Credentials, queries, fragments, encoded paths,
clips and unrecognized hosts or paths are rejected. Local import does not verify
existence, title, schedule, entitlement or playback. Newly imported videos remain
unverified as provider content; bounded exact-video preparation is described below.

Connected lookup retains its metadata behavior and failures. An account, route,
rate-limit or missing-item failure never becomes local success within that request.
After access loss clears private discovery and drafts, an explicit reload can
offer local lookup for a fresh input. Metadata capability assessment may validate
an existing grant; the local lookup itself does not use OAuth, Helix or a route.
Unavailable metadata routes do not select System as a fallback.

### Configured Twitch video playback

[Issue #126](https://github.com/altendky/tachiai/issues/126) connects exact Twitch
video resources to the existing debug native replay prototype. Both connected
catalog videos and locally imported video links can be selected as exact
configured videos. Watch freezes the exact resource, configured-item
UUID and owning provider-instance UUID. Duplicate choices create independent
feed sessions; saved quality defaults and UUID-only recovery remain unchanged.

Only canonical positive video IDs within the native resolver's existing limit of
20 ASCII digits are supported. Longer IDs remain configured and fail as unsupported
before route/session preparation. Collections and other unsupported identities
do not select another item. Known unavailable video items
stay configured and retain their existing playback block.

Preparation uses the selected instance's exact route and unified Smart TV
connection, shared with discovery. Missing
routes or grants never fall back to another instance. Every video, including a
saved former built-in replay, starts at zero.
This adds no endpoints, protocol, scope, media origin, DRM behavior or background
playback. Existing rejection, foreground, retention and cleanup gates still apply.

Provider-free model, route and Android session fixtures verify identity, ownership,
initial position and lifecycle behavior. They do not establish that an arbitrary
video exists, is accessible, uses an approved CDN or plays with a real account and
route. A later [bounded configured replay observation](twitch-connected-catalog.md#bounded-configured-replay-observation--2026-10-12)
verified one existing saved replay through its shared scoped connection and System
route, including rendered video, advancing positions and definite cleanup. Newly
added videos, other replays and the full picker/Add flow remain unobserved.

### Configured Twitch broadcaster playback

[Issue #128](https://github.com/altendky/tachiai/issues/128) connects canonical
numeric `broadcaster`/CHANNEL resources to the existing debug live resolver.
Watch freezes the resource and local item/instance UUIDs. The saved identity is
never replaced with a login or transient stream ID. A saved OFFLINE snapshot can
receive a fresh assessment; UPCOMING, EXPIRED and UNAVAILABLE snapshots retain
their block. Offline or deleted channels fail visibly before native preparation.

On the worker, the owning instance's connected catalog grant resolves the exact
ID to its current login and verifies live status. That login must satisfy the
unchanged native live resolver's narrower grammar. The selected native route and
its unified Smart TV connection then prepare the source. A second lookup by
login must still match the original broadcaster ID before player publication.
These separate provider operations are not atomic; they reject observed rename
or reuse changes rather than claiming an atomic provider identity guarantee.

Metadata and native playback share one grant owner and retain purpose-specific
route checks. Missing or
changed ownership never falls back to another instance or System networking.
The worker performs durable ownership checks; queued publication uses only local
lease identity, revision, expiry and lifecycle admission, without protected-store
IO on the main thread. Source acceptance is bounded to 30 seconds and the grant
deadline. Continuing playback retains the grant lease and existing foreground
budget; durable ownership checks reject Forget, replacement or expiry.

Identity phases share bounded catalog repair/retry limits. Rate-limited attempts
retain a transient per-instance retry deadline for the Activity; explicit retry
does not automatically wait or skip it. Catalog connection, availability and rate
failures have fixed messages separate from playback-login errors. Duplicate choices
retain independent hosts, UUID recovery and saved quality ownership. This adds no
native endpoints, scopes, origins, DRM behavior or background playback.

Provider-free core, binding and native-session fixtures exercise these boundaries.
Actual scoped Smart TV connected-account live playback, renamed channels,
imported-route acceptance and provider login reuse remain unobserved. The
[bounded configured replay observation](twitch-connected-catalog.md#bounded-configured-replay-observation--2026-10-12)
does not establish broadcaster playback acceptance.

### ABEMA public-link import

[Issue #108](https://github.com/altendky/tachiai/issues/108) adds local lookup of
published HTTPS `abema.tv` links in ABEMA's Manage streams screen. Previewing a
link adds nothing; explicit Add saves its normalized public resource under the
selected provider instance. Channel, exact channel/slot, episode and title links
remain channel, broadcast, video and collection intents respectively. Slot
identity includes its channel; a title never selects a latest episode.

Lookup makes no provider request. Generated labels have unknown availability and
no inferred schedule, existence or entitlement. Queries, fragments, credentials,
encoded paths, unrecognized hosts/paths and oversized input are rejected; only
bounded public identifiers enter the configured store. Public-link drafts remain
in memory rather than saved Activity state.

Imported items survive restart and unavailable My List access, using the existing
local ordering, deduplication and encrypted storage. Exact current sample
resources retain their existing playback support. Other resources remain saved
but fail as unsupported before route/session preparation. Saved ABEMA series and
seasons offer per-feed episode choice on the main picker. This does not implement
native All/search, account lists or dynamic ABEMA playback.

### Android public-link sharing

[Issue #118](https://github.com/altendky/tachiai/issues/118) adds a separate debug
share target, **Add to Tachiai**, for one bare public link sent
as plain text. The user explicitly chooses an existing ABEMA provider instance,
even when there is only one. The application rechecks that exact instance before
opening a normalized preview in Manage streams. Nothing is saved until Add.
The connection-file importer keeps its existing separate Share/Open handling.

The boundary rejects attachments, rich text, conflicting clipboard payloads and
URLs with credentials, queries or fragments. Shares containing a title alongside
the URL may need manual paste of the bare link instead. Raw incoming text is
removed from the Activity-held Intent after parsing. The normalized pending entry
is held only in memory, consumed once after the manager is ready, and discarded
on backgrounding, recreation, cancellation or read failure. Invalid or stale
instance choices do not substitute a default or create a provider instance.

This local handoff makes no provider or account request and does not resolve
availability or playback. Synthetic Android Intent, chooser, lifecycle and
intercepted handoff fixtures establish the application boundary; they do not
establish compatibility with ABEMA's own sharing UI or provider playback.

[Twitch integration #99](https://github.com/altendky/tachiai/issues/99) and
[ABEMA integration #101](https://github.com/altendky/tachiai/issues/101) implement
real discovery and selected-resource preparation behind the shared contract.
Their access investigations establish supported capability boundaries.
[History #102](https://github.com/altendky/tachiai/issues/102) is an optional
follow-up. ABEMA account-backed collection access also requires
[account connection #103](https://github.com/altendky/tachiai/issues/103) and a
verified collection-access path; guest discovery and fixtures remain independent.

## Local UI verification — 2026-10-09

The shared flow passed 32 provider-free instrumentation tests on a separate
disposable Android 16/API 36 x86-64 emulator. Tests cover both fixture providers,
collections, paging, local ordering, access/error states, restoration, unavailable
items, removed choices and keyboard/D-pad activation. Initial harness failures
were corrected by scrolling the lazy list before querying off-screen nodes and
explicitly entering keyboard input mode; the behavioral assertions were retained.

On the persistent `tachiai-dev` API 36 x86-64 emulator with software graphics,
touch opened Providers → Manage streams and keyboard/D-pad input moved focus
between its controls. Installation used the shared debug signer and an update;
saved route labels remained visible, and no configured list, route or provider
grant was reset or edited. The picker retained its compact header and inline
routes. This checks local UI behavior only. No provider account access, catalog
network request or playback/DRM experiment was performed, and no region or
physical-device behavior is established by these observations.
