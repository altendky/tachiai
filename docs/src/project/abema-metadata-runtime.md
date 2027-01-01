# ABEMA metadata runtime

The isolated ABEMA metadata runtime runs Episodes, Browse programs, Schedule,
search and slot/episode metadata operations in the `:abema_guest_bootstrap`
process. It began as a guest-only experiment, described below. With a saved
account it runs account-bound: it acquires the account grant from the main
process, refuses the anonymous guest login (admission policy and CSP) and sends
the account's bearer. Only signed-out use is a guest session.

Since [#629](https://github.com/altendky/tachiai/issues/629) its code, asset and
document names say "metadata runtime" (for example
`AbemaMetadataRuntimeCoordinator`, `AbemaMetadataRuntimePolicy` and
`metadata-runtime.js`). Persisted or closed identifiers keep their names: the
`:abema_guest_bootstrap` process and `abema-guest-bootstrap` WebView profile
directory, the owned document path `/_tachiai/guest/`, the JavaScript entry
points, the `ABEMA_GUEST_*` route purposes, the `GUEST_*` outcome categories, the
`TachiaiAbemaGuestRuntime` log tag and `GUEST_ONLY`, which is a genuine guest
operation. The debug `AbemaGuestBootstrapActivity` keeps its name because its
actions prepare a guest.

Issue [#150](https://github.com/altendky/tachiai/issues/150) adds an explicit
debug observation entry for a fresh ABEMA guest. It is a prerequisite experiment
for the account work in [#100](https://github.com/altendky/tachiai/issues/100) and
[#103](https://github.com/altendky/tachiai/issues/103), with no existing-account
connection, renewal or playback implementation. Issue
[#155](https://github.com/altendky/tachiai/issues/155) adds a separate explicit,
memory-only guest profile verification action. Its bounded provider observation
is recorded below; existing-account linking remains separate.
Issue [#157](https://github.com/altendky/tachiai/issues/157) adds a separately
explicit guest-authenticated check of one fixed episode. Its bounded saved-route
acceptance is recorded below; configured-item refresh in
[#153](https://github.com/altendky/tachiai/issues/153) uses a separate common-catalog
consumer described below. Existing-account access remains separate.
Issue [#160](https://github.com/altendky/tachiai/issues/160) adds a separate explicit
memory-only device-authorization challenge check and discards the response.
Provider-controlled account approval and grant/session handling remain separate.
Issue [#163](https://github.com/altendky/tachiai/issues/163) adds a distinct explicit
pre-approval device-token response observation. It makes one request and discards
the response; it does not implement an account connection or a polling loop.

The iPhone/iPad app runs the same page script and operations, signed out only:
see [Other implementations](implementation-differences.md#other-implementations).

## Implemented boundary

`AbemaGuestBootstrapActivity` uses its own `:abema_guest_bootstrap` process and
`abema-guest-bootstrap` WebView profile, configured before any WebView API. Opening
the activity reads saved provider configuration only. It ignores external extras;
the user selects an existing ABEMA instance and explicitly taps **Prepare guest**.
The separate **Verify guest profile** action captures an immutable profile
operation before preparation and starts its own fresh guest. Neither action
starts automatically, accepts an operation/identity from an Intent or connects
an existing account.
**Verify guest episode metadata** likewise captures an immutable episode
operation and uses only the fixed public episode `394-72_s10_p8529`. It accepts
no resource argument or external extras and starts a separate fresh guest.
The separate **Verify device authorization challenge** action prepares its own
fresh guest and bound profile, requests one challenge, then discards it. It does
not show a code, open an approval browser or establish an account connection.
Provider names and saved route titles are shown; no account identifiers or grant
values enter the UI. The activity does not alter provider, route or configured
source records.

The selected instance's UUID, ABEMA service, saved route mode/connection ID and
profile fingerprint are captured and reread on workers. A missing imported route
fails; it cannot become System access. The narrow guest route purpose admits
`abema.tv` only. Public-code downloads use that route and the existing reviewed
four-chunk size/SHA-256 cache. Cache files contain public code only. All four
unchanged chunks register factories; application/runtime callbacks do not run.
Only the guest dependency path and, for profile/episode verification, the unchanged
configuration module are invoked. There is no source/CDM/license helper,
media element, provider page or account form.

The process-owned proxy is installed before loading the owned document. Its
policy admits exact owned assets and one
`POST https://abema.tv/api/auth/login/guest`. The app-owned orchestration calls
unchanged provider application-key and DTO modules, creates a fresh UUID and
uses a cookie-free, no-store, redirect-refusing request. Response reading is
bounded to 64 KiB; a strict flat guest DTO rejects duplicated or unknown fields,
trailing data, malformed UTF-8 and invalid identity/token types and bounds. The
only admitted response fields are `user_id`, `access_token` and optional
`refresh_token`; refresh is discarded rather than adopted. An upstream schema
change must fail for review. Since #1300 the shared core reads that DTO
([account operations](#account-operations)); the page only bounds the bytes.

The page keeps device/application/grant/profile session state in its
JavaScript closure; the values the core reads pass to Kotlin and the core in
memory ([account operations](#account-operations)). Diagnostic polling exposes only fixed status/failure categories. Platform
request objects necessarily carry bearer headers and private profile URIs
transiently; admission never reads/copies GET headers and projects only the three
fixed CORS preflight fields for OPTIONS. The profile URI is retained only as
bounded attempt-owned policy bookkeeping. Private request data is never logged,
persisted or displayed.
The debug diagnostic tag
reports the selected route-mode enum and closed outcome, without provider names,
route IDs/configuration or guest fields. No JavaScript interface
is installed. Cookies, DOM storage, browser cache, file/content access, popups,
permissions, forms, frames and media are disabled. Existing browser cookies are
never inspected, copied, deleted or reused. String references are released on
stop; complete heap wiping of immutable JS strings is not claimed.

Foreground/revision/deadline and worker ownership checks guard dispatch and
publication. One attempt has a 45-second preparation budget; its guest fetch is
limited to 15 seconds. Stop/background invalidates admission, aborts pending
requests and destroys the WebView before clearing the proxy. Route/backend
cleanup completes on workers. A missing cleanup callback, failure or timeout
blocks further attempts in that process, including activity recreation. A late
success cannot reopen admission. If WebView destruction cannot be confirmed,
the process retains that context and its selected override/backend: clearing to
System would be unsafe while JavaScript might still run. It does not dispatch
route clear, automatically close that backend or kill the process. Old-context
callbacks cannot cancel a replacement run; callback removal, cleanup admission
completion and outcome publication occur in one main-thread turn. Successful preparation also discards the guest
and ends the runtime before reporting **Guest prepared**.

## Fetch wrapper and the shared core

On 2026-12-08 the user decided, on
[#1300](https://github.com/altendky/tachiai/issues/1300), that the shared Rust
core is the application and native platform code is only a wrapper around it.
Information passing into the core is not a concern. This retires the earlier
limit that only closed results (whole seconds, titles, categories) could leave
this page. Since #1300 and
[#1340](https://github.com/altendky/tachiai/issues/1340) the page is a thin
fetch wrapper for the discovery operations: `VERIFY_EPISODE`, `FETCH_EPISODE`,
`FETCH_SERIES`, `FETCH_SLOT`, `FETCH_SCHEDULE`, `FETCH_SEARCH` and
`FETCH_REPLAY_LENGTHS`.

- After loading the modules and checking their endpoints the page reports
  `READY` and requests nothing on its own. Kotlin then signs a guest in
  ([account operations](#account-operations)) unless the page holds the saved
  account's bearer.
- `AbemaMetadataRuntimeCoordinator` builds each URL with the core's request
  grammar and asks the page, through `evaluateJavascript`, to fetch it.
  `fetch(url, maximum, timeout, item, bearer)` returns a handle.
  `reply(handle)` is `PENDING`, `FAILED` or `DONE` with the body's length.
  `body(handle, offset)` returns at most 262,144 UTF-16 code units and never
  ends inside a surrogate pair. `release(handle)` drops the body and
  `complete()` ends the operation. The replies come back as
  `evaluateJavascript` results; no JavaScript interface is installed.
- The request is unchanged: the guest or account bearer (none for a replay
  manifest), cookie-free, no-store and redirect-refusing, with the same body
  limits, time limits and closed HTTP categories. A refused operation request
  ends the operation with its category. A refused replay-length item is
  Kotlin's to skip. The operation's 45-second budget covers every request
  Kotlin asks for.
- Kotlin hands each body to the core: `abema_program_metadata`,
  `abema_slot_metadata`, `abema_timetable`, `abema_search_modules`,
  `abema_series_structure`, `abema_series_sections`, `abema_series_contents`,
  `reveal_abema_media_token`, `abema_replay_length_slot`,
  `abema_replay_length_manifest` and `abema_manifest_seconds`. A refusal ends
  the operation as `GUEST_<prefix>RESPONSE`, as the page's own parse refusal
  did. The JavaScript parsers are gone.
- Replay lengths keep one call into the provider's code:
  `select(playback, isDrm, slotId, mediaToken)` runs the unchanged playlist
  selector (module 21470) and returns its URI, which the core then checks.
- Bearer, media token, URLs and bodies pass from the page to Kotlin and the
  core in memory, inside the isolated process. Nothing logs, persists or sends
  them off the device. Request admission (`AbemaMetadataRequestAdmission`), the
  CSP and the route purposes are unchanged and still admit each exact URL once,
  in order. What crosses IPC to the main process is unchanged: the normalized
  catalog results.

### Account operations

Since the same decision on #1300 the guest login and the account operations
(`GUEST_ONLY`, `VERIFY_PROFILE`, `VERIFY_DEVICE_AUTHORIZATION`,
`OBSERVE_DEVICE_TOKEN` and `PREPARE_ACCOUNT_VALIDATION`) use the same wrapper. Kotlin drives each step,
the page sends it and the core reads each answer:

- `guest()` sends the guest login, built as before from the unchanged
  application-key helper and the provider's request model. The core's
  `reveal_abema_guest_value` reads the strict flat DTO. `bind(userId, bearer)`
  hands the ID and bearer back to the page, which requires the provider's user
  model to agree before any request carries the bearer.
- Kotlin builds the guest's own profile URL and the page fetches it once. The
  core's `abema_guest_profile_user_id` reads `profile.userId`; it must name the
  guest.
- `challengeBody(clientId)` builds the device-authorization body from the
  provider's model for that matched guest. The core's
  `abema_challenge_body_valid` checks it before `challenge()` sends it. The
  core's `abema_device_challenge_expires_in` and
  `reveal_abema_device_challenge_value` read the challenge.
- `tokenBody(deviceCode, expiresIn)` builds the token request body from the
  provider's model and starts the challenge lifetime. Kotlin checks it with
  `abema_token_body_valid`. Only the observation's `deviceToken()` sends it.
  Its reply names the closed HTTP category and, for a body the page did not
  read (a success, an oversized or invalid UTF-8 body), why. The core's
  `abema_device_token_refusal` reads a refusal body into the closed schema,
  code and reason.
- `complete()` makes the page's last budget, account and challenge-lifetime
  check. Kotlin then builds the account-link challenge or validation context
  from the values the core read, in memory. The page no longer has the
  `accountLink()` and `accountValidation()` projections.

The byte bounds, UTF-8 checks, closed HTTP categories, 45-second budget,
challenge lifetime and closed failure categories are unchanged. A refused
answer ends the operation with the category the page's refusal of it gave:
`GUEST_RESPONSE`, `GUEST_PROFILE_RESPONSE`, `GUEST_CHALLENGE_RESPONSE` or, for
a refused request body, `GUEST_CHALLENGE_POLICY` or `GUEST_TOKEN_POLICY`. The
core's vectors record the page's former readers' answers, and the challenge
URI rule (`abema_challenge_uri_valid`) is current Chromium's URL serialization,
which the page used. Requests, their order, admission and what crosses IPC are
unchanged. The guest's bearer and the challenge pass between the page and
Kotlin in memory only, like the discovery bodies.

## Exact series-page catalog operation

The shared catalog's explicit series-children operation under
[#176](https://github.com/altendky/tachiai/issues/176) uses its own immutable
series/page request in the isolated metadata runtime process. It creates no
device-authorization challenge, opens no browser and adopts no existing-account
grant.

Since [#622](https://github.com/altendky/tachiai/issues/622) the request reads
ABEMA's own series-page content list instead of the series-program list. After
fresh guest setup (or the shared account bearer), a first page makes three
GETs in order: the series structure
(`/v1/contentlist/series/{seriesId}?includes=liveEvent%2Cslot`), the chosen
episode group's sections and that group's contents (20 per page, `desc` for
newest first, otherwise `asc`). A continuation carries season, group and viewing
types and makes only the contents GET. Kotlin knows the group and viewing types
only after the provider replies, so admission accepts the sections and contents
URIs as templates. Each is rebuilt exactly by the request's own builder, and
its group and season IDs must carry the series ID as a prefix and match any
requested season or group. Each URI is admitted once, after the previous GET,
with at most one matching preflight. The CSP adds the series path and the
`/v1/contentlist/episodeGroups/` prefix (that group's path when it is known).

Same-UID IPC binds the exact provider instance and captured route proof to the
parent/page, original deadline, foreground heartbeat and cancellation nonce.
Worker owner checks and confirmed WebView/proxy/backend cleanup precede public
page publication. The operation returns the chosen season, its group IDs and
names, the viewing types and normalized rows. Rows are exact episodes
(type 1) or exact broadcast slots (type 3, the existing slot resource); live
events and unknown types are skipped. Guest fields and raw provider responses
pass to Kotlin and the core in memory and are never logged or persisted
([the fetch wrapper](#fetch-wrapper-and-the-shared-core)). Wrong parents, foreign group or season IDs, ambiguous data
and stale completion refuse rather than choose a different item or route.

Source/fixture checks are distinct from actual fresh-guest and versioned-paging
acceptance. Device checks are separately opt-in and preserve existing records;
no persistent-device operation interrupts pending provider-controlled account
approval. The operation remains independent of existing-account My List and
History access.

## Replay-length operation

ABEMA's content list gives a broadcast its reserved slot span
(`info.duration` = `endAt − startAt`), but the replay ends when the broadcast
actually ended; the real length exists only in the replay manifest
([#665](https://github.com/altendky/tachiai/issues/665#issuecomment-7118944323)).
On 2026-11-24 the user approved fetching each listed finished replay's
manifest, and nothing else, for this purpose
([#672](https://github.com/altendky/tachiai/issues/672)).

`FETCH_REPLAY_LENGTHS` is a separate discovery operation on the same list
service, process and account binding. Its request is one listing page of at
most 20 distinct exact broadcasts (channel and slot IDs) and nothing else. It
reuses catch-up playback's source path: one `GET /v1/media/token` with
playback's fixed client query, then for each slot the existing
`/v1/media/slots/{slotId}?include=payperview` GET and the unchanged provider
playlist selector (module 21470) with that token, which yields the slot's
`playback.dash` manifest with the closed legacy query (`t`, `enc=clear`, `dt`,
`ut`, `ccf=0`, optional `sw=0`). It then reads that manifest alone, without
credentials or headers. No segment, license, region, player or other request
is made. At most five slots are read at a time, no new slot starts after 16 s
and each request has a 7 s limit, so the run ends inside the 45-second
deadline. Slots a run did not start are reported as an unread count (a suffix
of the request); the catalog reads them in up to two more runs.

Only finished broadcasts are read: a slot whose `endAt` has not passed (live,
in progress or upcoming), without `flags.timeshift`, with DRM or with a
selected URL outside the closed form is skipped before its manifest. A static
manifest's `mediaPresentationDuration`, or else the sum of its Period
durations, becomes whole seconds (1 s to 7 days); a dynamic manifest,
declarations or malformed tags refuse. Measured examples: 12240.427 s for the
2026-11-22 幕内 slot and 8853.109 s for day 3. One slot's refusal only omits
that slot; a refused media token ends the run with a closed `REPLAY_*`
category. The operation returns `{channelId, slotId, durationSeconds}` rows
and the unread count. Since
[#1340](https://github.com/altendky/tachiai/issues/1340) the token, slot
answers and manifests pass from the page to Kotlin and the shared core in
memory ([the fetch wrapper](#fetch-wrapper-and-the-shared-core)); they are
never logged or persisted.

Admission is exact and ordered: the media-token URI once (one preflight and
GET), then each requested slot URI once, then that slot's manifest once,
only after its slot GET and only if it passes playback's own
`allowsAbemaSlotSource` policy for that slot (the approved `*-abematv`
CDN family, the slot's path and the closed query). The route purpose
`ABEMA_GUEST_REPLAY_LENGTH` adds `*-abematv.akamaized.net` to the series
hosts. The CSP adds the token and media-slot paths and
`https://*.akamaized.net`; Kotlin admission remains the exact gate.

The picker's Episodes page and the provider screen's Browse episodes run it in
the background, one page of the shown listing's broadcasts at a time, after
the page loads. A page load or leaving the page cancels it, as does any other
catalog request on the provider screen, and the client waits until the
service reports the run finished so the following listing is not refused
during cleanup. Known lengths stay in memory for the app session, shared by
both lists; a broadcast without one keeps its span and is retried only when
the listing is reloaded. Listings persist nothing.

The provider screen also asks for configured broadcasts that have no saved
real length ([#713](https://github.com/altendky/tachiai/issues/713)), after
the shown listing and under the same rules: at most 20 per request, ended by
any other catalog request, and asked once per visit to the screen, or again
after Refresh metadata. A length read for a configured broadcast, or already
known when it is added, is saved with that configured item as whole seconds
only; see
[configured sources](configured-catalog.md#replay-lengths-of-configured-broadcasts).

## Preparation timing

Since [#629](https://github.com/altendky/tachiai/issues/629) each metadata runtime
operation logs closed preparation markers under `TachiaiAbemaPreparation`. A line holds a
fixed phase name, for a bundle phase one fixed bundle slot
(`APPLICATION`, `BOOTSTRAP_SUPPORT`, `LEGACY_SOURCE` or `SOURCE_UTILITIES`), and
the milliseconds since preparation began, as the core's closed line
`BUNDLE_READY asset=APPLICATION elapsedMs=812` (#1330). It holds no identifier, URL, account,
route, request or response detail. The phases, in order, are `OWNER_READ`,
`ACCOUNT_ACQUIRED` (discovery operations only), `ROUTE_LEASED`, per bundle
`BUNDLE_CACHE_HIT` or `BUNDLE_CACHE_MISS`/`BUNDLE_DOWNLOADED`/`BUNDLE_VERIFIED`
then `BUNDLE_READY`, `BUNDLES_READY`, `FILES_PREPARED`, `ROUTE_INSTALLED`,
`WEBVIEW_CREATED`, `PAGE_STARTED`, `PAGE_LOADED` and `FIRST_PROVIDER_REQUEST`.

Bundle preparation reads and downloads the four pinned public chunks in 8 KiB
blocks and checks admission between blocks. Before #629 every check was the
full worker owner check, which decrypts the saved provider-instance and route
records: about 600 protected reads per operation. Now each block checks only
cancellation, the request lease, the deadline and the account lease; the saved
owner is reread at most every 500 ms, before each bundle and before each
download connection. An owner refusal stays terminal for that preparation. The
owner checks after preparation and before every WebView request are unchanged,
as are the pinned identities, size/SHA-256 verification of every cached or
downloaded chunk, the exact request admission, the route purposes and the
45-second deadline.

Measured on `tachiai-dev` (Android 16 emulator, Windscribe Tokyo WireGuard,
saved ABEMA account) opening ABEMA大相撲2026 › Episodes, in milliseconds from
the start of preparation. Cold is a new runtime process after force-stop; warm
reuses it for another episode group. Each bundle cache hit re-verifies the hash.

| Phase | Before, cold | Before, warm | After, cold (4 runs) | After, warm (5 runs) | After, cache miss |
| --- | --- | --- | --- | --- | --- |
| Account acquired | 3,429 | 3,722 | 3,945–4,117 | 3,550–3,754 | 4,069 |
| Route leased | 3,479 | 3,748 | 3,993–4,168 | 3,578–3,783 | 4,116 |
| Bundles ready | 12,232 | 11,705 | 4,107–4,282 | 3,669–3,884 | 10,137 |
| Page loaded | 12,807 | 12,129 | 4,687–4,856 | 4,148–4,364 | 10,797 |
| First provider request | 12,848 | 12,171 | 4,736–4,902 | 4,198–4,413 | 10,842 |

Before the change the bundle phase took 8.0–8.8 s with every bundle a cache
hit; its 592 owner reads took 7.9–8.7 s of that. After the change it takes
90–120 ms with four owner reads. The cache-miss run, with the cache directory temporarily
moved aside, spent about 6 s downloading the four chunks through the route.
After the lease, file preparation, proxy install, WebView creation and page
load take about 0.6–0.8 s together. The original report's about 27 s after the
lease is consistent with slower protected reads under load.

The largest remaining cost is account acquisition before the route lease, about
3.5–4 s: the main process checks the saved account with a profile request
(about 2.2 s) and an email request (about 0.9 s) through its own route lease on
every discovery operation. That check is part of the account binding and is
unchanged here.

## Exact broadcast-slot catalog operation

The exact-slot metadata operation under
[#178](https://github.com/altendky/tachiai/issues/178) uses immutable selected
channel/slot identity and a separate closed route purpose. Fresh guest setup
precedes one reviewed media-slot GET with `include=payperview` and at most one
matching authorization preflight. It does not create an account challenge,
open a browser, use an existing account or execute playback/licensing.

Slot-specific same-UID messages reuse the existing metadata service's
Binder death, nonce, foreground pulse, cancellation and cleanup machinery;
they cannot be mistaken for episode messages. The original operation deadline
and captured instance/route proof apply throughout. Protected owner reads stay
on workers and are bracketed by cheap lifecycle checks before publication.

The operation returns the original exact resource and validated provider
title, after confirmed cleanup. Availability remains UNKNOWN and schedule
is omitted. Wrong channel/slot, ambiguous data, refusal or late completion
cannot publish another resource. Source fixtures are distinct from actual
guest acceptance; separately opted-in device checks must preserve existing
records and must not interrupt pending provider-controlled approval.

## Public Schedule catalog operation

The public Schedule slice under #100/#101 makes one fresh guest setup and one
canonical `GET https://api.p-c3-e.abema-tv.com/v1/timetable/dataSet`, independent
of existing-account connection, My List and History. It reuses the series list
service/client and the existing isolated process/coordinator through a closed
FETCH_SCHEDULE mode and distinct typed messages. Caller-supplied URLs, division,
pagination, account grant and resource arguments are not accepted.

One optional authorization preflight and one exact GET are admitted only after
the guest request. CSP and native admission refuse other catalog/account/media
paths. Original nonce, instance/route proof, deadline, foreground heartbeat and
worker owner checks apply through confirmed WebView/proxy/backend cleanup.
The operation then returns a strictly normalized public snapshot. The guest
bearer, raw response and unrelated source fields are discarded after use and
never logged or persisted.

The reused preparation now retains its actual route until one claimed close
has a successful receipt; a concurrent or failed close cannot report confirmed
cleanup, including on System. A late route producer after the cleanup seal uses
that same receipt. Public bundle HTTP retains its actual connection and body
through a held or failed close; a single disconnect claim distinguishes pending,
failed and confirmed cleanup. Failed routed responses remain in their route's
owned set until disconnect succeeds. Preparation also checks the download's
receipt before confirming cleanup. These corrections close an existing retention gap
on the runtime path Schedule reuses; central poisoning and cleanup budgets
continue to prevent publication or replacement after uncertainty.

Schedule-specific raw limits are local admission bounds: 16 MiB, depth 24,
600,000 values and 40,000 items per array; these are implementation ceilings.
One real answer, measured on 2026-12-18 through
the `tachiai-dev` emulator (API 36, windscribe Tokyo route, saved account),
was 7,644,990 bytes with 174,218 values, nesting 4 below the root, 6,532 slots,
59 channels and 15 available dates
([#1822](https://github.com/altendky/tachiai/issues/1822)). On 2026-12-26 the
answer through the iPhone (iOS 26, Windscribe Tokyo route, saved account) was
8,617,030 bytes, past the earlier 8 MiB ceiling, so Schedule and every
channel's Browse programs failed with `GUEST_SCHEDULE_RESPONSE`; the ceilings
were doubled, about twice that answer
([#1981](https://github.com/altendky/tachiai/issues/1981)). Slots,
channels and `yyyyMMdd` available-date arrays require strict types, unique IDs
and unambiguous JSON. A slot whose string title cannot be shown (blank, over
160 units, or holding a control or format character) is left out, since one
such title, a U+200B in that measured answer, otherwise refused every channel's
schedule (#1822). At most 501 exact BROADCAST identities/titles are retained,
with explicit prefix truncation and a 256 KiB normalized IPC ceiling. UNKNOWN
availability and omitted timestamps avoid treating schedule membership as live
playback, regional availability or entitlement. See
[the catalog boundary](abema-catalog-access.md#public-schedule-snapshot).

Fixtures are distinct from actual guest compatibility. The read-only device
fixture defaults to skipping and requires `tachiaiReadOnlyAbemaSchedule=true`
on verified tachiai-dev. It bypasses account capability probes, makes one public
query and verifies owner/protected records unchanged; no build or provider
observation is implied by its source.

## Optional guest profile binding

### Private challenge-free account validation

The My List binding uses a separate PREPARE_ACCOUNT_VALIDATION purpose when
revalidating an existing protected grant. It creates one fresh guest and reads
only that matching guest's profile through the existing closed profile route.
It creates no authorization challenge, polls no token and opens no approval
page. Kotlin keeps only the two bounded private guest fields the core read
([account operations](#account-operations)); the original native 45-second
deadline remains authoritative.

The mode-specific same-UID account IPC returns the memory-only context only
after confirmed WebView/proxy/backend cleanup and final worker ownership,
foreground and deadline checks. Old account-link and public metadata wire
formats remain separate. Main callbacks use cheap lifecycle checks; protected
owner reads run on workers or WebView background interception. The consumer
still must independently check intended-account profile identity and actual
collection access; this preparation establishes neither of
those by itself.

### Guest-only profile observation

Static inspection of the pinned unchanged
[first-party 5206 asset](https://abema.tv/assets/compat/3850f3e68c3aa3c0.5206.js)
(SHA-256 `d342d230d1f24a90a576597b673990a412a94bb5465cfa9b7567a9dc04e85b81`)
identified the configured API origin in module 74284, the profile GET in module
67578, nested wire identity `profile.userId` in module 33673 and profile-derived
future client identity in module 50093. The mapped profile has no verified
guest-versus-registered flag. This is static first-party implementation evidence,
not a documented external account API or proof of intended-account consent.

Profile mode reads that unchanged configuration module, requires exact origin
`https://api.p-c3-e.abema-tv.com`, and makes one
`GET /v1/users/{freshGuestId}` with the fresh guest bearer before teardown. The
separate route purpose admits only `abema.tv` and that profile host. Owned request
policy admits the original assets/guest POST plus a normalized bounded identity
path, one GET and at most one preceding CORS OPTIONS for that same path. OPTIONS
requires the owned origin, requested GET method and only the authorization
request header. Cached preflight can omit OPTIONS. Guest-only policy/CSP remains
unchanged; challenge, renewal, collection, media and legacy API origins remain
refused. No automatic retry or cookie-bearing fallback is implemented.

The profile request uses CORS, omitted credentials, no-store and redirect refusal,
with a 15-second fetch budget inside the original 45-second attempt budget. Its
body is limited to 64 KiB, strict UTF-8, 16 nesting levels, 4,096 JSON nodes and
1,000 items per array. Duplicate keys, including escaped spellings, malformed or
missing identities, trailing content and mismatched `profile.userId` refuse
verification. Parsing projects only the matched bounded identity; names,
images, subscriptions and profile body are not adopted into session/UI state.
The matched guest ID is retained only as a prospective client binding, in the
page and in Kotlin's memory. Since #1300 the core reads the profile
(`abema_guest_profile_user_id`, which like the page's former reader accepts an
escaped unpaired surrogate elsewhere in the body).

The fixed **GUEST_PROFILE_BOUND** result is published after the existing worker
owner reread and confirmed runtime destruction/route cleanup. Stop, background,
deadline, stale callbacks and poisoned-cleanup behavior apply equally to both
operations. Native diagnostics expose fixed failure categories only, including
profile HTTP/response/timeout refusal. No provider account grant is persisted,
Connected status published or account-backed capability enabled. Successful
teardown discards all transient guest/profile references.

## Optional device-authorization challenge verification

The same retained first-party 5206 asset supplies the device-authorization
endpoint in module 24968, the unchanged request DTO in module 2953 and the
profile-derived client identity used by QR controller module 22590. The wire
request is JSON containing only `client_id`. The provider's shared driver
attaches the current bearer but also performs retry/recovery and reads refusal
bodies; this one-shot operation uses Tachiai's bounded fetch and the unchanged
pure DTO instead of that driver. These are static first-party findings, not an
official third-party API or proof of cookie-free acceptance.

`VERIFY_DEVICE_AUTHORIZATION` first prepares one fresh guest, then makes the
profile GET and verifies `profile.userId` agrees with that guest. Only after
agreement does it serialize the bound client identity and make one
`POST https://abema.tv/api/auth/oauth/device/authorization`, with the fresh guest
bearer and JSON Accept/Content-Type headers. Its distinct
`ABEMA_GUEST_DEVICE_AUTHORIZATION` route purpose admits only the already reviewed
`abema.tv` and modern profile host. The owned policy and CSP add only the exact
challenge POST after the guest POST and one profile GET, with at most one
matching profile preflight. Existing purposes remain unchanged. Cookie, cache,
redirect, retry and renewal handling remain refused; the token-polling endpoint
is not admitted.

The challenge response is limited to 64 KiB and strict UTF-8/JSON validation,
including escaped duplicate keys and unpaired surrogates. It must be a flat
object with exactly `device_code`, `user_code`, `verification_uri`,
`verification_uri_complete` and `expires_in`. Codes must be bounded nonempty
visible ASCII without controls: at most 2,048 characters for the device code
and 64 for the user code. No guessed provider code format is imposed. Expiry must
be a positive integer of at most 3,600 seconds. Both URIs must be at most 2,048
visible ASCII characters and canonical HTTPS `abema.tv` destinations without
credentials, explicit ports,
fragments, controls or malformed encodings. Neither URI is fetched, launched or
exported. The 200-only success status, expiry ceiling and destination restriction
are conservative local acceptance rules: actual provider status, lifetime and
destination schema remain runtime checks rather than verified navigation rules.
Since #1300 the core reads the challenge. Its destination rule
(`abema_challenge_uri_valid`) reproduces the page's former check, that
Chromium's URL serialization leaves the URI unchanged, as current Chromium
gives it; older WebViews that serialized some escapes differently no longer
decide it.

Each fetch retains its 15-second limit. The original 45-second monotonic
operation deadline also guards the challenge sequence; challenge expiry never
extends that deadline. After the core reads the challenge, its fields and the
guest/profile references are discarded, never logged or persisted. The
operation reports fixed **CHALLENGE_VALIDATED_AND_DISCARDED**, after the native
owner reread and confirmed destruction/route cleanup. Strings cannot be reliably wiped from the heap. Cancellation, owner or
foreground loss, expired completion and uncertain cleanup prevent success;
existing poisoned-process retention applies.

No challenge export API, browser launch, token polling, account adoption,
protected grant persistence, Connected state, collection/history capability or
playback/license handling is added. The episode service and its public-metadata
IPC retain their existing contract. Intended-account approval, verified polling
errors, account profile agreement and expiry/revocation/renewal remain
[#103](https://github.com/altendky/tachiai/issues/103).

Verification on 2026-10-11 passed 1,948 JVM tests, 35 direct JavaScript fixtures,
lint and release isolation. Eight selected Android fixtures passed in the
isolated guest process with networking blocked, including the actual owned
challenge JavaScript and existing metadata IPC. The temporary instrumentation
process override was removed, and the ordinary test APK was rebuilt, verified
and restored before the real request. Both APKs match the shared debug signing
identity.

One explicit challenge attempt on persistent `tachiai-dev` (`emulator-5580`),
Android 16/API 36, Google APIs x86-64 and WebView 133.0.6943.137 completed through
the selected saved connection in 8.255 seconds. Its fixed outcome was
**CHALLENGE_VALIDATED_AND_DISCARDED**, published after confirmed cleanup; native
controls were re-enabled. This establishes one accepted HTTP 200 response
matching the locally bounded five-field/code/URI/expiry shape. The egress region
was not independently remeasured. The account state remained a transient fresh
guest; no existing account was linked, and no media or license request occurred.
No private code, returned URI or exact provider expiry was exported, recorded or
navigated. Encrypted saved configuration and grant records remained
byte-for-byte unchanged; the normal app entry was restored afterward.

This observation does not establish account approval, polling, returned-account
identity, expiry/revocation/renewal or cross-device behavior. Those remain in
[#103](https://github.com/altendky/tachiai/issues/103).

## Optional pre-approval device-token observation

The separate **Observe one device-token response** action prepares a fresh guest,
verifies its matching server profile and obtains one strictly validated challenge.
Only this operation sends the private device code; the page holds the token
request body and challenge lifetime until the request ends. It uses the unchanged pure token
DTO in module 2953 of the pinned 5206 asset, as invoked by first-party QR
controller module 22590. The original guest bearer, profile-bound client ID,
device code, device-code grant type and numeric WEB device type must agree in
both the DTO and independently checked serialized four-field JSON body.

Its distinct `ABEMA_GUEST_DEVICE_TOKEN_OBSERVATION` route purpose and owned
policy admit the existing guest/profile/challenge sequence followed by exactly
one `POST https://abema.tv/api/auth/oauth/device/token`. Existing guest, challenge,
metadata and playback purposes remain unchanged. The token fetch has a
15-second limit within the original 45-second monotonic operation deadline.
Admission also checks a conservative challenge deadline measured from challenge
request dispatch. Cookies, cache, redirects, repeats, recovery and renewal remain
refused. No returned verification URI or approval page is opened.

A separate refusal reader bounds bytes to 64 KiB and uses strict UTF-8; since #1300
the core's `abema_device_token_refusal` reads the body with its bounded
duplicate-free JSON parser. It recognizes only flat subsets
of `code`, `message` and `reason` with reviewed types. Message contents are
discarded. A predefined field-set category and exact numeric or symbolic
code/reason vocabulary can survive; unknown fields, wrong types, unknown values,
malformed or oversized bodies produce fixed categories. Numeric strings are not
coerced. The vocabulary comes from access-token recovery module 22246; it does
not by itself establish device-token pending or terminal semantics. HTTP status
is categorized independently, and HTTP 400 never implies approval pending.
Unexpected 2xx responses are aborted without touching their body, parsing a
grant or adopting account state.

Native code independently validates the HTTP category, schema, code and reason
against finite allowlists and operation-specific combinations. Only the joined
closed category can reach UI/logs, after matching-owner, foreground and
deadline checks and confirmed runtime/route cleanup. No private identity, code,
URI, token, provider message or raw response is logged, persisted or shown. The original challenge-and-discard
operation and catalog metadata IPC retain their contracts. String references
are released on teardown; complete heap wiping is not claimed.

No polling loop, saved grant, Connected status, account collection/history,
playback or license handling is added. Verification on 2026-10-11 passed 2,005 JVM
tests in 239 reports, 46 direct JavaScript checks, lint, release isolation,
instrumentation compilation and both signed APK assemblies. Ten selected
synthetic guest/metadata Android fixtures passed with networking blocked,
including token refusal and unexpected-success body avoidance. The temporary
guest-process instrumentation override was removed; the ordinary test APK was
rebuilt, verified and restored before actual acceptance. Both APKs match the
shared debug signing identity.

One explicit pre-approval attempt on persistent `tachiai-dev` (`emulator-5580`),
Android 16/API 36, Google APIs x86-64, WebView 133.0.6943.137 completed through
the selected saved connection in 10.795 seconds. Its fixed outcome was
**TOKEN_OBSERVATION_HTTP_400_FLAT_CODE_MESSAGE_CODE_AUTHORIZATION_PENDING_REASON_ABSENT**,
published after confirmed cleanup; controls were re-enabled. This establishes
one visible HTTP 400 with a strictly typed flat code/message response whose code
matched the reviewed authorization-pending vocabulary and whose reason field
was absent. Provider message text and private fields were discarded. No approval
page was opened, account grant adopted, media/license requested or saved record
changed. The account context remained a fresh transient guest; egress region
was not independently remeasured. Normal app entry was restored afterward.

The host OOM killer terminated the previous emulator before deployment; after
the build completed, normal startup of the same persistent AVD succeeded and
encrypted records still matched the earlier baseline. Memory growth remains
the independent investigation [#166](https://github.com/altendky/tachiai/issues/166),
not a claimed provider failure. The bounded successful observation does not
qualify denied/expired/revoked responses, account approval or durable session
lifetime. Those remain [#103](https://github.com/altendky/tachiai/issues/103).

## Debug trial of device sign-in

**Try ABEMA device sign-in** on the same debug screen is a trial for
[#196](https://github.com/altendky/tachiai/issues/196) and
[#1989](https://github.com/altendky/tachiai/issues/1989): the user approves one
temporary guest with their own ABEMA account, and the screen shows what came
back in closed words. The product's email sign-in is unchanged.

Three runs on 2026-12-26, approved in ABEMA's phone app (its "account sharing"),
are recorded in [#1989](https://github.com/altendky/tachiai/issues/1989):

- **The grant:** `access_token`, `token_type` and `user_id`, with no refresh token
  and no `expires_in`. The bearer names the guest's device and lasts under a day.
- **The account check:** an account with a registered email passes it, the same
  kind of account as the email sign-in's.
- **Renewal:** the approved answer sets one `user_session` cookie (`HttpOnly`,
  `Secure`, `SameSite=Strict`, `Path=/`, with an expiry). One renewal as ABEMA's
  web client sends it returned a new bearer for the same account and device, and
  set `user_session` again.

The isolated runtime's `PREPARE_ACCOUNT_LINK` operation prepares a fresh guest,
verifies its profile and requests one challenge, without a token request. Since
the TV sign-in every build allows the operation for a captured owner; the trial
screen still exists only in the debug source set. After the runtime's confirmed teardown the screen shows
the user code, a QR code of the complete verification link and a button that
opens the link in the device's browser. Nothing opens by itself, and the link is
limited to `https://abema.tv`. The browser does not use the provider's saved
route, so the screen first says that it probably needs its own Japan connection.

`AbemaDeviceLinkTrial` then sends the token request through the instance's saved
route with the account transport. The shared core sets the pace and reads the
answers (`abema_device_link_next`, `abema_device_link_answer`): every 5 seconds,
because ABEMA's challenge states no interval, until ABEMA approves or refuses,
the challenge expires, three requests in a row get no usable answer or the user
stops. No request starts while the screen is in the background or after the
saved route changed. If the email sign-in would accept the returned bearer, the
trial makes one read, the account's email registration that the account check
uses.

After that read the trial tries one renewal as ABEMA's web client does it:
`POST https://abema.tv/api/auth/accessToken` with the bearer's device ID
(`abema_device_link_renewal_body`), the cookies the approved answer set that
apply to that path (`reveal_abema_device_link_cookie_header`) and no bearer. The
account transport returns `Set-Cookie` headers only for the device-token,
renewal and one-time password sign-in requests and keeps them in memory; the
user agreed to this for the trial on 2026-12-26.

The screen then shows the outcome, which known fields were present, a coarse
lifetime, whether a refresh credential came back and the account check's result.
It also shows the names and attributes of the cookies set, never their values
(`abema_device_link_cookies`), whether the bearer names the guest's device, and
what the renewal returned (`abema_device_link_renewal`). The trial opens no
account storage and saves nothing. The code, link, grant and cookies are dropped
and never logged; complete heap wiping is not claimed. It sends no
logout, so whether ABEMA keeps a device or session entry is unknown.

## Debug trial of ID and one-time password sign-in

**Try ABEMA ID and one-time password sign-in** on the same debug screen is the
first step of [#2040](https://github.com/altendky/tachiai/issues/2040)
([decision](https://github.com/altendky/tachiai/issues/2040#issuecomment-8284575775)).
On a phone or computer signed in to ABEMA, the user opens Account management
(アカウント管理) → Issue one-time password (ワンタイムパスワード発行) and sets 6 to 10
letters and digits, which work once, for 10 minutes. The trial then signs one
temporary guest in with the account's ID and that password and shows what came
back in closed words. It answers what the decision leaves open: whether a client
without ABEMA's web cookies can sign in with the guest's bearer alone, what the
answer holds, which cookie it sets and whether a TV's device session can renew
it. The product's sign-in is unchanged.

The request comes from a static reading of ABEMA's web app (build
`v26.1210.0`): `POST https://abema.tv/api/auth/login/oneTimePassword` with the
guest's bearer and the JSON body `login_target_user_id`, `one_time_password`
and `device_type` 3, the web client's number, which the device token's body
also sends. The web app reads a 404 as a wrong ID or password, a 409 as the
account already signed in and a 412 as a password already used. Which status an
expired password gets is unknown.

The screen shows two fields, **ABEMA ID** and **One-time password** (masked,
excluded from autofill and keyboard learning), then **Sign in** or **Cancel**.
The shared core checks their shape first (`abema_one_time_sign_in_field_valid`);
nothing is sent otherwise. **Sign in** clears both fields and starts the isolated
runtime's existing `PREPARE_ACCOUNT_VALIDATION` operation, which prepares a fresh
guest and verifies its profile without a device challenge. After the runtime's
confirmed teardown, `AbemaOneTimePasswordTrial` sends the sign-in once through
the instance's saved route with the account transport
(`reveal_abema_one_time_password_login_body`); it never sends it again by
itself. **Stop** ends it, and no request starts after the saved route changed.

The core reads the answer (`abema_one_time_sign_in_answer`): its status class,
a refusal body's closed words, and for a 200 which known fields are present
(`access_token`, `token_type`, `refresh_token`, `user_id`, `expires_in`), how
many others, a coarse lifetime and whether the bearer names the account rather
than the guest. The screen also shows whether that bearer names the guest's
device (`abema_device_link_same_device`), whether the TV's QR sign-in would keep
the grant (`abema_device_grant_check`), and the names and attributes of the
cookies the answer set, never their values (`abema_session_answer_cookies`).
A cookie without its own `Path` defaults to `/api/auth/login`, which does not
reach the renewal. If a `user_session` cookie reaches
`/api/auth/accessToken` (`reveal_abema_device_session_cookie` with
`AbemaDeviceSessionAnswer::OneTimePassword`), the trial renews once as a TV's
device session does: the bearer's device ID and that cookie, no bearer
(`abema_device_link_renewal_body`), and shows what came back
(`abema_device_link_renewal`). The account transport returns the sign-in's
`Set-Cookie` headers only in memory, as for the device token.

The trial opens no account storage and saves nothing. The ID, password, grant,
refresh token and cookies are dropped, never logged or shown; complete heap
wiping is not claimed. It sends no logout. To launch it on the verified
`tachiai-dev` TV emulator:

```text
adb -s <verified-tachiai-dev-serial> shell am start -n net.fstab.tachiai/.feature.diagnostic.AbemaGuestBootstrapActivity
```

With the remote, select the saved ABEMA provider, choose **Try ABEMA ID and
one-time password sign-in**, enter both fields with the on-screen keyboard and
choose **Sign in**. Record only the report's closed words.

### Trial run — 2027-01-01

One run on the `tachiai-tv-dev` Android TV emulator (debug build of
9c84207c), through the saved Windscribe Tokyo WireGuard route. The owner
issued the one-time password in ABEMA's phone app.

- **Sign-in.** HTTP 200 (`SIGNED_IN`) with `access_token` and `user_id` only:
  no `token_type`, `refresh_token`, `expires_in` or other fields. The bearer
  names the account rather than the guest, lives under a day and names a
  playback device: the trial guest's device. The TV sign-in's grant check
  (`abema_device_grant_check`) accepted it unchanged.
- **Cookie.** The answer set `user_session` with `HttpOnly`, `Secure`,
  `SameSite=Strict`, `Path=/` and an expiry, so it reaches the renewal.
- **Renewal.** HTTP 200: a new bearer for the same account and device,
  different from the first, lifetime under a day, no other fields. It set
  `user_session` again with the same attributes.
- **Limits.** The grant and cookies were discarded, and nothing was saved.
  So a guest's bearer alone, without ABEMA's web cookies, is enough, and the
  answer fits the QR sign-in's device session (bearer, device ID and
  `user_session` cookie) as it stands.

An earlier attempt the same day ended before sending anything: guest
preparation failed with `TLS_REFUSED` while the emulator's clock, resumed from
its Quick Boot snapshot, was five days behind. A cold boot
(`android-dev-device.py --device tv start --cold-boot`) set the clock, and
preparation then succeeded. Not yet observed: which status an expired or
reused password gets.

## TV sign-in by QR code

On Android TV the ABEMA account section signs in by ABEMA's QR code first and
ABEMA's email page second ([#1989](https://github.com/altendky/tachiai/issues/1989); UX-052 in the
[UX variation register](ux-variations.md)). Phones and tablets keep the email
page only. Apple TV has no web view for the email page, so it signs in by QR
code alone ([#2039](https://github.com/altendky/tachiai/issues/2039)). The
shared core's `abema_sign_in_methods` and `abema_sign_in_choices` pick the
buttons and menu items from whether the device is a TV and has a web view.

**Sign in with QR code** asks the isolated runtime, over the same-UID bootstrap
service (`AbemaAccountBootstrapIpc`'s `DEVICE_LINK` operation), for a fresh
guest's challenge: the same `PREPARE_ACCOUNT_LINK` operation as the trial, now
allowed in every build for a captured owner. The runtime answers with the guest
ID and bearer, the token request body, the user code, the complete verification
link and its lifetime, kept in memory only. The screen shows a QR code of the
link, only when the shared core's `abema_verification_uri_valid` accepts it,
the user code, a short instruction, progress and Cancel. Nothing opens the link
on the TV; the user approves the sign-in in ABEMA's phone app.

`requestAbemaDeviceSignIn` (`AbemaDeviceSignIn.kt`) then runs on its own thread,
off the account worker, with the shared core's `abema_device_sign_in_apply`
deciding each step: `POST https://abema.tv/api/auth/oauth/device/token` through
the saved route every 5 seconds within the challenge's lifetime, a 429 or 5xx
answer or an unreached request repeated for up to 30 seconds, a pause while
Tachiai is in the background, and an end on expiry, refusal or Cancel. An
approved answer must pass `abema_device_sign_in_grant_check`: not the guest's
account, an expiry ahead, the guest bearer's device, and a `user_session`
cookie that reaches the renewal. Without that cookie nothing is saved. The
account then passes the email sign-in's checks (the profile names the account
and not the guest, and an email is registered); an inconclusive answer does not
verify it. The grant is saved through the ordinary replacement path with the
bearer's device ID and the cookie
(`AbemaAccountGrantStore.replaceDeviceSnapshot`), and later
[renews with that device session](#renewal-with-a-tvs-device-session).

Leaving the foreground pauses the sign-in; Cancel, Forget, another sign-in or
closing the section ends it. The challenge, code, link, grant, device ID and
cookie are never logged; only the saved account keeps the grant, device ID and
cookie, in protected storage.

The Apple host has the same sign-in for Apple TV
([#2039](https://github.com/altendky/tachiai/issues/2039)):
`AbemaAccountModel.connectDevice` starts it and publishes its progress and
activation (`deviceSignIn`) for the provider page's ABEMA account section
(`AbemaAccountSection.swift`), which shows them as Android TV's does. The
iPhone keeps ABEMA's email page only.
tvOS has no WebKit, so `AbemaGuests.deviceLink` runs the same
`PREPARE_ACCOUNT_LINK` operation of `metadata-runtime.js` on its own page in
the core's QuickJS, over the instance's route: a fresh guest reads its own
profile, which must name it; ABEMA's model builds the device-authorization
body, which `abema_challenge_body_valid` checks before the page sends it; the
core reads the challenge; and ABEMA's model builds the token request body,
which `abema_token_body_valid` checks. The page then ends. Each request is
admitted by `abema_metadata_admit` before the page may send it.
`requestAbemaDeviceSignIn` (`AbemaDeviceSignIn.swift`) then follows the core's
`abema_device_sign_in_apply` in the app's process, as Android's does: it polls
with `RoutedAbemaAccount.post` on the instance's route, checks the approved
answer with `abema_device_sign_in_grant_check` and the account with the email
sign-in's checks, and the model saves it with its device session
(`abema_grant_replace_device`). Foundation joins an answer's repeated
`Set-Cookie` headers into one value; the core's `reveal_abema_set_cookie_headers`
splits it at each comma that starts another cookie before the core reads the
cookie. Leaving the account section's screen pauses the sign-in and stops the
poll in flight. The section draws the QR code with CoreImage only for a link
that `abema_verification_uri_valid` accepts; otherwise it says the QR code is
unavailable and shows the code alone.

## TV sign-in by ID and one-time password

On both TVs the ABEMA account section also signs in with the account's ABEMA
ID and a one-time password ([#2040](https://github.com/altendky/tachiai/issues/2040),
[decision](https://github.com/altendky/tachiai/issues/2040#issuecomment-8284575775);
UX-052 in the [UX variation register](ux-variations.md)), after the QR code
and, on Android TV, before the email page. Phones and tablets keep the email
page only. The shared core's `abema_sign_in_methods` and
`abema_sign_in_choices` offer it where the host has it (their
`one_time_password` input).

**Sign in with ID and one-time password** opens a dialog with the core's lines
(`abema_one_time_sign_in_text`): on a phone or computer signed in to ABEMA, the
user opens Account management (アカウント管理) → Issue one-time password
(ワンタイムパスワード発行) and sets 6 to 10 letters and digits, which work once,
for 10 minutes, then enters the ID shown there and that password. **Sign in**
waits until the core accepts both fields' shapes
(`abema_one_time_sign_in_field_valid`). The fields live only in the dialog: no
saved state, masked password, no autofill and no keyboard learning.

`AbemaAccountConnectionController.connectOneTime` then runs
`requestAbemaOneTimeSignIn` (`AbemaOneTimeSignIn.kt`) on the TV sign-in's thread.
It asks the isolated runtime, over the same-UID bootstrap service
(`AbemaAccountBootstrapIpc`'s `VALIDATION` operation, the
`PREPARE_ACCOUNT_VALIDATION` the trial used), for a fresh guest, and sends
`POST https://abema.tv/api/auth/login/oneTimePassword` once through the saved
route with the guest's bearer (`reveal_abema_one_time_password_login_body`).
It is never sent again by itself: the password works once, so a lost answer
may have spent it, and the failure asks for a new one. The core reads the
answer (`abema_one_time_sign_in_check`): a 200 must pass the QR sign-in's grant
check (not the guest's account, an expiry ahead, the guest bearer's device) and
set a `user_session` cookie that reaches the renewal; a 404, 409 or 412 is
ABEMA's refusal (wrong ID or password, account already signed in, password
already used); a 429 or 5xx is temporary; anything else is refused. The account
then passes the QR sign-in's checks (the profile names the account and not the
guest, and an email is registered) and is saved, exactly as the QR sign-in's,
with the bearer's device ID and the cookie
(`AbemaAccountGrantStore.replaceDeviceSnapshot`), and
[renews with that device session](#renewal-with-a-tvs-device-session).

The progress line below the status (`abema_one_time_sign_in_progress_text`)
says when it signs in, checks the account, connects or fails; Cancel, Forget,
another sign-in or closing the section ends it, and leaving the foreground
cancels a request in flight. The ID and password are dropped once sent and
never logged or saved; the grant, device ID and cookie are kept only by the
saved account, in protected storage. Which status an expired password gets is
still unknown; anything but the three refusals fails as the QR sign-in's do.

Apple TV's `AbemaAccountModel.connectOneTime` runs the same steps in
`requestAbemaOneTimeSignIn` (`AbemaOneTimeSignIn.swift`): `AbemaGuests.signInGuest`
prepares the fresh guest with the same `PREPARE_ACCOUNT_VALIDATION` operation
in the core's QuickJS page, the sign-in is sent once through the instance's
route (`RoutedAbemaAccount.post`), the same core functions read the answer and
check the account, and the account is saved with its device session as Apple
TV's QR sign-in's is.

## Renewal with a TV's device session

A saved grant with a device session (a TV's QR sign-in,
[#1989](https://github.com/altendky/tachiai/issues/1989), or its ID and
one-time password sign-in, [#2040](https://github.com/altendky/tachiai/issues/2040))
renews without a browser. Only the [TV sign-in by QR code](#tv-sign-in-by-qr-code)
and the [TV sign-in by ID and one-time password](#tv-sign-in-by-id-and-one-time-password)
save such a grant. Android's readiness picks the operation by the
shared core's `abema_renewal_method`: `AbemaDeviceRenewalOperation` for a
device session, the approval-browser `AbemaAccountRenewalOperation` otherwise.
The device path starts neither the browser process nor the renewal hold job;
`AbemaAccountConnectionController.renewEmail` refuses such a grant.

`AbemaDeviceRenewalOperation` keeps the browser renewal's owner, scope, clock,
deadline, cancellation and cleanup gates, and its triggers (readiness, the
timer, the job) and schedule (`abema_renewal_policy`). It makes one request on
the instance's route with the account transport: `POST
https://abema.tv/api/auth/accessToken` with `reveal_abema_device_renewal_body`,
the saved `user_session` cookie and no bearer. The shared core reads the answer
(`abema_device_renewal_answer`) and the newest cookie
(`reveal_abema_device_session_cookie`):

- **Renewed:** the new bearer and newest cookie are saved at once
  (`abema_grant_replace_device`), as long as the bearer extends the saved one.
  The profile and email checks then run on the saved record. A check that ABEMA
  refused the bearer for the account restores the previous record
  (`abema_device_renewal_undone`); an inconclusive check, a failed request or a
  cancellation keeps it and ends as a temporary failure or a cancellation.
- **Renewed, but the answer deleted the cookie:** signed out
  (`abema_device_renewal_session`). Nothing is saved, and the user signs in
  again.
- **Signed out (any 401):** the user signs in again
  (`abema_renewal_candidate_verdict`'s `DeviceAnswer`).
- **Temporary (429, 5xx or an unread body):** a temporary failure. The
  foreground loop retries it, and the job's ledger retries it as it does a
  route failure (`abema_device_renewal_retryable`).
- **Refused:** a temporary failure. The foreground loop retries it like any
  temporary failure; the job's ledger does not.

The Apple host's `AbemaRenewals`
([#2039](https://github.com/altendky/tachiai/issues/2039)) picks the device
path by the same `abema_renewal_method` and follows the same steps with
`RoutedAbemaAccount.post`, within the browser renewal's triggers, deadline and
gates. It needs no page, so Apple TV renews without WebKit; a grant without a
device session keeps the iPhone's hidden account page. A renewal kept without
its checks stays saved and is planned for, and the account section shows it
once it reads the account again.

Whether a renewal invalidates the previous cookie and how long a cookie lasts
are not yet measured. The boundary is in
[security and privacy](security-and-privacy.md#abema-tv-session-cookie--2026-12-26).

## Optional exact episode verification

Module 74284 of the same pinned first-party asset supplies the coherent current
API origin. Static DTO module 91060 supplies raw program `id` and nested
`episode.title`. A separately verified coherent current public revision, distinct
from the pinned guest chunks, establishes an actual bearer-authenticated program
caller at the same API origin. Its module 62073 allows an omitted division query;
the primary episode gateway additionally supplies provider-derived division and
`include=tvod`. Neither static path establishes current guest access or entitlement.

The current entry is
[9298](https://abema.tv/assets/compat/4ad4fadda744ab29.9298.js), SHA-256
`34207e8d8ff54721927e7dc93edcdfa20c2af99e50c66c8ad5defe5e8e0f03e5`.
Its coherent terminal chunks are
[417](https://abema.tv/assets/compat/5c2204aa07c3f44b.417.bundle.js), SHA-256
`dcd0df95575f3059425e44f43ac4983a9c5c425667608fce93af9d8a631e37f2`, and
[9361](https://abema.tv/assets/compat/de87d72968864070.9361.bundle.js), SHA-256
`3458c695f85106b211f3d23d8554a2442f2e968ced0d0d427d5d751a8602a0fd`.
The observed cross-origin CORS transport uses the active bearer and defaults to
same-origin credentials, which exclude browser cookies for this API. No extra
application-signature/client-ID header or registered-account-only guard was
found in these callers. The provider wrapper can renew after 401 and retry once;
that behavior is excluded from this one-shot operation. Current chunk hashes
are not mixed into the older pinned guest runtime.

`VERIFY_EPISODE` requires that unchanged configuration module's exact modern
origin before preparing the guest. It then makes one cookie-free, no-store,
redirect-refusing CORS GET to
`https://api.p-c3-e.abema-tv.com/v1/video/programs/394-72_s10_p8529`, using the fresh
guest bearer. The distinct `ABEMA_GUEST_EPISODE` route purpose permits only
`abema.tv` for guest/assets and the modern API host. Its owned request policy and
CSP admit only the original document/assets, one guest POST and that exact
episode GET, with at most one preceding same-path OPTIONS under the same strict
preflight rules. No profile, second episode, fallback, retry or renewal request
is admitted. Guest-only/profile purposes remain unchanged.

The episode fetch has its own 15-second limit within the original 45-second
attempt. Its streamed body is limited to 512 KiB, strict UTF-8, 16 nesting levels,
4,096 JSON nodes and 1,000 array items. The shared strict JSON reader preserves
the original profile's 64 KiB bound and validation behavior. Episode validation
rejects duplicate or escaped-duplicate keys anywhere, malformed/trailing JSON,
unpaired surrogates in any string, a mismatched raw `id`, and a missing/unsafe
nested title. The title must be trimmed, 1–160 UTF-16 code units and free of Unicode
control/format characters. Since #1300 the core's `abema_program_metadata` reads it
from the body Kotlin received, and since #1990 also the listed length
`info.duration`; source URLs, status, terms and other values are
discarded without being fetched or interpreted as availability, entitlement or
playability.

The operation reports fixed **EXACT_EPISODE_METADATA**, after the worker owner
reread and confirmed destruction/route cleanup. No identity/title projection API
is exposed. Episode failures distinguish observed HTTP 401/403/404/410/429 and
closed 3xx/4xx/5xx/other ranges from fetch/transport/CORS rejection with no visible
response (`EPISODE_TRANSPORT`), an observed redirected success response,
invalid status/body/metadata and timeout. Only integer HTTP 100–599 values are
classified; arbitrary numeric status, error bodies and exception text are never
exported. Redirect-refusing fetch can itself reject into the transport category;
that category does not identify a particular network or CORS cause. Guest-only
and profile failure behavior remains unchanged. The same foreground, cancellation,
stale-callback and poisoned-cleanup gates apply. No durable grant, account
Connected state, service/Binder handoff, catalog capability or configured-item
write is added. Acceptance is limited to the separately recorded exact episode
and device context below.

The initial July resource `394-72_s10_p8510` produced the combined legacy
`GUEST_EPISODE_HTTP` result in one explicitly started attempt on 2026-10-11.
After refining only the diagnostics, a separate explicit attempt with that
same resource produced **GUEST_EPISODE_HTTP_404**, establishing a visible HTTP
404 rather than a fetch failure. Neither attempt opened refusal bodies or
accepted episode metadata. The cause of the 404 is unverified; it is not proof
of an existing-account requirement. Both completed confirmed runtime/route
cleanup and reenabled the controls. Protected encrypted records were unchanged.
The refined build passed all 23 direct JavaScript cases and 1,903 JVM cases,
lint, instrumentation compilation, release isolation and shared signer checks.
It was installed data-preservingly on persistent `tachiai-dev`, Android 16/API 36
Google APIs x86-64, WebView 133.0.6943.137, region unknown, existing account not
used. No profile, challenge, collection, playback or license request was made.

The fixed debug resource is now the September day-15 highlights
`394-72_s10_p8529`, previously recorded in the
[successful replay experiment](native-access-experiments.md#native-free-replay-and-held-timing--2026-10-06).
Its check requires another explicit action after rebuilding; this resource
change is not a fallback within the July attempt or a substitution for a user's
configured item. The separate anonymous probe retains its original July ID.

The separate September check on 2026-10-11 completed with
**EXACT_EPISODE_METADATA** through **SAVED_CONNECTION**: the response supplied the
exact requested raw ID and a strictly validated nested title. Only the fixed
result left the JS closure, after final owner reread, runtime destruction and
route cleanup; controls were enabled afterward. Fresh guest and metadata were
discarded. No refusal-body read, profile/account/challenge/collection, source,
playback or license request occurred, and no fallback or retry was used.

Context: persistent `tachiai-dev`, Android 16/API 36 Google APIs x86-64, Google
WebView 133.0.6943.137, region unknown, existing provider account not used.
The installed app SHA-256 was
`59649510284d341f5567807d5588483235b59fb53b6112c8223646387745b3a7`;
the restored ordinary test APK SHA-256 was
`f33707b3e813042af860b10e8b9d46d20969351cd4c21f6cc978fbc10837e82e`.
Both use the shared debug certificate. Full checks passed 1,903 JVM cases,
23 direct JavaScript cases, lint, instrumentation compilation and release
isolation. All four networking-blocked isolated guest-process Android fixtures
passed in 0.687 seconds without skips. The temporary instrumentation override
was removed; source, merged and packaged manifests were verified ordinary and
the ordinary test APK rebuilt, signer-verified and reinstalled. Protected
encrypted records were byte-for-byte unchanged across update, fixtures,
restoration and the completed real check.

This establishes guest metadata access for this exact episode/context. It does
not establish availability, entitlement, playback, general catalog integration,
My List/history access or an existing-account connection. Missing configured
items must retain their own identities; the debug resource is never a catalog
fallback.

On 2026-10-11, the separately opt-in anonymous #153 probes selected historical
`api.abema.io` and modern `api.p-c3-e.abema-tv.com` origins in separate runs. Both
same-path GETs returned HTTP 401 (6.199 and 6.193 seconds respectively) through
**SAVED_CONNECTION** on persistent `tachiai-dev`, Android 16/API 36 Google APIs
x86-64, Google WebView 133.0.6943.137, region unknown. Neither error body was
opened. Each run made one anonymous GET without cookies, authorization, redirects,
retries or origin fallback, completed cleanup and left protected records
unchanged. The modern-only `createAbemaEpisodeCatalog` route and explicit
`AbemaEpisodeMetadataProbeDeviceTest` remain reproducible refusal probes. These
401 results establish anonymous refusal in this context; they establish neither
an existing-account requirement nor guest-authenticated metadata acceptance.

## Configured episode metadata refresh

The debug Android catalog's explicit episode refresh uses `FETCH_EPISODE` in a
nonexported, same-UID bound service in the existing `:abema_guest_bootstrap`
process. Binding does not make a provider request. The management Activity stays
in place; a valid explicit request captures its instance, canonical public episode
ID, memory-only owner proof, nonce and monotonic deadline. JS and native admission
require that exact episode identity; omitting it refuses before guest dispatch.
The fixed diagnostic sample is never substituted for a configured resource.

The service and diagnostic Activity share one process coordinator, admission
gate, proxy override, runtime settings and cleanup/retention owner. Protected
configuration, bundle and backend work stays on workers. WebView, proxy and
Binder callbacks stay on main. Before any provider dispatch, the service rereads
the instance/route and compares its memory-only SHA-256 ownership proof with the
caller's captured proof. No raw profile, route credential or guest field crosses
IPC. The proof is private, is never logged or persisted and does not itself
authorize a request.

The caller sends a nonce-bound foreground/revision pulse every 200 ms, with a
one-second lease. Cancellation, closure, Binder death, lease expiry and the
immutable operation deadline invalidate admission. This bounds cross-process
notification latency; it does not provide instantaneous foreground observation.
Binding is included in the 45-second operation budget. Cleanup can finish for
another 20 seconds, but that grace never admits requests or publishes an expired
candidate. The original destroy-before-clear rule and strongly retained poisoned
runtime/backend apply across both entry points.

`FETCH_EPISODE` reads the program body through the page's fetch wrapper and
the core's `abema_program_metadata` (#1300). Native code validates the exact
requested identity and title, then returns them after confirmed destruction,
route cleanup and a final worker ownership check. Diagnostic operations retain
their status/stop-only API. Guest values, profile data, raw response metadata,
source URLs and licensing information never enter the catalog result. Stopping
the runtime discards the held bodies.

The existing common catalog/controller/store flow applies the returned title
to the matching configured entry with UNKNOWN availability and no inferred
schedule. It preserves the configured UUID, provider instance, resource, current
order, quality preferences and unrelated records. The separate legacy
`SourceSetup.name` remains unchanged; there is no separate configured local-label
field. Local public-link import remains request-free. A missing episode retains
its configuration and reports NOT_FOUND; 429 reports bounded RATE_LIMITED.
Unexplained 401/403, transport, response, timeout, owner or cleanup failures
remain technical failures. They do not imply that an existing account is needed.
Channel continuations are invalidated on both successful and failed refresh.

This adds metadata refresh only. My List, provider history, existing-account
connection, scheduled-slot/series discovery and selected-resource playback retain
their separate verification boundaries.

On 2026-10-11, one separately opt-in read-only check through the actual Android
catalog and headless service returned **EXACT_EPISODE_METADATA** for
`394-72_s10_p8529` through **SAVED_CONNECTION**. The selected verifier passed in
11.856 seconds without skips; it checked exact normalized identity, UNKNOWN
availability, no schedule, captured-owner agreement and encrypted-record equality.
The public title was not printed. Runtime cleanup is part of the service's
successful-result contract; facade close alone is not independent proof of
remote teardown or Binder release. This catalog observation is separate from
the earlier fixed diagnostic check.

Context: persistent `tachiai-dev`, Android 16/API 36 Google APIs x86-64, WebView
133.0.6943.137, region unknown, existing account not used. Installed app SHA-256
`4047d6ff107809f6f541e5249abedc48d1154e243c4edfc7d8ae983a35e7e294`;
ordinary test APK SHA-256
`9f13e89a586871a56fc44906d62f2c4ed9d9e914d83bd9788a55ed3688e29480`.
Both shared certificates match the procedure. Protected encrypted records were
byte-for-byte unchanged across update, isolated fixtures, ordinary-test restoration
and the real read-only check. The passive launcher menu established the test's
foreground state; no provider page or playback action was opened.

Checks passed 1,939 JVM cases with zero failures/errors/skips, 27 direct JS
cases, Android lint, instrumentation compilation and release isolation. All
seven networking-blocked isolated guest-process Android fixtures passed in
0.952 seconds without skips. The temporary instrumentation override was removed;
ordinary source/merged/packaged manifests verified and the ordinary test APK
rebuilt, signer-verified and reinstalled. The first build caught an incorrect
test callback type, corrected before device deployment. Independent review also
caught supplementary Unicode format validation and cleanup-deadline drift; both
were fixed with regression coverage before verification. The actual
adapter/controller/store preservation path is covered separately with synthetic
memory stores; this device check deliberately makes no configured-item write.

## Verification and observation

Provider-free JS fixtures exercise selected factories, one fresh request,
status-only exposure, strict response parsing, cancellation, timeout and late
responses. JVM policy/lifecycle/route fixtures cover exact endpoint refusal,
install/clear ordering, owner changes, deadline/background/close gates and
failed-cleanup admission. Android fixtures inspect actual secure WebView settings
and execute the owned JS with entirely synthetic modules/fetch and network loads
blocked. These fixtures do not establish provider acceptance.
Profile fixtures additionally exercise the actual owned JS with synthetic
configuration/fetch: identity agreement, strict JSON bounds, HTTP/redirect/network
failures and cancellation during response/body reading. Policy fixtures exercise
one-shot GET/preflight admission and the closed route purpose. These are not
observations of Chromium preflight interception or real server CORS acceptance.
Episode fixtures exercise exact identity/nested-title validation, full JSON and
UTF-8/body bounds, HTTP refusal, late body cancellation and timeout. The synthetic
Android fixture executes the actual owned JS with a fixed program response,
networking blocked and only status/stop exported. These checks do not establish
real guest bearer acceptance, current endpoint/schema compatibility or CORS.
Since #1300 the JS fixtures exercise the fetch wrapper (argument
refusal, closed HTTP categories, chunking, budget, stop and the replay
selector) and the guest chain's steps (order, request bodies from the provider
models, byte bounds, closed categories and the challenge lifetime), standing
in for the core's readers. The parsing they used to test is covered by the core's conformance
vectors (`conformance/provider/abema/`) and the coordinator's JVM tests, which
drive the request chain against synthetic bodies. The opt-in schedule and slot
shape observations (`AbemaSeasonCandidateDeviceTest`) now read the one answer in
the page through a test-only hook (`AbemaMetadataObservationHook`) and return
their marker in place of the completion. The hook brings the page's former
bounded JSON reader with it, since the page no longer has one.

The Android guest fixtures skip in the ordinary instrumentation process before
any WebView/CookieManager API. To run them, use a temporary test-only instrumentation
target-process override for `net.fstab.tachiai:abema_guest_bootstrap` and select only
`AbemaMetadataRuntimeDeviceTest`. They initialize the same dedicated guest suffix
before WebView, leave cookies disabled and make no provider request or saved-store
write. These isolated synthetic guest-profile fixtures can be run on verified
`tachiai-dev` while preserving its ordinary profiles/data; default-profile and
resetting instrumentation remains limited to disposable devices. Do not run both
the real observation activity and instrumentation concurrently in that process.

The real observation is explicitly opt-in. On the independently verified
`tachiai-dev` AVD, launch the debug activity with an explicitly targeted ADB serial:

```text
adb -s <verified-tachiai-dev-serial> shell am start -n net.fstab.tachiai/.feature.diagnostic.AbemaGuestBootstrapActivity
```

Select the saved ABEMA instance/route and tap **Prepare guest** once. Record only
the safe outcome category, device/OS/WebView version, selected route mode and
known/unknown region. Compare the provider registry, source configuration,
configured items and saved route records before/after through existing safe
readers; never print secret contents. Do not reset, clear app data, clear browser
profiles or run resetting/default-profile instrumentation on the persistent AVD.
For a separately authorized profile observation, choose **Verify guest profile**
once and apply the same before/after saved-record comparison and safe context
recording. Do not capture the request URI, headers, profile body or auth screens.
Profile rejection remains a technical limitation and admits no fallback.
For the separately selected episode check, tap **Verify guest episode metadata**
once and use the same protected-record comparison/context recording. Inspect
only the fixed outcome; do not capture requests, body or title. Any refusal is a
technical result and triggers no second origin, account or playback request.

On 2026-10-11, the combined implementation passed 1,891 JVM tests, Android lint,
instrumentation compilation, release isolation and shared-debug-certificate APK
verification. All 11 provider-free JS fixtures and scoped pre-commit/documentation
checks passed. Both isolated guest-process Android fixtures passed on persistent
`tachiai-dev` in 0.402 seconds. The temporary instrumentation process override was
restored before the final build; the ordinary test APK was reinstalled without
running default-profile or resetting fixtures.

One explicitly started real guest preparation then reported **PREPARED** through
the unchanged **SAVED_CONNECTION** route. Device context: persistent `tachiai-dev`,
Android 16/API 36 Google APIs x86-64, Google WebView 133.0.6943.137, region unknown,
existing provider account not used. The exact guest POST accepted the bounded
strict response with cookies disabled and credentials omitted. The owned runtime
was destroyed and route cleanup confirmed before publication. Saved encrypted
provider/source/configured-item/route/grant records were byte-for-byte unchanged
across installation, isolated fixtures and this observation; comparison exported
only an aggregate hash, with no names or private values.

This establishes cookie-free fresh guest acceptance only under those conditions.
The pinned first-party request normally uses included credentials; rejection in
another context remains a technical failure and enables no cookie-bearing
fallback. Existing-account profile/client agreement, intended-account approval, grant
lifetime, revocation and durable renewal remain unresolved before #103 can report
Connected. No account profile/challenge/collection, media or licensing request was
made by this guest flow.

The #155 profile extension passed 1,896 JVM tests, Android lint, instrumentation
compilation, release isolation and shared-debug-certificate APK verification.
All 16 provider-free JS fixtures passed. The three isolated guest-process Android
fixtures passed in 0.545 seconds with synthetic modules/fetch and networking
blocked; the dedicated-process guards did not skip them. The temporary test
manifest process override was then restored.

One explicit **Verify guest profile** attempt on the same verified persistent
device/OS/engine and unchanged **SAVED_CONNECTION** route reported
**GUEST_PROFILE_BOUND**. Region remained unknown and the existing provider account
was not used. The fresh guest and cookie-free CORS profile response passed strict
validation, with returned `profile.userId` matching the guest identity. Runtime
destruction and route cleanup completed before the fixed confirmation and
re-enabled controls. Saved encrypted records remained byte-for-byte unchanged
across installation, isolated fixtures and the completed real check. Only fixed
controls/categories and aggregate encrypted-record hashes were inspected; no
private URI, request headers, profile body, account names or auth screenshots
were captured. This acceptance does not establish which Chromium preflight
callbacks occurred.

The matched identity establishes only this fresh guest's server/client binding.
It does not connect an existing account or settle intended-account approval,
durable grant lifetime, revocation, renewal or My List/history access. No device
challenge, account collection, media, source or licensing operation was added or
requested by this extension.
