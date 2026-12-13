# Twitch catalog authorization prototype

## Implemented boundary

The debug Providers screen exposes one Twitch connection for each instance.
At the user's request it uses Twitch's Smart TV client identity and requests only
`user:read:follows`, through Twitch's documented device authorization flow.
The [connected catalog prototype](twitch-connected-catalog.md) and native source
preparation use the same instance-bound credential owner. This selected provider
registration remains an experiment, not Twitch approval or an own-client
integration. The shipped Tachiai-specific client registration is retired.
Real account/route evidence, anonymous native browsing and selected-resource
playback remain in [#99](https://github.com/altendky/tachiai/issues/99).

Implementation and synthetic fixture evidence are distinct from provider
acceptance. Earlier bounded account experiments observed the requested scope and
refresh credential in a token response, with omitted expiry; validated account access,
refresh, native playback acceptance, provider revocation and imported-route
authorization were not established by those experiments. The later maintained
account acceptance below establishes normal connection and saved-grant validation
on one emulator; refresh, playback and revocation still need separate checks.
The access research and
official protocol references are in [Twitch catalog access](twitch-catalog-access.md).

## Consent and routes

Open Providers, configure the intended Twitch instance's saved route, then open
the Twitch connection. An unsaved route-editor draft does not select the login route.
Connect requests an activation code on a worker using the saved route. Consent
opens a provider-controlled page in an installed external browser. That browser
uses its own network and login, independently of Tachiai's selected route.

While activation is pending, a locally generated QR code opens Twitch activation
on another device with the matching public user code in the URL. An existing
prefilled provider URL is preserved exactly. When the provider URL omits the
code, the Twitch adapter appends only the documented `device-code` parameter,
retaining any existing public flag. The external-browser buttons use the same
code-filled destination; neither handoff changes the client mode.
The readable code is selectable, and the existing external-browser buttons remain
available. The scanning device uses its own browser, network and login. The user
still reviews Twitch consent; real browser prefill remains a separate observation
from the decode-based destination fixtures.
An unavailable browser leaves the same pending challenge available for another
browser or QR scan. Cancellation, expiry, validation and loss of ownership remove
the activation instructions. Recomposition and rotation do not request another code.

The debug-only encoder uses ZXing Core 3.5.4. Its upstream Apache license and
notice are included in the debug APK's `assets/licenses/zxing/` directory.

Polling pauses while Tachiai is in the background and resumes with the original
code deadline. Tokens remain worker-local until their exact Smart TV client, scope,
user and lifetime have been validated. A changed instance, saved route, imported
profile or account generation prevents stale completion. Missing or failed routes
block requests; they never select System as a fallback. Explicit System is a valid
saved choice. Forget needs no network and remains available for an unreadable route.

Every OAuth exchange owns and releases its temporary route. The adapter admits
only the exact device, token and validation endpoints on `id.twitch.tv`; no
media-origin policy is broadened. The closed catalog route purpose also admits
`api.twitch.tv` for the separate supported metadata adapter. Cancellation signals route preparation,
coalesces request interruption on bounded workers, and rejects late responses.
Unconfirmed cleanup blocks reuse of that transport and its owning binding.

## Maintained grants

Each stable instance UUID, including the default Twitch instance, has its own
encrypted no-backup shared record. It binds the Smart TV client, scope, validated
user, access/refresh pair, provider expiry when known and durable
generation. Configured
sources, provider favorites and other instances are unaffected. Historical
token-only playback grants are not migrated or used as a fallback.
Credentials are absent from intents, UI state, recovery data, logs and exports.

A process-created or resumed session begins unverified. Account access requires
current-route validation and expires at the earlier of any provider-stated
deadline and one hour after validation. Backgrounding invalidates leases. The process-local
shared coordinator schedules validation for actual foreground consumers, including
discovery outside the connection screen. Temporary failures deny the failed
attempt without claiming provider revocation; independently valid shared proof
retains its original deadline. An invalid client, user or scope requires explicit
reconnection.

### Provider-limited lifetime — 2026-12-02

On 2026-12-02 the user decided that Tachiai must not impose its own short
lifetime limits on the Twitch connection: "let the provider limit such things.
and let's refresh when we can". This reverses the bounded local retention the
user approved on 2026-10-10 in [#137](https://github.com/altendky/tachiai/issues/137),
which ended every unknown-lifetime grant seven days after its token poll and
then required reconnecting, even though Twitch still accepted the pair.

Tachiai therefore adds no lifetime of its own. Only Twitch limits a grant:

- A positive token or validation `expires_in` bounds access. The earlier
  provider statement wins, and positive validation can durably tighten the
  stored bound of the same pair without changing its generation. It never
  extends one.
- Literal integer zero, or an omitted token lifetime, means Twitch states no
  expiry. Such a grant has no stored deadline; it remains usable until Twitch
  rejects it. Zero is not a claim of permanent validity. Twitch's required
  hourly validation still bounds each lease.
- A passed provider-stated expiry, or a 401 from validation or use, refreshes the
  pair when an admitted consumer can do so (see below). Only a rejected refresh
  (for example `invalid_grant`), a mismatched client, user or scope, a lost
  single-use refresh or a Forget requires reconnecting.

Present token lifetimes must otherwise be positive integral values, and a valid
refresh credential is mandatory. An unknown token lifetime remains worker-local
until exact official client, user and scope validation completes within 30
seconds of the token request starting; the same 30-second acceptance budget
covers every refresh. Null, negative or malformed token or validation expiry,
and missing validation expiry, remain rejected.

Each refresh stores the new pair with only its own provider-stated bound,
anchored at its own acceptance. Wall-clock persistence still rejects a clock
rolled back before the saved anchor, which requires reconnecting; this guards
provider-stated deadlines and is not a tamper-proof measure of elapsed time.

Startup stays read-only. Its candidate route may be abandoned for another, and a
refresh consumes Twitch's single-use refresh token, so startup never refreshes.
A grant whose provider expiry has passed, or whose access token Twitch rejects,
is left READY and its route is held for mutation; the normal admitted consumer
then refreshes it. Startup never requires reconnection because of a grant's age.

Version-2 records saved before this change may still carry the former local
deadline. It is read and ignored, without any implicit rewrite: a record bound
only by that deadline becomes unbounded, and a record with a provider bound keeps
only that bound. Records already marked for reconnection when the old deadline
passed cannot be told apart from other reconnection markers and need one more
reconnection. Version-1 provider-only records keep their stored bound, and zero
validation no longer requires reconnecting them.

This replaces the earlier finite-expiry transition added under
[#212](https://github.com/altendky/tachiai/issues/212), which existed only to
retire the local cap after a finite refresh. Twitch documents
[device-flow single-use refresh](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#device-code-grant-flow),
[official identity/expiry validation](https://dev.twitch.tv/docs/authentication/validate-tokens/)
and recommends reacting to unauthorized responses rather than refreshing from a
guessed expiry; see [refresh guidance](https://dev.twitch.tv/docs/authentication/refresh-tokens/).
The Twitch registry is process-local; this adds no cross-process successor
sharing or ABEMA renewal protocol.

JVM fixtures cover an old grant past the former seven-day deadline staying READY
through startup, cached and fresh validation; read-only startup leaving a
rejected or provider-expired grant READY for the admitted path to refresh;
provider-stated expiry honoured and refreshed on use; rejected refresh requiring
reconnection; and legacy records carrying the former deadline. No device or real
account observation of a long-lived grant or real refresh rotation was made for
this change.

### Web and desktop refresh — 2026-12-02

The user approved porting these rules to the browser and desktop apps, which
share one implementation (`apps/web/src/twitch-app-account.ts`); the desktop
app then kept its grants in its app origin's IndexedDB, and since
[#975](https://github.com/altendky/tachiai/issues/975) keeps them encrypted in
its main process with the same record and rules. Until then, a passed
provider expiry or a Twitch rejection there required reconnecting.

A passed provider-stated expiry, or a 401 from validation or from a Helix
request, now refreshes the pair with the same public-client form as Android
(`client_id`, `grant_type=refresh_token`, `refresh_token`; no secret). After
a Helix 401 the request is repeated once with the refreshed pair. A pair whose
expiry passes while in use stops counting as connected, but discovery and the
next request remain admitted so that request refreshes it. Rate limits, edge
refusals, redirects, 5xx and network failures from validation are temporary:
they keep the saved pair and require no reconnection.

Before the refresh request the saved record is replaced, by compare-and-set,
with the shared model's refresh marker (#991), which keeps no usable pair,
only the old access token for Reconnect or Forget to revoke; a completed
refresh drops that token without a revocation (decision Q4). The replacement
must validate the same client, user and scope within 30 seconds of the
refresh starting before it atomically replaces the marker, carrying only its own provider-stated bound
anchored at that refresh (none for zero or an omitted lifetime). Any other
outcome after the marker leaves it in place, and a marker that outlasts the
refresh requires reconnecting: Twitch's rejection (for example
`invalid_grant`), any other non-200 answer, a malformed or mismatched result,
a late or lost response, a failed commit or a closed page. The old refresh
token is never sent again. Storage failures before the marker keep the pair.
The order of these steps is the shared core's (`twitch_upkeep_apply`,
[#1605](https://github.com/altendky/tachiai/issues/1605)), which Android drives too.
Cancelling a viewer or controller does not abort a refresh already sent.

Concurrent users share one refresh: requests of one controller are serialized,
controllers in one page share the flight for the same stored pair, and a
per-instance Web Lock covers other tabs and windows of the origin. A user that
finds another's marker waits for the lock and then uses its result. Reconnect
replaces a marker and revokes its old access token; Forget clears it and
revokes that token.

The web status reuses its existing labels: a lapsed pair shows the existing
unverified status, and a marker the existing expired-authorization status that
asks to reconnect. Owned Playwright fixtures cover expiry and 401 refresh,
single-flight across requests and controllers, rejected, lost, late and
mismatched refreshes, temporary validation answers, unbounded refreshed pairs
and credential-free console output. No real Twitch refresh was observed.

### Earlier bounded local retention — 2026-10-10 to 2026-12-02

From 2026-10-10 until the change above, new connections retained an original
local deadline of at most seven days from token-poll start, and validation or
unknown-lifetime refresh preserved it. Under #212, a changed pair with positive
finite official validation could retire that cap. The verification recorded for
that period follows.

Verification on 2026-10-13 passed 99 targeted session/store/coordinator tests,
2,640 tests across the Android unit-test variants, lint, release isolation,
instrumentation compilation and both debug APK signing checks. On the persistent
`tachiai-dev` emulator (Android 16/API 36, x86_64), the existing configured Twitch
replay passed the bounded native check in 30.042 seconds through its saved SYSTEM
route. One official validation and one playback-access request returned HTTP 200;
native frames and position movement were observed, cleanup was confirmed and all
20 saved files remained unchanged. Exit region and physical-device behavior were
not measured. This is a retained-account playback regression observation; no real
finite refresh rotation or consent exchange was observed for this change.

### Shared foreground validation — 2026-10-13

Twitch requires validation at startup and during maintained sessions even when
the app is idle between API requests; see
[the validation guidance](https://dev.twitch.tv/docs/authentication/validate-tokens/).
The shared per-storage/instance/client/scope/route coordinator now schedules a
check from a successful validation receipt, including normal approved connection
acceptance. A stored READY record, registry reference or arbitrary enrollment
cannot create timer authority. Only an actual admitted foreground attachment
can perform due work.

The check starts up to five minutes before the proof deadline, with half the
verified span used for shorter lifetimes. Its original 30-second budget includes
dispatcher delay, owner/storage checks, HTTP, cleanup and publication, and is
also capped by the original proof deadline; a refresh has its own 30 seconds
since #1618. Late or rolled-back clocks cannot
restart either budget. Ordinary expected-origin validation is distinct from an
unauthorized-response refresh; timer work shares the existing serialized path
without inventing an auth rejection or consent request. A validation status other
than 200, 400 or 401, such as a rate limit, edge refusal, redirect, 404 or 5xx,
is a temporary failure that preserves the saved pair and never requires reconnecting.

Positive published proof reschedules the timer. Same-pair validation that cannot
extend a finite durable deadline gets one predeadline attempt without an
immediate repeat. Temporary failures preserve the original freshness and retry after each
60-second cooldown while that retry still starts before the original deadline,
so a single failed hourly check does not end an attached viewer's access. Retries
do not extend access. When no retry fits, existing proof remains usable only until
its original deadline;
after expiry, new access needs validation through a normal consumer action.
Failed ownership or cleanup admission blocks access earlier.
Foreground withdrawal, Forget, route/owner
replacement and final detachment cancel stale authority; a refresh that has
begun still saves its pair, except after a Forget (#1618). Uncertain cleanup
retains the original resources and blocks publication or reuse.

Providers adopts already-published private receipts on its guarded worker and
updates only the safe summary. A separate exact-origin temporary-status hint
reports a failed due check without replacing still-valid proof or its deadline.
Its former independent forced hourly loop is
removed. Delayed adoption retains the original signal budget and old lease
admission; it cannot start another validation request. Native preparation keeps
its existing worker adoption of both session and preparation leases. This adds
no source/DRM renewal, ABEMA bearer renewal or cross-process sharing, and keeps
the native viewer's five-minute budget. Manual recovery controls remain.

Verification for this change: all 2,675 JVM tests across 299 reports passed with
no failures, errors or skips, along with Android lint, release isolation,
instrumentation compilation, both debug APK signing checks and scoped repository
hooks. Deterministic fixtures cover due work outside Providers, queue deadlines,
temporary failures, unchanged finite bounds, cleanup uncertainty, stale signals
and guarded status adoption.

On persistent `tachiai-dev` (emulator-5580, Android 16/API 36, x86_64,
WebView 133.0.6943.137), the existing configured native Twitch replay passed in
31.820 seconds through its saved SYSTEM route and retained account. One official
validation and one playback-access request returned HTTP 200; native frames and
position movement were observed, cleanup was confirmed and all 20 saved files
remained byte-identical. No consent or browser interaction occurred. An initial
test invocation used the wrong instance ID and refused before any provider
request; the corrected invocation passed. Exit region, acoustic output and
physical-device behavior were not measured. This short playback observation does
not establish a real hourly timer cycle or finite provider refresh rotation;
those remain distinct from fixture coverage and the broader work in #212.

Debug diagnostics report only closed categories for the authorization phase,
failure, response endpoint, lifetime shape, scope match and refresh presence.
They never include response values, provider scope names, credentials, account
identifiers or activation instructions. Rejection details remain fixed UI text.

A differently client-bound record reports reconnection required before its
credentials are interpreted. Reads perform no network or implicit replacement;
explicit Connect or Forget can replace it. Native preparation validates afresh
and checks the owning instance, user and durable generation. Catalog success
does not itself establish native playback entitlement.

Provider expiry or a current-generation 401 permits one serialized refresh.
Before HTTP,
the old pair is replaced by a durable refresh-in-progress marker under the
instance's process and file lock. The replacement token must validate the expected
user, client and scope before atomic pair rotation. A lost response, process death,
failed commit or interrupted single-use refresh requires reconnect; the old refresh
token is not retried. A refresh that has begun finishes although its viewer or page
cancels or the app leaves the foreground, within 30 seconds of taking the lock, and a
saved pair is kept. Its requests keep the route it began with, and only Forget or
another saved record stops it: no later check of the viewer or its route does
([user decision, 2026-12-13](https://github.com/altendky/tachiai/issues/1618#issuecomment-7674281161)).
Until a Connect's new sign-in is accepted, the saved account stays as it was.
After the user cancels a check, the provider's page shows the saved account and
its streams without asking Twitch
([#1618](https://github.com/altendky/tachiai/issues/1618#issuecomment-7676132071)).
It checks the account again when the user returns to the page, chooses Validate
or retries a list that needs the account. Stale unauthorized callbacks cannot revoke a replacement lease.

## Forget and recovery

Forget immediately invalidates live leases in the current process and queues an
independent local clear. Other processes check durable generations and pending
clear markers before using a grant.
Accepted clear work survives activity/controller closure; recreation and ordinary
return wait for it. A failed clear blocks access and offers Retry Forget, including
local recovery when the saved route or registry cannot be read. Only this instance's
shared grant is cleared, ending catalog access and native preparation leases.
Browser login and provider-side authorization are separate.

With Android's file lock, a no-secret pending-clear marker records destructive
intent before the encrypted tombstone. It prevents an old grant from becoming
usable after restart when the encrypted write fails. Successful retry commits the
tombstone and removes the marker. Complete filesystem failure can prevent intent
from being persisted; that failure is reported and cannot be described as a
successful or durable clear.

## Verification limits

JVM fixtures cover protocol parsing, encoded refresh forms, response bounds,
foreground/deadline races, stored generations, interrupted refresh and clear,
route ownership, cleanup, and local credential isolation. Android fixtures cover
the instance-bound entry, JSON decoding and sanitized connection UI. They do not
establish validated account acceptance, account collections or native playback.

On 2026-10-10, the user completed Smart TV consent and returned to Tachiai on
persistent `tachiai-dev` (Android 16/API 36, x86_64), with the instance's saved
System network route. Enum-only diagnostics reported TOKEN lifetime OMITTED,
scopes EXACT and refresh PRESENT. The prior positive-token-expiry policy rejected
this response before `/validate`, so no grant was saved. The external browser
engine and region were not recorded; the user used their existing browser login.
This was an authorization experiment, with no content playback. The bounded
compatibility fix is [#135](https://github.com/altendky/tachiai/issues/135);
validated provider acceptance remains [#99](https://github.com/altendky/tachiai/issues/99).

A second user-approved check at 12:03:34 reached official validation: the parser
passed Smart TV client, well-formed user and exact scope checks, then rejected
literal integer-zero validation expiry as EXPIRED. The shared grant was not saved.
The device, route and account conditions were the same as above. The scoped
local-retention follow-up is tracked in [#137](https://github.com/altendky/tachiai/issues/137).
The user subsequently approved its finite local policy, later replaced by the
[provider-limited lifetime](#provider-limited-lifetime--2026-12-02); this earlier
rejection does not establish account, playback or refresh acceptance after the change.

Three selected synthetic UI checks passed on persistent `tachiai-dev` on
2026-10-10 (Android 16/API 36, x86-64): rendered-pixel decoding and challenge
replacement/removal, encoder failure fallback, and a short wide viewport with
twice-normal font size. The last check decoded the QR and verified full visibility
of the code and browser/cancel controls after scrolling. Only a test host,
in-memory fixture state and callbacks were used; saved app data and device
settings were retained. No provider request or account state was involved.
These checks do not establish physical camera scanning, real provider prefill,
Android TV behavior or successful shared account/native acceptance.

The subsequent code-prefill update passed five selected synthetic checks on the
same emulator: browser intents for bare/public-only and encoded existing links,
invalid-destination rejection, bounded link-construction and browser-launch
failures, and rendered QR challenge replacement/removal with the new bare-link
destination. Browser intents were inspected without launching a browser; these
fixtures made no provider request or account-storage change. Both browser button
paths and the QR now use the same validated activation destination. Real Twitch
prefill and consent were not established by those synthetic checks.

### Maintained-account acceptance — 2026-10-12

At the owner's request, one normal **Reconnect Twitch** action displayed the
existing instance's QR code on persistent tachiai-dev. The owner used another
device to complete Twitch's provider-controlled approval and reported completion.
Tachiai then displayed **Twitch authorization validated** and **Twitch account
validated for this foreground session**. Reopening the account screen and one
explicit normal **Validate Twitch account** action again reported validated
access. No rejection probe was part of setup.

Context: tachiai-dev, emulator-5580, Android 16/API 36, x86_64, using the same
configured instance route, subsequently confirmed as **System** by the bounded
Following check. Approval happened on the owner's separate device;
its OS, browser engine, region and exact code-prefill behavior were not recorded.
The emulator's consent browser was not opened for this attempt. Only fixed native
status categories were observed; no code, activation URL, account identifier,
cookie, token or exact lifetime value was retained.

Normal reconnection intentionally replaced the owning instance's protected
authorization record: all 20 protected files remained present and only that
record's digest changed. ABEMA authorization, route settings, configured items
and other records were unchanged. The subsequent explicit validation left all
20 protected-record digests byte-identical. No Forget, reset, route edit,
configured Add/removal or session copy between devices occurred.

This establishes one owner-approved maintained account and normal saved-grant
validation on the emulator. A later
[bounded first Following page](twitch-connected-catalog.md#bounded-following-observation--2026-10-12)
also passed without changing the saved records, followed by a separate
[bounded Continue Watching check](provider-history-access.md#maintained-account-continue-watching-acceptance--2026-10-12).
Process-restart retention, refresh/revocation, native playback, physical-device and TV
acceptance remain separately bounded work under #99 and #102.
