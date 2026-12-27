# Safe failure diagnostics

The debug prototype retains failure evidence in the app-private, no-backup
`failure-diagnostics.tsv` journal. It helps identify swallowed preparation and
cleanup errors; it does not change playback acceptance, route isolation or
recovery behavior. Recovery dialogs are separate work.

Each playback run has a randomly generated session identifier. Records name the
operation and optional feed A/B, timestamp, main/worker thread category, closed
exception categories and bounded application stack locations. Explicit failure
outcomes such as route-clear timeout have no exception. Existing closed feed
failure reasons are retained, including when provider code reports a safe reason
without throwing.

ABEMA channel failures retain their adapter-owned response, policy, cancellation,
deadline, network and cleanup distinctions. Twitch catalog authentication,
metadata, storage and transport failures likewise retain fixed reviewed values,
including DNS, TLS and timeout. These mappings inspect typed enums, never provider
messages or grant fields. Unknown exceptions remain OTHER; a structured result
reported without an exception cannot gain detail from exception capture.

Native media open/read failures are observed before cleanup. Their fixed
categories distinguish DNS, connection, transport timeout, TLS and transport
cancellation from the existing per-request deadline, refused request admission
and inactive playback budget. The admission boolean combines ownership,
acceptance deadlines and provider grant/admission validity; refusal alone does
not identify which condition failed or establish owner cancellation. An inactive
budget does not identify whether its owner ended or a finite diagnostic
observation expired. Originating request
categories and subsequent cleanup errors remain independent records; an
unconfirmed cleanup still blocks recovery. Request observations contain a new
app-owned exception with only the closed category, never the original private
transport exception or its message/cause. Existing routed transport exceptions
also retain their closed failure category in the journal. No transport phase or
raw request details are added to the v1 journal, and unknown vocabulary still
fails validation. This improves evidence for the sustained-playback investigation;
it does not identify or fix the observed provider/network failures.

Native player cleanup preserves Media3's release-timeout code 1003 as the fixed
`PLAYER_RELEASE_TIMEOUT` category, distinct from generic receipt uncertainty.
The app-owned projection contains no original Media3 exception, message or cause.
The timeout is reported once, including when void-returning release completes
normally; later cleanup stages still run. Since #730 the timeout alone no
longer makes cleanup unconfirmed: asynchronous cleanup waits up to 5 s for the
release to finish late, as described under
[routed playback cleanup](prototype-ux.md#player-release-that-finishes-late--730).
The `PLAYER_RELEASE_TIMEOUT` record stays in the journal either way.
Ordinary successful release produces no failure observation.
Only a timeout observed after the actual release begins receives this category;
an earlier queued timeout retains generic cleanup uncertainty.

For this timeout only, debug builds also emit the closed `TachiaiNativeRelease`
log entry with `event=PLAYER_RELEASE_TIMEOUT`, `code=1003` and numeric `elapsedMs`.
This measures the release call itself, excluding preceding transport cleanup;
it is capped at 60,000 ms, and left out for an unavailable/invalid monotonic
clock.
The duration is ephemeral log evidence, not a new persisted journal field. The
v1 journal schema and retention are unchanged. When cleanup then waits for the
late release, debug builds log `event=PLAYER_RELEASE_LATE` with
`completed=true|false` and numeric `waitedMs` (left out when unavailable), under the
same tag. `completed=false` is followed by the existing unconfirmed-cleanup
failure.
This instrumentation does not establish that an earlier generic release failure
was a timeout or identify why Media3 could not release.

On 2026-10-18, both provider-free asynchronous cleanup cases passed in 0.031
seconds on persistent `tachiai-dev`, Android 16/API 36 x86-64, after a normal
emulator restart and in-place update. Synthetic void release emitted duplicate
1003 notifications; the typed report occurred once, every remaining cleanup lane
ran, and confirmation stayed false. Successful release, unrelated uncertainty
and a timeout before release began produced no invented timeout attribution.
The journal was not replaced, and original picker assignments and every saved
encrypted-record digest were preserved. All 2,228 JVM cases, 12 collector tests,
lint, release isolation and app/test/unsigned-release assemblies passed, with
the stable debug/test certificate and 16 KiB alignment. This validates the
diagnostic boundary, not a reproduced provider timeout or its cause in #297.

Accepted playback MEDIA response bodies may progress beyond the old absolute
30-second lifetime. Setup and manifests remain bounded to 30 seconds; connect
and individual read timeouts, byte limits and before/after admission checks are
unchanged. Only playback routes offer the explicit routed-media policy. A shared
setup alarm remains active through headers and input acquisition, and body
acceptance must beat its deadline even if the alarm callback is delayed. The
atomic acceptance/expiry transition prevents a late queued alarm from canceling
an accepted body. Completion, cancellation and failure release the alarm; a local
setup timeout remains distinct from caller cancellation. Control-plane and DRM
requests retain their existing whole-call deadlines. This removes an observed
app-imposed media failure; low delivery throughput and sustained provider
behavior still require separate verification.

The first observed failure is retained as `FIRST`. Later distinct failures are
`SECONDARY`; this ordering does not establish causation. For example, a Twitch
404 and an ABEMA cleanup failure can be independent. Repeated blocked viewer
attempts use `BLOCKED` and reference the same first record. Repetition increments
a count instead of replacing its evidence. A failed process-wide route retains
its reporter when the Activity is recreated. Normal cancelled/stale preparation
and normal playback stopping do not become hard errors; an exception during
cleanup or cancellation signalling still does.

The journal never stores raw exception messages, cause strings, raw stack
traces, filenames, thread names, URLs, provider resource identifiers, request or
response contents, headers, credentials, route configuration or protected
license exchanges. Stack class/method metadata is mapped to fixed allowlists;
unknown locations and categories cannot introduce arbitrary strings. Media3
logging remains disabled for protected playback.

Storage is limited to 128 records and 64 KiB, with bounded repetition counts.
On each failure write, sessions whose first record is older than seven days are
removed. Capacity eviction removes older sessions as a group, preserving the
first record for retained sessions. History therefore survives a normal
restart, but is not an indefinite audit log. With no further writes, existing
history remains until explicitly cleared. Atomic replacement and a stable file
lock coordinate the prototype's separate processes. Each process writes
through one [journal writer](#failure-journal-writer-757--2026-11-26).
Invalid/oversized history
is left intact for investigation and is not silently overwritten. Recording
failure produces only the fixed `JOURNAL_UNAVAILABLE` marker and never replaces
the original error or skips the remaining cleanup.

## Bounded native transport-phase observations

Ordinary debug HLS and cached DASH players now opt into a separate,
memory-only native-media observer. It attaches after connection ownership and
before dispatch; each routed connection retains at most its first failure.
The additional observer preserves any existing request observer and OkHttp
listener. A throwing observer cannot replace a request failure, skip the other
observer or alter cleanup. Each request group attempts at most 16 observations;
DASH's separate manifest and media groups each have their own cap. Release
provider callers do not install this observer.

The debug-only `TachiaiNativeTransport` log projects the fixed feed slot,
request type, transport exception category, operational phase and four booleans:
phase availability, HTTP-proxy configuration, explicit local-disconnect request
and observed route inactivity. It contains no Throwable, connection, URL,
provider identity, headers or response contents. An existing OkHttp listener is
not replaced; in that case `phaseAvailable=false` and the phase is `NOT_STARTED`,
not an inferred phase. A proxy-present flag describes configuration, not proof
that every account/media/license request follows the route.

Explicit disconnection and route inactivity remain distinct: the former means
this connection's disconnect was requested. The latter means its route-active
check returned false while no local disconnect had been observed. A throwing
route check retains existing fail-closed cancellation behavior but does not
establish route inactivity. A false flag therefore does not confirm an active
route or identify why the route ended. When local disconnect is already
known, the diagnostic does not probe route activity again. Stopped playback
budgets and retired source generations refuse late native-media observations;
normal source close invalidates observation before disconnecting. These bounded
logs therefore do not guarantee an observation for every cancelled request.

This does not change the persisted v1 journal, network/TLS policy, timeouts,
provider entitlement, admission, retries or recovery decisions. Local fixture
tests establish observation boundaries only. No new device/provider trial or
cause for the intermittent failures in #297 is established by this change.

## Live rewind buffer

Each live Twitch playlist refresh logs a closed `TachiaiLiveRewind` record
([#618](https://github.com/altendky/tachiai/issues/618)) when its stop reason,
rendition or reset changes, when the listed history shrinks, and otherwise at
most every 10 s. It has a per-feed rendition number, the provider's segment
count and how many are cached, the retained segments spliced before the
provider's window and their duration, the first media sequence, the
discontinuity sequence, why splicing stopped (`PREVIOUS_START`,
`NOT_DECLARED`, `NOT_CACHED`, `HORIZON`, `DISCONTINUITY`, `SIZE`,
`COUNT`, `SEQUENCE_START`), any history reset, and the cache's bytes, span,
distance behind live and eviction counts. Background recordings are counted
by outcome: `recorded`, `recordSkipped` (the segment had left the playlist
when its turn came), `recordFetchFailed` (network, HTTP, admission or
cancellation) and `recordNotStored` (fetched but not kept: no longer listed,
evicted on arrival or incomplete). A playing feed whose
loaded media all lies before its window logs `OLDEST_RESUME state=PLAYING`
with its positions when it is moved to the oldest listed point. If it falls
behind its window again before it has played since that seek, it logs
`LIVE_DEFAULT_RESUME state=PLAYING` and moves to its live start instead, so a window that slides faster
than the oldest point loads cannot return it there indefinitely
([#895](https://github.com/altendky/tachiai/issues/895)). A live HLS feed with a
configured target (Twitch) whose clock-based default position lies more than
one target further behind the window's end than its target logs `LIVE_START
by=WINDOW` with its window, default and start positions when it starts the
target behind the window's end instead. No playlist or segment
URL, header or media is logged. A live ABEMA feed logs `RECORDED_RENDITION
pinned=true bandwidth=…` when adaptive selection is held on its recorded
rendition behind the provider's window, and `pinned=false` when it is
released ([#711](https://github.com/altendky/tachiai/issues/711)).

## Playback health and retry intent

Debug builds emit a closed numeric `TachiaiPairOffset` record every five seconds.
The saved seconds target and last confirmed applied movement are separate from
the current error against a marked correspondence. Positive marked error means
A is ahead of its target relationship; unavailable or changed timelines report
unknown rather than an invented offset. The applied movement is not a continuing
measurement of content alignment.

A separate session baseline measures the difference between each feed's own
content-clock progress. Positive drift means A progressed farther than B since
that baseline. Pair replacement, a new timing operation or playback intent,
buffering, pause, advertisements, missing clocks and uncertain timeline continuity
retire the baseline. Consistent overlapping timeline witnesses advance between
samples so a rolling live playlist does not by itself end a continuous segment.
Records contain relative errors, baseline age, closed states and playback speeds;
they contain no provider identities, URLs, absolute source clocks or media.
These are passive playback-clock observations. They neither identify matching
displayed frames nor trigger automatic realignment.

### ABEMA account clock ordering follow-up — 2026-11-17

The SHIELD live ABEMA/Twitch investigation observed ABEMA account-admission
refusals, including one before a media connection opened. A generic network
failure at that boundary does not establish a transport outage or expired login.
Source analysis found an independent concurrency bug: sampling wall time before
the shared high-water update lets a later caller publish first, making an older
in-flight sample appear to be a clock rollback and revoke a valid lease. The
observed failure journal does not establish that this race caused those incidents.

The account client now samples and commits its high-water clock under one short
monitor. The account owner likewise samples, compares and updates its clock
under its existing monitor. External ownership callbacks, durable storage reads
and transport work remain outside those monitors. Actual backward samples and
grant expiry still refuse access; a revoked lease cannot recover merely because
wall time catches up. Regression coverage includes concurrent increasing samples,
an actual shared-lease race, rollback and expiry. This is an account-admission
correction, not evidence that retry preserves exact displayed-content alignment.

The user then confirmed visual alignment after a restart and a one-second
adjustment. A bounded capture starting at 04:41:12 UTC collected 118 continuously
measuring samples spanning 593 seconds within a 600-second capture. Relative to
its first sample, the difference in feed-clock progress ranged from -18 to +6 ms
and ended at -8 ms. The saved target and last confirmed applied movement remained
-25,846 ms. No baseline reset or unavailable sample occurred. This provides no
evidence for accumulating drift requiring periodic realignment in that segment;
it does not measure matching video frames or establish stability over hours.
The earlier retry/restart transitions are separate alignment discontinuities.

This observation used the physical NVIDIA SHIELD (`mdarcy`, Android 11/API 30),
WebView 157.0.8103.38, the existing account configuration and live ABEMA/Twitch
sources. Region and account status were not independently inspected. The installed
passive diagnostic APK SHA-256 was
`b031d552ee76f57f9113dc1d50b97e69704e71583d51adb4774af826f52b7561`.
The subsequent account-clock fix passed 2,788 JVM cases (one opt-in skip), lint,
debug assembly and Android test-source compilation. Its APK SHA-256 is
`18de6ae0d3da6db97f88378f2b9b801e6de76ac8391f2ae1a24b5310ed842afc`;
the shared debug certificate matched. That fix was not installed during this
measurement. After another reported failure, it was installed in place on the
same SHIELD at 04:53 UTC, preserving app data; the installed APK hash matched and
the ordinary launcher reopened. No post-fix provider playback observation has
been established yet.

Automatic recovery adds closed health events for scheduling, starting and
exhausting a retry burst. Media-open failures also persist their exact boundary:
request setup, connection creation, response opening, response policy or body
opening. HTTP rejection, an unhonored range and response-limit refusal have
separate fixed categories. These extra records retain the existing v1 journal
shape and first-error association; no request URL, body or secret is retained.

Cached ABEMA account preparation now preserves its closed account subcategory
(including expired, unverified, refused, canceled or storage failure). Readiness
preflight failures similarly distinguish temporary, interaction and storage
outcomes. A generic account-unavailable label alone is not proof of login expiry.

Late startup status cannot replace an active viewer with the source picker.
A current startup cancellation suppressed during viewing records
`STARTUP_STATUS_IGNORED` / `CANCELLED` in the failure journal. This identifies a
discarded UI update; it does not establish why the startup scope was canceled.
The provider route's admitted lifetime remains independent of startup UI.

ABEMA bootstrap resource refusals retain a closed category naming the first
failed lifetime, selection, route, account, availability or entitlement check.
These observations reuse the original short-circuit checks without repeating
protected reads. Continuous-session admission loss reports stopped playback or
an unavailable account, rather than claiming a prototype time/request quota.
Actual playback limits are retained as feed failures; both declared and streamed
response-size refusals preserve `MEDIA_RESPONSE_LIMIT`. Existing response bounds,
finite diagnostic windows and provider admission remain enforced.

The same first-refusal categories cover ABEMA's connection factory before any
network connection opens. Ownership refusal carries typed request-admission
failure instead of a plain I/O exception; it cannot acquire transport-retry
authority. Helper-renderer loss records Android's crashed/killed distinction.
Neither observation stores private request details or changes admission rules.

The native viewer also retains a separate `playback-health.tsv` journal in
app-private, no-backup storage. Its closed vocabulary and numeric fields record
application play intent, feed preparation/retry state, timing work, Media3 play
intent, playback state, suppression reason and error code. Relative position,
buffered position, clock-progress age and renderer counters help distinguish a
held player from buffering, a stalled media clock, or a clock advancing without
renderer progress. Renderer output counts do not prove that a frame reached the
display, and these observations do not identify matching events across feeds.
Released players retain cached evidence with its age; diagnostics do not query
a released SDK player.

Typed transport evidence includes the immediate exception category, observed
operation, phase availability and proxy/local-cancellation flags. Unknown phase
or subtype remains unknown. Source-preparation failures before a player exists
use the same safe projection, tied to the current feed attempt. No exception
messages, URLs, provider identities, request contents or absolute source clocks
enter this journal. The original failure journal's v1 format is unchanged.

The health journal retains at most 24 records and 32 KiB. State transitions and
explicit failure/retry events trigger writes; advancing counters alone do not.
Atomic replacement and a stable lock coordinate writers. Invalid history is
left intact, and diagnostic failures cannot replace playback failures.

A SHIELD observation during retry debugging showed ABEMA READY with play intent
false while Twitch continued advancing. This establishes a held player, not a
decoder stall. Code inspection found that native timing restoration can resume players
while the Activity's broader play-intent flag remains false. An accepted feed
retry now captures a one-shot resume request when application intent or the
exact sibling player requests playback. After replacement preparation, it uses
the ordinary original-player isolation barrier, with current attempt, lifecycle,
budget and sibling checks. Rejoining an already-playing sibling starts only the
replacement, preserving the sibling's buffered live playback. A buffering sibling
keeps the target-only request pending rather than falling back to paired Play.
Explicit Play retains its existing live-window policy. Explicit Pause, focus loss
or another timing operation cancels that request. This does not restore alignment
certainty or establish the cause of the earlier transport failure.

Verification passed 2,643 Android JVM cases with one opt-in case skipped. The
fixtures cover both rejoin sides, a healthy negative live position, target-only
rollback, focus/admission/ownership changes, and a newer Play superseding the
same SDK member. Health-journal bounds/validation and typed transport-body timeout
evidence also passed. These tests do not establish live provider recovery,
physical rendering or audio behavior after a retry.

## Interrupted ABEMA ownership reads — 2026-11-18

On the physical SHIELD (`mdarcy`, Android 11/API 30, WebView 157.0.8103.50),
the existing live ABEMA/Twitch pair reported `ABEMA_BOOTSTRAP_SELECTION` followed
by `ABEMA_ACCOUNT_UNAVAILABLE` at 00:53:39 UTC. The installed account-clock-fix
APK matched SHA-256
`18de6ae0d3da6db97f88378f2b9b801e6de76ac8391f2ae1a24b5310ed842afc`.
The user reopened the same pair through Sources without signing in or changing
its account/routes. At 01:03:53–57 UTC, closed diagnostics showed manifest/media
HTTP 200, native DRM keys loaded, playing and video frames; the health journal
reported ABEMA progressing, matching the user's observation. Region and account
status were not independently inspected. This establishes fresh-session recovery,
not the original refusal's exact cause.

A regression using a real file-channel lock reproduced a separate concrete bug:
interrupting a protected ownership read permanently revoked the selection guard
even though its owner was unchanged. The account client depends on that guard,
so the revocation can become an account-unavailable failure. Attempting to record
the initial exception can also fail because the journal takes another interruptible
file lock on the same thread. Missing preparation evidence does not exclude this
path, but it does not prove this incident used it.

The guard now refuses interrupted callers without reading, and treats an
interrupted unknown read as cancellation of that request. It preserves the
interrupt and the existing binding; the next request must still reconcile the
exact protected owner. Actual returned mismatches, typed route failures and
non-cancellation storage failures remain sticky. Bounded cause inspection fails
closed on incomplete/cyclic chains and does not mistake a socket timeout for
thread interruption. No account, route, entitlement or network policy is relaxed.
Post-fix provider playback remains unverified.

Local verification passed 2,795 JVM cases with zero failures/errors and one opt-in
skip, lint, Android test-source compilation and debug assembly. The real file-lock
regression failed before the fix and passed afterward; the ten ownership cases
also cover concurrent genuine revocation and cancellation/failure precedence.
The shared debug certificate matched. The new APK SHA-256 is
`d2803bd5388966e763c3bbeeb5c87cbe6d030757b1b60ec42a11282c84e5e9ed`;
it was not installed during the user's recovered playback.

## One-second live adjustment expiry — 2026-11-18

On the same SHIELD and installed APK described above, the user reported frozen
video/audio after Advance B by one second. At 01:32:39–42 UTC the timing journal
recorded a relative delta of -1,000 ms, delivered by seeking A backward. Its own
target clock matched exactly after 3,491 ms, but its moving-window position had
become -499 ms with buffered endpoint +528 ms and a 48,000 ms window. The untouched
B was held at 17,656 ms in a 30,000 ms window. Both players were READY and paused;
the application's intent became `OFFSET_UNCONFIRMED`. There was no new concurrent
account failure. This evidence identifies a timing-resume refusal, not a new
account-admission failure or proof of decoder failure.

A provider-free regression reproduced the exact target expiring while held even
though buffered footage remained. Ordinary timing resume formerly required the
target to remain in the advertised window; marked alignment already had an exact,
transaction-scoped buffered-target proof. Both now use that proof, carrying their
own settlement tolerances and rechecking member, clock kind, held READY state,
buffer, admission, generation, focus and the original eight-second deadline.
Explicit Play and catch-up retain their separate window policies. A failed proof
still refuses joint resume without publishing a settlement.

Relative planning also compares the two equivalent complete one-seek movements
and prefers the target with more live-window headroom, keeping A on ties. This
reduces avoidable expiry while retaining exact steps, no clamped fallback, no
split nudge and no second dispatch after an uncertain seek. These local fixes
have not yet been tested against this provider pair on the physical TV.

The combined ownership/timing fix passed 2,804 JVM cases with zero failures/errors
and one opt-in skip, lint, debug assembly and Android test-source compilation.
The expired-target regression failed before the timing change and passed after
it. The shared debug certificate matched; APK SHA-256 is
`91930fe4fc330b01976ca7192e0a3f46c276fd57211ff1fe539c247560d97adf`.
It was installed in place on the same SHIELD at 01:51 UTC; the installed hash
matched and Tachiai reopened, preserving app data. A repeated live one-second
adjustment on this build is still awaiting user verification.

## Playback reliability review — 2026-11-18

A follow-up review of ABEMA, Twitch, playback recovery and relative timing found
additional reproducible defects. Focused regressions failed before their fixes;
these are code-level findings, not retrospective attribution of every device stop.

- Recovery previously required actual playing within five seconds of failure.
  A feed that had played, then remained buffering with playback still requested,
  lost recovery eligibility after five seconds. Fresh, uninterrupted buffering
  observations now maintain that exact member's established playback intent.
  Buffering cannot establish intent, bridge stale/missing observations, resume a
  paused feed or refresh network evidence; retry limits remain unchanged.
- A protected ABEMA account CHECK waiting behind another CHECK could exhaust
  its local lock or dispatch budget and revoke the valid account lease without
  sending IPC. Pre-dispatch local timeout now refuses only that caller. Genuine
  rollback, lost account validity and dispatched negative/unconfirmed replies
  retain revocation. This does not make the failed media request succeed or
  prove that local contention caused an observed device outage.
- Slot authority sampled clocks before serializing validation. Two concurrent,
  increasing samples could arrive out of order and falsely latch a rollback.
  The production slot receipt now samples both clocks under the same monitor
  as comparison and high-water updates. Actual rollback, expiry and scope loss
  remain sticky; this finding concerns slot entitlement, not proven failure of
  the configured plain live channel.
- Twitch's native dispatcher still recorded terminal errors as observations,
  and default completion could invent a preparation failure. Both providers
  now record explicit terminal causes before UI delivery and atomically add a
  default failure only if no cause exists. Older retryable HTTP/availability
  observations cannot hide a current hard refusal; an unknown player error
  cannot inherit a network error's retry authority. WebView SSL rejection has
  a separate fixed security-failure reason and permits no automatic recovery.
  Media3 1.11.1 maps the bounded data source's bare I/O exceptions to error 2000,
  so that exact code retains recovery only with fresh typed request-network or
  retryable HTTP evidence. HTTP status is bounded and request-linked; before a
  terminal error, a newer local refusal clears prior authority. Fatal player errors pin their observed
  request cause through induced inactive-request cleanup. A concurrent genuine
  TLS or 401/403 refusal can still veto recovery, and later retryable callbacks
  cannot create authority or remove that veto. Distinct HTTP status reporting
  prevents an earlier availability response from hiding a later authentication
  refusal. The stored diagnostic journal schema and privacy limits are unchanged.
- Manual Retry could restore an old saved offset after an explicit Back to live,
  or borrow a sibling's stale playback request despite explicit Pause/focus loss.
  Session retry policy now retains those choices. Normal retries still default
  to the last enabled saved offset. A newly settled manual mark or adjustment
  supersedes the earlier opt-out; refused, canceled and automatic restoration
  attempts do not. Integration regressions exercise actual offset settlement
  and native retry receipts, including native timing-owned playback restoration.

The review did not establish a further production-reachable ordinary-nudge
window race: synthetic pause-hook reentrancy alone does not prove Media3 can
interleave timeline updates within that main-thread operation. No speculative
seek-policy change was made. Real grant/source expiry and native DRM
rotation/reacquisition remain separate authority constraints. The one-exchange
CDM gate, source binding, entitlement, cleanup and origin checks were not relaxed.
Sustained device recovery still needs observation with the corrected build.

During this review, the earlier terminal-attribution APK
`311e849d0872b1d9c33ce49f55e4a1602ac1dc8a85346c5bae59751a812ee569`
was also installed in place on the requested Pixel 6 (Android 17, WebView
157.0.8103.38). Its installed hash matched, and the ordinary launcher reopened.
Configured grants and routes were retained; region and account validity were
not independently inspected. The live ABEMA/Twitch pair subsequently progressed
through several timing adjustments. At 04:33:20 UTC, ABEMA reported native error
1002 with its final position outside the window. Automatic retry was scheduled,
started at 04:33:21, prepared a replacement at 04:33:35 and rejoined the still
playing peer. Both feeds then reported progress. Offset state remained
unconfirmed; no acoustic or common-event alignment was measured. This confirms
one actual phone recovery with the earlier build, not every reviewed fix or
sustained SHIELD recovery.

The final review build passed 2,870 JVM cases with zero failures/errors and one
opt-in skip, Android lint, debug assembly, instrumentation-source compilation
and scoped repository checks. Its shared debug certificate matched the required
identity. APK SHA-256
`cdbe658a6a6032ebb858ed2c7095aa6c71580d15ab9e6db03219b22d5ae15e16`
was installed in place on the same Pixel 6 at 04:52 UTC; the installed hash
matched and Tachiai returned to the viewer. No TV update was performed during
this review deployment. Sustained playback and recovery with this final build
remain device-verification work.

## Native child-budget callback ordering — 2026-11-18

A further ordering regression reproduced a missed-recovery path after the first
review PR merged. Native player failure is recorded synchronously, but its
adapter posts failure delivery to the main thread. Native teardown then stops
the child playback budget and starts asynchronous cleanup. An already-queued
viewer poll can run before failure delivery while the member still exists,
observe the inactive budget and promote a new STOPPED refusal over error 1002.
The original player error is then ineligible for automatic recovery.

The latch now tracks explicit native player-failure observation atomically.
Only a bare STOPPED value from that adapter's actual BUDGET_INACTIVE boundary
is consequential after this observation. It preserves the recorded failure,
including an earlier account failure followed by a player failure. A stop that
precedes the player failure, an explicit unrelated stop, finite playback limits
and ownership, route, security or cleanup refusals retain their existing effect.
The shared parent budget and fresh replacement admission checks remain required.
Both new positive regressions failed before the correction; a third regression
covers the protected refusal and real-stop boundaries. This proves the callback
ordering defect, not its frequency in previous device interruptions.

The follow-up passed 2,873 JVM cases with zero failures/errors and one opt-in
skip, lint, debug assembly, Android test-source compilation and scoped checks.
Native route artifacts were rebuilt against updated main dependencies; Go tests,
both ABI dependency closures and 16 KiB alignment verification passed. The final
APK's shared debug certificate matched the required identity. APK SHA-256
`11775e449c73762b9101c8122f620c7ba051f20c8755d2f40fc1af17bf84d141`
was verified against the installed Pixel 6 package at 06:25 UTC with app data
preserved. The launcher request returned successfully; visible playback and
post-fix recovery were not observed during this deployment.

## Terminal admission attribution — 2026-11-18

The ordinary recovery build with APK SHA-256
`44959296f8b2edc27c3db7071a134beb3a565320227fa406bdf89a7c3a8403bb`
was installed in place on the same physical SHIELD (Android 11/API 30,
WebView 157.0.8103.50), preserving configured accounts and routes. Both live
feeds progressed after startup and a timing adjustment. At 03:46:25 UTC, ABEMA
was retired while its final native snapshot still reported READY, playing,
no player error and advancing rendered frames. The exposed failure was again
an earlier bare network observation; no fresh native player-error record was
present. Region and account validity were not independently inspected. This
does not establish another behind-live-window error or identify the actual
account, source, entitlement or route refusal.

The terminal-facing ABEMA continuation check now records its first closed
bootstrap-refusal category at `CACHED_ABEMA_SOURCE_PREPARE`, evaluating the
existing admission predicates once. Closed and superseded owners are excluded;
an inactive owner at this public boundary is recorded because it may indicate
revoked startup admission. Background admission checks retain their existing behavior.
Account checks, explicit terminal preparation failures and native DRM/limit
failures now use terminal attribution as well: an older bare network observation
cannot hide that current refusal. Specific HTTP, license, policy and cleanup
refusals retain precedence over conditional account refresh, and consequential
native STOPPED notifications do not replace the terminal cause. Existing retry
eligibility, verified account refresh, entitlement and cleanup checks remain
authoritative. The WebView SSL-error callback also records a closed TLS category
without retaining the error or URL. The new account-attribution regression failed before the fix.
The corrected build passed 2,823 JVM cases (zero failures/errors, one opt-in
skip), lint, Android test-source compilation and scoped repository checks. Its
debug certificate matched the shared identity. APK SHA-256
`311e849d0872b1d9c33ce49f55e4a1602ac1dc8a85346c5bae59751a812ee569`
was installed in place on the same SHIELD at 04:08 UTC and verified against the
installed package; the ordinary launcher reopened. Post-fix device recovery and
the cause of the 03:46 stop remain unverified.

## Terminal live-window recovery attribution — 2026-11-18

On that installed SHIELD build, health records at 03:02:53–55 UTC showed both
live feeds resuming and progressing after another timing transaction, including
buffered playback behind the advertised window. At 03:03:24–25 UTC ABEMA then
reported native player error 1002 and released its player. The feed exposed an
older generic network failure instead, with transport evidence 320,228 ms old;
the recovery scheduler correctly refused that stale network evidence. This was
later than the successful joint resume, not the earlier unconfirmed-seek freeze.

A regression reproduced the attribution bug: the first-only session latch hid
the current native live-window error behind a transient request failure. Explicit
current player failure 1002 can now supersede only an earlier bare network
observation. Specific authorization, policy, licence, cleanup and other hard
refusals observed before or after it retain precedence. Retryable availability
observations do not become stale retry authority; unknown terminal codes cannot
be replaced by a later 1002. Consequential player teardown's Stop event and the
default failure-finishing path do not invent a new preparation refusal.

The existing live/recent-exact-member recovery policy, retry bounds and owned
cleanup/source preparation remain in force. Mixed or misattributed player/HTTP
metadata is refused rather than granting retry authority. Original network
observations remain in the failure journal. Post-fix physical recovery remains
unverified.

Verification passed 2,816 JVM cases with zero failures/errors and one opt-in skip,
lint, debug assembly and Android test-source compilation. The stale-network/fresh
1002 regression failed before the attribution fix and passed afterward. Tests
retain hard-refusal precedence through mixed availability outcomes and concurrent
updates, the live/recent-member retry gates, and cleanup-event ordering. The shared
debug certificate matched; APK SHA-256 is
`44959296f8b2edc27c3db7071a134beb3a565320227fa406bdf89a7c3a8403bb`.
It was installed in place on the same SHIELD at 03:31 UTC, with matching installed
hash and ordinary Tachiai foreground. App data was preserved. Recovery from a
fresh native 1002 on this build still needs device observation.
At 03:32:24–25 UTC, both feeds were playing with progressing renderer counters
and no player error. This establishes a fresh successful start, not recovery
from a repeated live-window failure.

## Cached ABEMA helper evidence

Issue [#171](https://github.com/altendky/tachiai/issues/171) retains the first
proved app-owned helper failure as a typed category: timer expiry, owned
cancellation, fetch rejection before HTTP, returned HTTP refusal, bounded
response-validation refusal or unknown failure. The existing journal schema
and retention are unchanged. These categories are reported directly; no
throwable message is manufactured. A pre-HTTP rejection does not identify a
DNS, proxy or TLS cause.

The helper resets numeric HTTP status at each request and latches the first
failure before abort or teardown. Later cleanup cannot replace that evidence;
an ignored AbortSignal cannot revive an expired run. Strict native admission
accepts only canonical old four-field and new five-field projections, closed
phase/category vocabulary and coherent numeric bounds. Status and metadata
callbacks retain the original owner, epoch and deadline checks. A stale READY
cannot erase a validated failure or start native preparation. Terminal license
failure reads the same bounded metadata before completion, never after close
or by extending the exchange deadline.

Cancellation of pending helper work can retain a typed diagnostic outcome;
ordinary successful take/playback cleanup is excluded. This does not turn a
normal Stop into a recovery dialog. No exception properties, provider values,
URLs, identity or license bytes enter these projections. Missing callbacks or
renderer death may still prevent collection, and new diagnostics cannot
recover the cause of an earlier discarded error.

The cached native session also retains a memory-only preparation phase, pending
source/license flags, whether a native host was created, and the first current
worker exception's fixed category. It never reads exception messages, causes or
class names. Teardown freezes the observations before clearing pending work;
host creation and an absent exception do not establish playback readiness.

The opted-in continuous-broadcast fixture preserves helper progress even when
there is no terminal native reason. It keeps progress separate from failure,
then seals both before disposal. Bounded startup/frame/sampler timings and fixed
sampler states explain how the observation window was consumed without exporting
media positions or timeline identities. These summaries require the existing
account, owner, saved-record, clock and confirmed-cleanup proofs. The Schedule
lead fixture similarly exposes only an allowlisted runtime category and two
projection flags after its preservation and cleanup checks. None of these
observations grants playback authority or changes production deadlines.

### DASH period and break diagnostics — November 19, 2026

ABEMA can swap unencrypted periods into a protected live manifest, for example
before a broadcast or briefly during one. To show whether such a break moves a
feed's content clock or the pair alignment, cached ABEMA playback logs two
closed lines under `TachiaiCachedAbema`. Neither changes playback, admission or
the protection policy.

- `event=MANIFEST_SHAPE periods=… drmPeriods=… dynamic=… transition=…`, logged
  whenever an accepted manifest refresh changes shape. `drmPeriods` counts
  periods whose parsed tracks carry DRM initialization data, a declaration
  rather than proof of sample encryption. `transition` is the live
  protection-transition verdict, such as `SAME_PROTECTION` or `NO_DECLARATIONS`,
  or `NONE` for replays.
- `manifest=REFUSED stage=…`, logged when the bounded manifest policy refuses a
  refresh. `stage` is the closed policy stage, such as `REPRESENTATIONS` or
  `SEGMENT_RANGE`. A refused refresh is reported as `UNSUPPORTED_MEDIA`.
- `event=PERIOD_CHANGE reason=… from=… to=… periods=… jumpMs=… ad=… drm=…`, logged for every
  player position discontinuity other than a seek. A seamless period boundary
  has `reason=AUTO_TRANSITION` and a `jumpMs` near zero. `ad` is true only for
  advertisements Media3 itself recognizes, so provider-stitched breaks may still
  read `false`. `drm` reports the new period's declarations, and is left out
  once it has left the manifest; an unknown `jumpMs` is left out too.

Both lines contain only counts, indexes, closed categories and one millisecond
delta: no URL, identifier, title, key or manifest text. Read them beside the
roughly five-second `TachiaiPairOffset` drift samples, which show whether the
active alignment held across the break. The default 256 KiB log buffer is
overwritten within seconds during playback, so enlarge it first, for example
`adb logcat -G 128M`.

With in-video translation on, `TachiaiFrameText` logs each discontinuity of the
translated feed as `DISCONTINUITY reason=… from=… to=… periods=… sameItem=…
windowStart=… windowJumpMs=… previousMs=… streamMs=… elapsedMs=… movedMs=…
expectedMs=… deltaMs=… action=… resets=…` (#723, #1330). The six check fields
are left out when there was no previous measurement. `windowJumpMs` is Media3's
window-relative jump. The stream positions are the jump check's clock: the
window start time plus the position when `windowStart=KNOWN`. `deltaMs` is how
far the movement since the previous measurement fell outside what playback
explains; above 3,000 it is a jump. `action` is `RESET`, `CHECK_POSITION`,
`REBASE` (playback moving on into the next period, which never resets) or
`IGNORE`. A jump found between samples logs `POSITION_JUMP` with the same
numbers before `RESET cause=POSITION_JUMP`.

### Player failures at period boundaries — November 25, 2026

On a Pixel 6, ABEMA News live failed with player error 2000
(`ERROR_CODE_IO_UNSPECIFIED`) 22 s after an ad-to-programme manifest change,
and only Retry recovered it ([#722](https://github.com/altendky/tachiai/issues/722)).
The device log did not name the exception. These code paths produce exactly
that error at a period change and are now closed. None is proven to be the
cause of that occurrence.

- **Manifest reloads.** The player's error policy had a minimum retry count of
  zero. Media3 then failed the feed on the first live manifest refresh it
  refused as out of sync with, or older than, the previous one
  (`DashManifestStaleException`). It also failed on any manifest refresh still
  being retried when a renderer waited, as it does at a period boundary or the
  live edge. Manifest refreshes now get six reloads (about 15 s); media and DRM
  loads, and the terminal manifest policy refusal, are unchanged.
- **Retained periods.** The rewind buffer keeps periods the provider dropped
  while their media is cached ([#697](https://github.com/altendky/tachiai/pull/697)).
  Retention could skip a period whose recording was incomplete while keeping an
  older one. Media3 matches periods by position, so it refused that manifest as
  out of sync. Retained periods now leave only from the front.
- **Out-of-sync refreshes.** The manifest parser now applies Media3's
  out-of-sync rule itself. A live refresh that lost a period after its first
  one (for example an announced ad period the provider withdrew) is refused as
  a retryable load error. It does not replace the declared media or the
  retained periods while the player keeps playing the previous manifest. Each
  refusal logs a closed `manifestOutOfSync` line under `TachiaiCachedAbema`.

Cached ABEMA playback logs a closed `playerFailure` line under
`TachiaiCachedAbema` before `native=PLAYER_FAILED`:
`playerFailure code=… name=… source=… manifestStale=…`. `name` is the
Media3 error-code constant, or `REDACTED` for one over 40 characters
(#1316). `source` is `SOURCE`, `RENDERER`, `DRM`,
`UNEXPECTED`, `REMOTE` or `UNKNOWN`; any license or DRM-session exception
reads `DRM`. `manifestStale` is true when the feed failed because its live
manifest refreshes kept being refused as out of sync or older than the previous
one. The exception class chain is no longer logged (#1316): class names are
not closed values.
The viewer's `failure=` line under `TachiaiPrototype` adds the same fields,
`periodBoundaryAgeMs` (time since the player crossed a period or the live
period count changed, left out when unknown) and the automatic-recovery
decision. No message, URL,
header, token or response body is logged.

A live feed that was playing and fails with 2000 from its source is retried
automatically. This applies within 60 s of a period boundary, or after a refused
manifest at any time. It uses the existing bounded backoff: at most three
attempts per incident, six in ten minutes, then Retry. TLS or cancellation
evidence, and HTTP rejections other than 404, 408, 429 and 5xx, refuse it at
any age.

## ABEMA account lease loss during playback — 2026-11-26

A playing ABEMA feed on the `tachiai-dev` emulator failed with
`ABEMA_ACCOUNT_UNAVAILABLE` beside a sibling feed's startup, during account
renewals, and once at grant adoption with `autoRecovery=SKIPPED`
([#729](https://github.com/altendky/tachiai/issues/729)). These are emulator
observations only.

`ROUTE_CHALLENGED purpose=PLAYBACK` is not a refusal of a valid lease. It is
the ordinary 407 answer to a CONNECT that carries no credentials. It is
reported once per refusal window, which in practice marks the first connection
of a new playback route. During a playing feed the only producer of
`ABEMA_ACCOUNT_UNAVAILABLE` is the cached session's account check. That check
fails when the account client in the viewer process stops being current.

Source analysis found one concrete race. A renewal adopted while a consumer's
account acquisition was still validating the previous saved record cancelled
that validation, and the consumer failed. A feed's automatic retry after a
first failure hits this when it starts just before adoption. Its second
account failure in the same incident then gets `SKIPPED`, because each
incident allows one account refresh, reset only by 60 s of healthy playback.
Now, when the store has directly replaced that record with a later grant for
the same account, the acquisition validates the renewed record once within its
original deadline. It still checks the profile and email registration. Another
account, a rollback, Forget, or a second renewal during the retry still fails
closed.

The first loss in each incident is still unexplained. Closed lines under
`TachiaiAbemaAccount` now name it on the next occurrence:

- `client=LEASE_LOST cause=… playback=… continuous=… acquired=… ageMs=…`,
  logged in the viewer process when an acquired lease stops. Causes are
  `SERVICE_REVOKED`, `SERVICE_CLOSED`, `CHECK_REFUSED`, `REPLY_TIMEOUT`,
  `SEND_FAILED`, `BINDER_DIED`, `SERVICE_DISCONNECTED`, `BINDING_DIED`,
  `SESSION_EXPIRED`, `SCOPE_LOST`, `CLOCK_ROLLBACK`, `GRANT_EXPIRED` and
  `POISONED`.
- `service=LEASE_REVOKED` and `service=CHECK_REFUSED`, logged in the main
  process with the same fields. Causes are `ENDED`, `SESSION_EXPIRED`,
  `LEASE_LOST`, `BUSY`, `TIME_LIMIT` and `DURABLE_REFUSED`.
- `owner=PROOF_REVOKED cause=… attachments=…`, logged when the shared account
  proof that every playing feed leases is dropped. `attachments` counts its
  consumers. Causes are `GRANT_EXPIRED`, `CLOCK_ROLLBACK`,
  `STORE_CHANGED store=…`, `DURABLE_OWNER_MISMATCH routeRefusal=…`,
  `DURABLE_READ_FAILED store=…`, `DURABLE_STORE_MISMATCH`,
  `DURABLE_PROOF_LOST`, `DURABLE_OWNER_CHECK_FAILED`, `OWNER_RETIRED routeRefusal=…`, `OWNER_CLOSED` and
  `INVALIDATED`. Since #1330 the detail is its own field after the cause
  (`routeRefusal` was `route`).
  - `store` names the latest account-store change: `REPLACED`, `ROLLED_BACK`,
    `FORGET`, `FORGET_PENDING` or `STORAGE_FAILED`.
  - `routeRefusal` names why the owner's route binding first refused:
    `POOL_CHANGED`, `READ_FAILED`, `OWNER_CHANGED` or `INVALID_PROOF`. `NONE`
    means the binding itself was not refused, for example a poisoned instance.
  - Detaching the last consumer is ordinary teardown and logs nothing.
- `owner=VALIDATION_RENEWED`, logged when an acquisition follows a renewal
  published during its validation. `owner=DURABLE_RENEWED` is the same for a
  held lease's durable check (see below).
- `event=ACCOUNT_REFUSED selection=… routeCurrent=… budget=… active=… deadline=…` under
  `TachiaiCachedAbema`, logged once per session when its account check fails.
  It shows which part of the session's own scope had lapsed.

None of these lines contains an account, route, host, token or response value.
No admission, entitlement or route check is relaxed. The candidates for the
first loss, in order:

1. A transient protected read in the main process (account store or route
   registry) during a durable check. This is treated as a revocation of the
   shared proof (`DURABLE_READ_FAILED`, `DURABLE_OWNER_MISMATCH routeRefusal=READ_FAILED`
   or `OWNER_RETIRED routeRefusal=READ_FAILED`). Renewal and a sibling feed's startup
   both add concurrent reads of these stores.
2. A durable check that misses the 5 s reply deadline under that same load
   (`REPLY_TIMEOUT`, or `CHECK_REFUSED` with `TIME_LIMIT`).
3. A wall-clock step on the emulator (`CLOCK_ROLLBACK`).

The adoption-time failure points to an owner-level loss rather than a
client-only one: the retry had no cached proof to reuse.

Capture `TachiaiAbemaAccount`, `TachiaiCachedAbema`, `TachiaiPrototype`,
`TachiaiAbemaRenewal` and `TachiaiRouteEngine` together for the next
reproduction.

### Two named losses — 2026-11-26

The diagnostics above named both losses in the next emulator incident. Two
ABEMA feeds were playing through a `renew-job-network` renewal.

**`client=LEASE_LOST cause=REPLY_TIMEOUT`.** The shared proof survived. In the
3 s before the loss, both processes waited 250–444 ms at a time on the
provider-instance and connection-profile store locks, which a durable check
reads repeatedly. The client also measured its 5 s reply budget from when the
caller *began*, including time queued behind its own earlier checks. A check
dispatched after a long queue had little time left, and its timeout revoked a
healthy lease.

Now:

- Each dispatched check has its own reply budget, counted from dispatch.
- The service bounds a durable check at 10 s, and the client waits 12 s for
  its verdict.
- A caller that queued behind other checks adopts an accepted check that was
  dispatched after it began. That check's service-side reads are no older
  than the caller's own would be, so it stands on the same evidence, and the
  queue no longer multiplies the work.
- A refusal, a lost lease or an expired service bound still revokes the lease.

**`owner=PROOF_REVOKED cause=DURABLE_STORE_MISMATCH`.** This came 82 ms before
the renewal's adopted `SUCCESS`, and it revoked the proof for both feeds. A
durable check on a held lease had read the store just before the adoption, so
its later comparison saw a changed revision.

Now, when the store has directly replaced exactly the record that check read
with a later grant for the same account, the check repeats once against the
renewed record. It logs `owner=DURABLE_RENEWED`. A different account, a
rollback, Forget, or a second renewal during the repeat still revokes the
proof.

The `autoRecovery=SKIPPED` that followed was the existing one-refresh-per-
incident budget. The feed had recovered from the first loss only 12 s
earlier. The budget is unchanged.

### Owner store reads per media request (#745) — 2026-11-26

After #744, a 35-minute emulator run with two ABEMA feeds and 13 renewals
showed no lost lease. ART still logged 250–999 ms lock waits on
`ConnectionProfileStore` and `ProviderInstanceStore`. They were held by
`abema-account-access` and `abema-account` in the main process, and by
`ExoPlayer:Loader` in the viewer.

Each media request checks the route owner in the viewer, and the main process
checks it again in the request's durable account check. Each owner check read
both stores twice, the route pool's stability check. A durable check makes two
owner checks, so it made eight keystore decryptions, each under the store's
process lock and cross-process file lock.

Now an owner check that matched keeps its verdict. The verdict records the
exact encrypted record it decoded from each store. Each later check re-reads
those records under the same locks, without a key or decryption. Every write
uses a fresh random IV, so a committed change by any process gives a different
record. That change, a missing registry (the legacy view), a read failure,
or 30 s without a full read makes the next check decrypt and decode again.
The verdict holds only the captured owner or its proof, never store plaintext.

The account grant store, its revision checks and the renewal-successor rule are
unchanged. Forget, rollback, account replacement, a route or profile change, and
renewal adoption still take effect for the next request. The verdict is
used by the main process's account binding (durable checks and account request
gates) and by the viewer's per-request playback ownership checks. #752 extends it
to the other repeated owner readers (below).

Closed counters measure it. Each group covers at least a 30 s window and holds
only fixed names, counts and milliseconds. Since #1320 the core's diagnostic line
writes one line per counter, each led by its group and window:
`owner=CHECK_STATS windowMs=… stat=CHECK count=… totalMs=… maxMs=…` for a
timed counter, `… stat=REFUSED count=…` for a count and
`… stat=QUEUE_DEPTH peak=…` for a peak. The counters below are named as they
are written in `stat`:

- `media=ADMISSION_STATS`, with `REFUSED` and `ADMISSION` (timed), under
  `TachiaiCachedAbema` (viewer): media requests and the time their admission
  checks took.
- `client=CHECK_STATS`, with `DISPATCHED`, `COALESCED`, `REFUSED` and `CHECK`
  (timed), under `TachiaiAbemaAccount` (viewer): lease checks, and whether
  each sent a `CHECK` or adopted a later accepted one.
- `owner=CHECK_STATS`, with `REFUSED`, `QUEUED` (timed) and `CHECK` (timed),
  under `TachiaiAbemaAccount` (main): durable checks served.
- `store=PROVIDER_INSTANCES` and `store=CONNECTION_PROFILES` under
  `TachiaiStoreReads` (each process): `READ`, `REVISION` and `WRITE` lock uses,
  each timed as `…_WAIT` (until both locks are held) and `…_HOLD`.
- `routeOwner=VERDICT_STATS`, with `HIT`, `FULL` and `UNCACHED`, under
  `TachiaiStoreReads`: owner checks answered from a held verdict, fully read
  and kept, or fully read and not kept.

Capture `TachiaiStoreReads` together with the tags listed above.

### Settings and remaining owner readers (#752) — 2026-11-26

In the #745 emulator check, opening a provider's settings during playback made
the main process read both stores fully 427 times in one 30 s window. The
settings screens themselves read once when they resume. Compose code reads
neither store. The reads came from the ABEMA catalog that the provider details
screen loads. Its owner check read both stores twice on every call. It runs
before each catalog request and publication, before and after every 8 KB read of
a response, and in every My List and History gate. One channel-list fetch makes
about 200 such checks.

That catalog check now uses the #745 revision verdict, as do these readers:

- Route startup's pool check, keyed by the captured pool's proof.
- The approval browser's owner watch, which runs every second and on every
  intercepted request. The browser's process also logs `TachiaiStoreReads`.
- The metadata runtime's owner check.
- The Twitch catalog connection's owner check. A committed all-System pool still
  takes its one-record read (see below), now only when its registry record changes.

The verdict rules are the #745 ones. A store change takes effect at the next
check, and only a match is kept. A unit harness with 200 checks of one owner,
each decryption costing 10 ms, shows the difference
(`settingsCatalogFetchCostBeforeAndAfterRevisionVerdicts`):

| | Instance decryptions | Profile decryptions | Time |
| --- | --- | --- | --- |
| Before | 400 | 400 | 8.4 s |
| After | 2 | 2 | 0.05 s |

The hit path still takes both locks, so each check now costs two short revision
reads instead of four decryptions.

Media admission splits into closed timings. These timed counters add to the
groups above:

- `media=ADMISSION_STATS`: `SELECTION`, `ROUTE`, `ACCOUNT`, `AVAILABILITY`,
  `PREMIUM` and `CHASE`. Each is the time of that step of a media request's
  admission. `ACCOUNT` is the viewer's lease check.
- `client=CHECK_STATS`: `LOCK_WAIT` (waiting behind this feed's other lease
  check), `SEND_HOP` (the viewer's main looper before sending `CHECK`),
  `DISPATCH` (sending until the reply wakes the worker), `REMOTE` and
  `REPLY_HOP` (the reply waiting for the viewer's main looper). #770 moved both
  hops off that looper (below).
- `owner=CHECK_STATS`: `RECEIVE_HOP` (`CHECK` waiting for the main process's
  main looper, which the settings screens also use), and `REPLY_HOP` (the
  finished check waiting for it again before replying). #770 moved both to a
  service thread.

Binder transit is the part of `DISPATCH` that the service's `RECEIVE_HOP`,
`QUEUED`, `CHECK` and `REPLY_HOP` don't cover.

`FailureJournal` writes each record synchronously under a process lock and the
journal's file lock. Each write rewrites the file and syncs it. At Stop, several
loader threads and the viewer's main thread report at once, so they queue behind
each other's syncs. That queue is the 0.2–1.6 s wait. Media3 interrupts a loader
thread when it cancels its load, and an interrupted thread can't take the
journal's interruptible file lock. That report then fails, and the reporter logs
`event=JOURNAL_UNAVAILABLE` instead. A unit check confirmed it: an interrupted
reporter's record is not written, and the fallback runs. The journal isn't
changed here. Making interrupted callers wait for the lock would hold cancelled
loaders, and release, behind that queue. Writing asynchronously could lose a
record when a recovery restart ends the process.

### Store reads outside the store locks (#771) — 2026-11-27

In the #752 emulator check, opening Providers during two-feed playback pushed
one media admission to 10.4 s. The Providers screen's load held the
connection-profile store's locks for 5.7 s during one full read, and a durable
check's revision read waited 5.6 s behind it
([#771](https://github.com/altendky/tachiai/issues/771)).

A revision read takes the same process lock and cross-process file lock as a
full read. An unlocked read of the record isn't safe, because `AtomicFile` can
restore a backup or delete a writer's new file. A full read held both locks
for the keystore key lookup, the decryption, the parse of every record and,
for the Routes, Providers, provider details and source settings screens, the
WireGuard public-key derivation of every saved route.

Now a read of either store holds the locks only while it reads the encrypted
record. It decrypts and decodes after releasing them, so revision reads,
other readers and writes no longer wait behind that work. The read still
returns exactly the record it read, with that record's revision, so a verdict
kept from it names the old record. A write committed meanwhile changes the
revision, and the next check reads fully. Writes still read, decode and write
under the locks. A missing registry's legacy view is still built under them.

Providers needs one read of each of the two stores, which it already made.
Only the Routes screen shows public keys, so the other screens no longer
derive them.

`store=PROVIDER_INSTANCES` and `store=CONNECTION_PROFILES` add two timings
after a read's locks are released: `decrypt` (the key lookup and decryption)
and `decode` (parsing and the caller's selection). `readHold` now covers only
the record read.

### Lease checks off the viewer's main looper (#770) — 2026-11-27

In the #756 emulator check, with two ABEMA feeds playing, the viewer's lease
check was 85–95% of media admission time. Its two hops onto the viewer's main
looper, `sendHop` and `replyHop`, were the largest part, at 70–167 ms per check.
The check never needed that looper. Sending a `Messenger` message is a one-way
binder call that any thread can make, and the reply only wakes the waiting worker.

The viewer's lease client now:

- Sends `ACQUIRE` and `CHECK` from the media request's worker. The live check
  and the send happen together under one send lock. Revocation before unbinding
  and the final `CLOSE` take the same lock. So the service never receives an
  operation after the `CLOSE` that ended its lease.
- Receives replies on one process-wide reply thread
  (`abema-account-reply`), not the main looper. A reply applies only to the
  exact pending sequence and kind while the lease is live. A reply that arrives
  after the feed stopped, or after its caller gave up, changes nothing. A
  `CLOSED` notice revokes at once, as before. Unbinding, binder-death handling
  and the connection object stay on main.

The lease service in the main process (`AbemaAccountAccessService`) also
handled every message on its main looper. It received `CHECK` there
(`receiveHop`) and posted each finished check back there before replying
(`replyHop`), along with every session's 100 ms validity pulse. Settings
screens compose on that looper. In the #771 emulator run, `receiveHop` reached
2.6 s while provider details opened. The service now runs its messages, sessions,
pulses and replies on one dedicated thread (`abema-account-service`). That
thread owns the session state the main looper owned, in the same order. Only
the thread changed.

The lease, binding and release rules are unchanged: sequence checks,
coalescing, revocation on an unconfirmed check, `CLOSE` and cleanup
confirmation.

Each feed has its own lease client and its own check lock, so `lockWait` is a
wait behind the same feed's other media request, never behind the other feed.
In that #771 window, `lockWaitMaxMs=5472` matched `dispatchMaxMs=5461`: a
request waited for its own feed's slow check. The two feeds do share parts of
the main process:

- Before this change, its main looper: both feeds' `CHECK` and reply hops.
- The service's four check workers (`queued`).
- The grant store's disk monitor and the store locks, inside the durable check
  (`check`).

The `client=CHECK_STATS` fields keep their names. Their meanings change:

- `sendHop` is the time until the `CHECK` has left the worker. It is no longer a
  looper wait.
- `replyHop` is the reply's wait for the reply thread.
- `remote=… remoteMs=… remoteMaxMs=…` is new. It is `dispatch` less both hops:
  binder transit plus the owner's `receiveHop`, `queued`, `check` and
  `replyHop`.

On an older build, `dispatchMs − sendHopMs − replyHopMs` gives the same split.
The `owner=CHECK_STATS` `receiveHop` and `replyHop` keep their names too. They
are now waits for the service thread, not the main looper.

## Viewer main-thread steps at Stop and feed start (#769) — 2026-11-27

In the #758 emulator check, the viewer process's main thread skipped 33–75
frames at every Stop and when feeds started. Each timed main-thread step now
logs one closed line under `TachiaiViewerMain`:

```text
viewer=MAIN_STEP step=<name> ms=<n>
```

The line holds only the fixed step name and its milliseconds. Since #1320 the
core's diagnostic line writes it, so the step names below are written in
capitals: `step=PLAYER_RELEASE` for `playerRelease`. Work on any other
thread is not logged. Capture it with the `Choreographer` lines from the same
process (`-s TachiaiViewerMain:* Choreographer:*`). A step that ends just
before a `Skipped N frames` line is the step that held the thread.

| Step | Main-thread work |
| --- | --- |
| `stop` | All of Stop, until the picker is shown again. |
| `stopPicker`, `stopRefreshSetup` | Showing the picker, and queueing its setup read. |
| `pickerOrientation`, `pickerSystemBars`, `pickerDetachViewer`, `pickerCompose` | Within `stopPicker`: releasing the viewer's landscape request, restyling the system bars, removing the viewer's views from the window, then showing the kept picker again and updating it (#790). |
| `dispose` | The whole viewer teardown. It also runs when a new viewer opens. |
| `disposeSavePositions`, `disposeMediaSession`, `disposeStartupScopes` | Queueing replay position writes, closing the TV media session, retiring startup scopes. |
| `disposeSurfaces` | Detaching players from their surfaces, before the feeds close. |
| `disposeFeeds` | Closing each feed: its session, the player's pause and stop, and its helper teardown. |
| `disposeViewer`, `disposePlayback`, `disposeRoutes` | Ending the viewer's views, closing the pair controller, releasing routes. |
| `helperDestroy` | Destroying a feed's WebView helper. |
| `playerRelease` | `ExoPlayer.release()`. It runs after Stop returns, once the cleanup worker has closed the transport. |
| `stopProxyClear` | Starting the WebView proxy clear. |
| `startSetupView`, `startCreateViewer` | The preparing screen, and building the viewer and its player views. |
| `startRouteInstall` | Installing the WebView route. |
| `startFeedSession` | Constructing a feed session. For ABEMA, that includes `startWebView` and `startBrowserConfig`. |
| `startFeedPrepare` | Starting a feed's preparation. |
| `startPlayer` | Building a feed's native player. |
| `startSlotBind` | Binding a prepared player to its slot and surface. |
| `startPlay` | Starting playback of ready feeds. |

`ExoPlayer.release()` blocks the thread that calls it, here the viewer's main
thread. It waits until the playback thread has disabled and reset the
renderers, released their codecs and released the media source. Two feeds meant
two waits. Native cleanup now calls `stop()` first, right after the player's
pause and mute. `stop()` asks the playback thread for the same reset without
waiting for it. The reset then overlaps the cleanup worker's transport close.
That worker then waits, for at most 1 s, until the playback thread has handled
the stop. Only then is `release()` posted to main, and little is left for it to
wait for.

Detaching a player's surface also blocks main, until the playback thread has
applied the change. Behind a `stop()`, that wait would include the whole reset.
Stop therefore detaches the surfaces before it closes the feeds.

`release()`, its 500 ms timeout, the #730 late-release evidence and the
cleanup receipt's confirmation are unchanged. If the stop fails or the wait
lapses, `release()` does the remaining work as before. Synchronous cleanup on
the main thread, such as a construction rollback, never waits for the stop.

### The picker stays composed behind the viewer (#790)

`pickerCompose` was 147–303 ms at Stop, because returning from the viewer
composed the whole picker again. Opening the viewer had replaced the picker's
view, which ended its composition.

The picker's view now stays in the window while the viewer is in front. It is
hidden, so it is not drawn and takes no focus or accessibility, and the viewer's
views are added over it. At Stop, `pickerCompose` shows it again and passes its
new values. The recomposition then runs in the next frame, so it is counted in
the `Choreographer` lines, not in `pickerCompose`. The first picker, and one
after the Activity is recreated, is still composed new.

The picker looks and acts as a new picker did. When the viewer covers it, and
again when it returns, it starts its own state over: the Episodes page and
menus close, the lists scroll to the top, and A/B show the Activity's current
choices. The Episodes page therefore stops loading, and stops taking Back,
behind the viewer. Shown again, the picker view is not handed focus. On TV,
focus enters at Routes, Providers or the first assignment, not at the control
that had focus before the viewer opened.

## Replay resume loading — 2026-11-26

On the `tachiai-dev` emulator, a replay joining a playing replay pair at a
mid-episode saved position failed in 6 of 8 joins. Each failure came 8.3–9.1 s
after `READY` with `failure=PLAYER_FAILED`, no player failure record and
`autoRecovery=SKIPPED`, while the player was still buffering at the saved
position ([#747](https://github.com/altendky/tachiai/issues/747)). A fixed 8 s
wait from the resume seek had expired, and it was reported as a player error.

The wait now follows loading progress. Each increase of the player's buffered
position since the seek restarts an 8 s stall window. A resume that makes no
progress for 8 s, or has not arrived 30 s after its seek, fails as
`PREPARATION_TIMEOUT` ("The feed did not finish preparing in time.") with
Retry. That reason keeps its existing automatic-recovery rule: it continues
an automatic recovery attempt's bounded backoff, but never starts one. This
applies to every resume seek: a first start, Retry, automatic recovery and a
route switch.

Closed lines under `TachiaiPrototype` record each resume:
`slot=… replayResume=SEEKING saved=…` when the seek is issued, then
`replayResume=AT_TARGET`, `STALLED` or `TIMED_OUT` with
`elapsedMs=… progressAgeMs=… progressCount=…`. `progressCount` counts the samples whose
buffered position increased. No position, item identity, URL or host is
logged.

The live initial catch-up wait (`LIVE_POSITION_FAILED`) has the same shape: a
fixed 8 s wait from its seek to the live default position, checked while the
player may still be buffering. It is unchanged, because live positions are
relative to a moving window and no failures from it have been observed.

## Failure journal writer (#757) — 2026-11-26

Each failure record used to be written synchronously by the reporting thread,
under a process lock and the journal's file lock, with a file rewrite and a
sync. At Stop, several loader threads and the viewer's main thread reported at
once and waited 0.2–1.6 s behind each other's syncs. Media3 cancels a load by
interrupting its loader thread, and an interrupted thread can't take the
interruptible file lock. That record was lost and the reporter logged
`event=JOURNAL_UNAVAILABLE`
([#757](https://github.com/altendky/tachiai/issues/757)).

Each process now has one journal writer. A reporting thread still reduces the
error to its closed record on its own thread, then hands that record to the
writer's bounded in-memory queue (256 records) and returns. It doesn't wait for
file I/O, take the file lock, or clear its interrupt. The writer's own thread
applies queued records in order, at most 32 per batch, with one journal read,
replace and sync per batch. The result is the same journal that the same
records written one by one would produce. Player release and cancelled loaders
therefore never wait on journal I/O, so the player release deadlines
([#731](https://github.com/altendky/tachiai/issues/731)) are unaffected.

A full queue drops the new record and logs `event=JOURNAL_DROPPED`. A batch
that can't be written is retried record by record, and each record that still
fails logs `event=JOURNAL_UNAVAILABLE`, as before. Invalid existing history is
still left untouched.

The queue lives only in memory. Recovery restart (`restartPrototypeProcess`)
waits up to 1 s for records already reported, after finishing the Activity and
before terminating the process. A flush that runs out of time or fails doesn't
stop the restart. If the process dies any other way, records still queued can
be lost. A record normally stays queued for about one batch's sync; `pending`
below measures it.

The journal's v1 format, contents, capacity and seven-day retention are
unchanged, and existing files are read as before.

Closed counters under `TachiaiFailure`, in the #745 `OperationStats` form, give
only fixed names, counts and milliseconds, one line per counter (#1320):

```text
journal=FAILURE_WRITER windowMs=… stat=QUEUED count=…
journal=FAILURE_WRITER windowMs=… stat=QUEUE_DEPTH peak=…
journal=FAILURE_WRITER windowMs=… stat=WRITE count=… totalMs=… maxMs=…
```

The counts are `QUEUED`, `DROPPED`, `BATCHES`, `WRITTEN`, `LOST`,
`FLUSH_TIMEOUT` and `FLUSH_PENDING`; `QUEUE_DEPTH` is the deepest queue seen in
the window; `WRITE`, `PENDING` and `FLUSH` are timed. `WRITE` times each batch's
journal I/O. `PENDING` times each record from hand-off until it was written or
lost. `FLUSH` times the restart's wait. Counters that didn't occur are left out.
The lines are logged every 30 s while records keep arriving, once the writer has
been idle for 5 s, and at each flush.

JVM tests cover an interrupted reporter, a report made by a loader thread while
its load is cancelled, concurrent reporters while the writer is blocked, batch
equivalence, a full queue, storage failures, a bounded flush, and records that
are durable when a recovery restart terminates the process.

## Startup cleanup gate (#764) — 2026-11-26

On a Pixel 6, ABEMA's provider details stayed on "Waiting for connection
cleanup" after an account check ended in `CATALOG_AUTH_REQUEST`, and Retry
couldn't clear it ([#764](https://github.com/altendky/tachiai/issues/764)).
A screen that starts a provider connection retires its startup scope when it
pauses or reloads. The next start waits until every retired scope for that
provider instance confirms cleanup. A scope that doesn't confirm poisons the
instance until the process ends, and every later wait returns
`CLEANUP_UNCONFIRMED` at once.

The stuck scope's remaining lease was the admitted ABEMA channel catalog. When
provider details pauses, it closes its stream controller first, and the
controller closes that catalog on an IO worker. The scope's cleanup worker then
found the catalog already closing and read its close receipt once, before that
close had finished. A close still running counted as unconfirmed. Leaving
during an account check also cancels that check, which is journaled as
`CATALOG_AUTH_REQUEST`. The catalog's close then also releases its account
attachments, which may widen the window; that part is inferred from code, not
seen on the device. The account check's own failure path doesn't hold a
startup lease.

The catalog's close receipt now waits up to 3 s for a close already running on
another thread, and for a cancelled channel request to release its route. A
close that doesn't finish in time, a close that throws, or a request whose
cleanup failed still leaves the receipt false, and the instance stays
poisoned. A late finish never turns that receipt true. The Twitch startup
connection closes its own resources before reading its receipt, so it doesn't
have this race. Its account actions use a separate connection, and they reach
the startup scope only through a cleanup failure.

Closed lines under `TachiaiStartupCleanup` record the gate. No instance, route,
account or provider value is logged:

- `startupCleanup=POISONED cause=… [scope=…] retired=… poisoned=…`, once for
  each retired scope that becomes poisoned. `cause` is `SCOPE_UNCONFIRMED` (the
  scope reported its own unconfirmed cleanup), `CLOSE_UNCONFIRMED` (its close
  finished without confirming), `CANCEL_FAILED`, `QUEUE_REJECTED` (the
  cleanup worker refused the close) or `DEBUG_FAULT` (the debug
  `startup-cleanup-fault` trigger). `scope` gives the scope's first reason:
  `LEASE_CLEANUP` (a lease's close didn't confirm), `LEASE_CANCEL` (a lease's
  cancellation signal failed), `ATTEMPT` (a startup attempt reported
  unconfirmed cleanup), `LATE_LEASE` (a resource arrived after its attempt had
  ended) or `QUARANTINED` (the instance was already poisoned). `retired` and
  `poisoned` count that instance's retained scopes.
- `screen=PROVIDER_DETAILS|MANAGE_STREAMS service=… admission=… waitedMs=…`,
  when the screen's wait returns `CLEANUP_UNCONFIRMED` or `DEADLINE` (45 s)
  instead of `READY`. `service` is the provider type, such as `ABEMA`. For
  `CLEANUP_UNCONFIRMED`, the page offers a restart
  ([main flow and settings](prototype-ux.md#main-flow-and-settings--october-16)); a failed restart is
  journaled as `RECOVERY_RESTART`.

JVM tests close the catalog on another thread while the scope retires, and
cancel a channel request that releases its route afterwards. Both confirm, and
the next wait returns `READY`. A close that stays blocked past the wait, a
close that throws, and a transport cleanup failure still poison the instance,
including after they later finish.

## Account lease ends during early viewer preparation (#783) — 2026-11-27

In the #772 emulator check, a Stop about 2–3 s after the viewer opened, while
the feeds' ABEMA account check ran, ended in "Playback recovery required"
(`FEED_CLEANUP_UNCONFIRMED`). ABEMA then stayed unusable until the app was
force-stopped ([#783](https://github.com/altendky/tachiai/issues/783)). The
second report's `ABEMA_ACCOUNT_CLEANUP_FAILED` came after the first, while
the main process still held that poisoned instance. Every acquisition is
refused as `CLEANUP_FAILED` from then until the main process ends.

What the code shows:

- Each feed's lease session in the main process ends by waiting for its own
  work and its owner attachment to confirm cleanup. After a Stop during
  acquisition, that includes the shared validation finishing. That
  validation can be inside a store read or a route teardown, and neither can
  be interrupted. In the #771 run on the same host that day, a store read held
  its locks for 4.4 s.
- The wait was bounded by `IPC_MS` (5 s). If it ran out, the session poisoned
  the instance in the main process, even though the validation would have
  finished.
- The viewer's client waited the same 5 s for `CLOSED`, counted from before
  the service's wait began. So a service end confirmed late inside its own
  bound still reached the viewer as unconfirmed.
- Session ends ran on the 2-thread pool that account readiness cancellation
  shares, so the two feeds' ends and a cancelled readiness check could queue
  behind each other.

Now:

- A session end waits up to `END_MS` (10 s) on its own thread.
- The client waits `CLOSE_REPLY_MS` (12 s) for `CLOSED`, longer than the
  service's bound.
- Both stay inside the viewer's 20 s cleanup deadline.

A wait that still runs out, an end that can't run, and any other unconfirmed
cleanup still poison the instance until the main process ends, as before. A
late finish never clears it.

Closed lines under `TachiaiAbemaAccount` name each outcome. They carry no
account, route or instance values:

- Main process:
  - `owner=SESSION_END result=… waitedMs=…`, once per lease session. `result`
    is `CONFIRMED`, `JOBS_RUNNING`, `ATTACHMENT_UNCONFIRMED`, `INTERRUPTED`,
    `CLOCK`, `REJECTED` or `DEBUG_FAULT`. `waitedMs` is left out when no wait
    was measured.
  - `owner=INSTANCE_POISONED cause=SESSION_END|TRANSPORT_CLEANUP|ATTACH_ROLLBACK`
    when the main process poisons the instance.
  - `owner=TRANSPORT_POISONED stage=OPEN_ROLLBACK|TEARDOWN|CLOSE part=…` for the
    owned account transport. `part` is `BACKEND`, `CONSTRUCTION`,
    `HTTP_OR_ROUTE`, `EGRESS` or `REQUEST_BUSY`.
- Viewer: `client=CLEANUP_UNCONFIRMED cause=CLOSED_TIMEOUT|SERVICE_UNCONFIRMED|POISONED`.

JVM tests cancel a two-consumer acquisition at each of its stages: every owner
check, the profile request, the transport close and the transport cleanup
check. Each ends with confirmed cleanup, an idle owner and a working next
acquisition. Other tests cover the session end's wait: a validation that
finishes after the old 5 s bound still confirms, while work that never
finishes, a backward clock or an interruption does not.

A poisoned account instance now reaches the existing Restart recovery instead
of "could not be renewed" or "Connection unavailable". The ABEMA account code
registers its poison with the startup cleanup gate (#764), so that gate
reports `CLEANUP_UNCONFIRMED` for the instance:

- Provider details and Manage streams show the #764/#767 notice, "Connection
  cleanup could not be confirmed. Restart Tachiai before using this provider
  again. Saved app data will be kept.", with its Restart.
- ABEMA readiness reports `CLEANUP_UNCONFIRMED`. Watch and a feed's retry show
  the same text, and the journal records `ABEMA_READINESS_CLEANUP_UNCONFIRMED`.

A late finish still never clears the poison; only the main process's restart
does. A quarantine source that throws counts as poisoned.

Debug builds can force the account poison from the shell:
`adb shell content call --uri content://net.fstab.tachiai.debug.startup-cleanup-fault --method account-poison-next`.
The next lease session end in the main process is then reported as
`DEBUG_FAULT` and poisons its instance. The real cleanup still runs. `clear`
disarms it.

On the emulator after this change, 1 of 16 early Stops still ended in "Playback
recovery required". Every lease end for that Stop confirmed, but the viewer
journaled `FEED_CLEANUP_UNCONFIRMED` 0.4 s after the Stop with no earlier
cause. Several parts of a cached ABEMA feed's cleanup had set its failure flag
without recording anything. Each now names itself once:

- Logcat: `cachedCleanup=UNCONFIRMED part=…` under `TachiaiCachedAbema`.
- Journal: stage `CACHED_ABEMA_CLEANUP`, category `CACHED_CLEANUP_<part>`.

The parts are the session's native transport receipt; the bundle and source
request disconnects and closes; the configured slot's subscription-profile read
(`SLOT_PROFILE_READ`, `SLOT_PROFILE_FINAL`, `SLOT_PROFILE_CANCEL_REJECTED`);
the native player receipt and its dispatch; the transport cancellation and final
close; the helper's dispatch and destroy; the account lease client; and any
`finish` stage.

The viewer's cleanup coordinator also keeps the run's first cause. It journals
that cause as the category of the poison record, such as
`FEED_CLEANUP_UNCONFIRMED` with `VIEWER_CLEANUP_FEED_KNOWN_FAILED`, and logs it
as `viewerCleanup=UNCONFIRMED cause=…` under `TachiaiPrototype`. The causes are
`CANCEL_PREPARATION`, `PREPARATION_UNCONFIRMED`, `FEED_CLOSE`,
`FEED_KNOWN_FAILED`, `FEED_UNCONFIRMED`, `HELPER_DESTROY`, `HELPER_UNCONFIRMED`,
`ROUTE_RETIRE`, `ROUTE_CLOSE`, `PROXY_CLEAR` and `TIMEOUT`.

An account HTTP connection whose close isn't confirmed logs
`accountHttp=CLEANUP_UNCONFIRMED stream=… disconnect=…`. Each half is `OK`,
`NONE` (no body stream), `THREW`, `TIMEOUT`, `REJECTED` (its cleanup thread
refused the task) or `REENTRANT`.

On the next emulator run, these lines named the cause on the fourth early
Stop: `accountHttp=CLEANUP_UNCONFIRMED stream=REJECTED disconnect=REJECTED`,
then `cachedCleanup=UNCONFIRMED part=SLOT_PROFILE_READ` and
`viewerCleanup=UNCONFIRMED cause=FEED_KNOWN_FAILED`. Both feeds were configured
slots, and both were reading their subscription profile when the Stop came.
Their two connection closes each start a stream close and a disconnect
together, because the stream close can block until the disconnect runs. The
process-wide cleanup pool had 2 threads and a 2-task queue, so it refused the
extra closes, and a refused close counts as unconfirmed.

That pool now runs every close at once on its own thread, with no queue, up to
32 running together. A close beyond that limit, or one that throws or times
out, still fails closed.

## Collecting one device's evidence

Verify the requested device before collecting. For the persistent emulator,
check both the reported AVD name and path:

```sh
adb -s emulator-5580 emu avd name
adb -s emulator-5580 emu avd path
```

They must identify `tachiai-dev` and its owned data directory as described in
[the development-device guide](android-development.md). Then collect only this
journal through the strict validator from the repository root:

```sh
set -o pipefail
adb -s emulator-5580 exec-out run-as net.fstab.tachiai cat no_backup/failure-diagnostics.tsv | uv run scripts/failure-diagnostics.py
```

The collector validates size, vocabulary and record relationships before
printing the validated TSV. It reads the vocabulary from the shared core's
conformance vectors (`conformance/diagnostics/failure-journal-vocabulary.json`
and `conformance/feed/failure-reasons.json`). The core writes and reads the
journal itself (#1380). Invalid or truncated input emits a fixed error without echoing
the input. A missing journal means there is no retained failure evidence; do
not substitute a broad logcat dump, export app-private directories or enable
Media3 exception logging. The fixed `TachiaiFailure` logcat tag can distinguish
an unavailable journal from successful recording, but does not contain the
underlying exception.

Use the matching checkout for collection: new builds read existing v1 journal
records without migration, while an older collector correctly rejects newer
categories outside its vocabulary. New fixed categories do not change the v1
columns, retention, capacity or storage policy.

Correlate `sessionId`, `recordId`/`rootId`, stage, slot and application locations.
Capture the first failure after starting playback and returning to Sources or
backgrounding the app. Repeated Open viewer attempts should preserve that
evidence. The build cannot reconstruct an exception discarded by an older APK.

After collecting the useful evidence, explicitly clear only the diagnostic
journal on the already verified device if needed:

```sh
adb -s emulator-5580 shell run-as net.fstab.tachiai rm -f no_backup/failure-diagnostics.tsv
```

Do this while playback is stopped to avoid racing a writer. Clearing diagnostic
history does not clear a playback/route failure flag, routes, authorization or
provider data. No automatic upload or external telemetry is added.

The iPhone/iPad app keeps the same journals. Its
[README](../../../apps/apple/README.md#journals) says how to read them.

## Twitch idle maintenance admission

Each Twitch media check probes the session's maintenance state before owner
I/O. An idle check still performs one complete fresh owner reconciliation and
one durable grant read. Budget, original lease expiry, retention, lifecycle and
revision checks surround that work. Maintenance state is checked again after
owner I/O and after the grant read. Work or a receipt appearing at either point
returns to the existing owner/wait/adopt/currentness path; refusal still stops
the operation. The idle result is never retained across checks.

This removes duplicate owner reconciliation when no maintenance is underway.
The route pool retains its own before/after snapshot rereads, every network
read retains its admission checks before and after input, and the grant is
authenticated afresh for every admitted check. No admission interval, plaintext
cache, skipped expiry/Forget check or new transport request is introduced.
Registry/profile locks are not held across grant I/O.

### Idle-admission observation — 2026-10-18

On persistent `tachiai-dev`, Android 16/API 36 x86-64, with WebView
133.0.6943.137 installed, the same configured muted Twitch replay/System-network
fixture passed in 47.570 seconds (47.536 seconds inside its operation). The
selected video remained 1,409,040 bit/s. The sequential observations compare as
follows; each sampled approximately 40 seconds:

| Observation | Mean body admission | Playing/buffering samples | Position advance |
| --- | ---: | ---: | ---: |
| Original measurement (#326) | 15.875 ms | 111/49 | 27.860 s |
| Key-handle reuse (#328) | 13.820 ms | 130/29 | 32.404 s |
| Idle admission (#331) | 9.125 ms | 159/0 | 39.544 s |

The idle run delivered 8,717,936 media bytes in 2,088 positive input reads.
Its 4,181 body-admission checks took 38.151 seconds, underlying input reads
took 0.188 seconds, and total datasource reads took 38.505 seconds. The final
SDK bandwidth estimate was 1,687,018 bit/s. Frame rendering, unchanged encrypted
records/source identity and confirmed cleanup passed; no terminal failure was
observed. All 2,228 JVM cases, lint, release isolation and app/test/release
assemblies passed, with the stable debug/test certificate and 16 KiB alignment.

This demonstrates a useful local cost reduction and no sampled buffering in
one short single-feed run. It is not a controlled CPU/network benchmark or
evidence that two-feed buffering, ABEMA failures, acoustic output or physical
devices are resolved. No protected-media capture or account/route change was
involved.

Two fresh configured ABEMA News live/Windscribe and Twitch replay/System-network
runs each continued through a 390.2-second observation, with no terminal feed
failure. The first run sampled ABEMA playing 79/79 times and Twitch playing
39/80 times, with 41 buffering samples; their content/replay advances were
391.320 and 212.311 seconds. The repeat sampled ABEMA playing 79/79 times and
Twitch playing 50/80 times, with 30 buffering samples; advances were 394.796 and
238.685 seconds. The state samples include a short pre-observation context,
covering approximately 399–404 seconds. ABEMA uses content time because its
live-window position moves. Twitch's final SDK estimates were 745 and 860 kbit/s,
so the two-feed buffering remains unresolved.

Normal Stop after the first run produced the cleanup recovery dialog. The
validated journal recorded feed A `PLAYER_RELEASE / IO / MAIN`, followed by
`FEED_CLEANUP_UNCONFIRMED`; it does not establish a release-timeout cause. The
built-in restart restored the picker. Normal Stop after the fresh repeat
returned to the picker successfully. Both runs restored all original assignment
controls and preserved every saved encrypted-record digest. The first collector
wrote its complete bounded observation but exited 143; the repeat exited zero.
The intermittent cleanup uncertainty remains tracked in #334 under #297. These
observations do not establish that idle admission caused or fixed that failure.

## Twitch committed System route registry snapshots

Android Twitch additionally opts into a fresh committed-registry snapshot when
the validated entire saved route pool is nonempty and entirely System network.
That pool has no profile file: its single authenticated, decoded registry record
is an explicit one-file linearization point. The store supplies committed versus
legacy-derived provenance from that same read under its existing in-process and
OS file locks; no file-existence precheck or remembered snapshot is used. Snapshot
collections are immutable. Locks end before proof callbacks or grant access.

The generic two-registry/two-profile reconciliation remains the default and is
retained for imported/mixed pools and legacy-derived views. Its first sample is
reused only inside that invocation, avoiding an extra third registry read.
Corruption still refuses instead of becoming absence or System network. Both
paths use identical full-pool/candidate/cleanup proof construction, and a mixed
pool's selected System candidate does not qualify for the shortcut.

This explicitly narrows the SYSTEM-only capture's within-call change-observation
window; neither path is a cross-store atomic transaction or an ABA guarantee.

Since #752 the connection's repeated owner checks keep a revision verdict, as
described in [settings and remaining owner readers](#settings-and-remaining-owner-readers-752--2026-11-26).
A check whose registry record (and, for an imported pool, profile record) is
unchanged reuses the last matching owner. Any changed record runs one of the two
captures above again. A legacy-derived view is never kept.
Every media admission still performs fresh owner and durable grant checks before
and after input reads, with unchanged exact expiry, Forget and caller-budget
guards. The next gate observes a committed route change; an observed mismatch
remains revoked even if the old configuration is restored. Reduced encrypted-read
count alone does not establish a playback or performance improvement.

The older `CatalogAdmissionCostDeviceTest` retains a historical ten-read model
with default key loading. It does not model current production admission. Use
the actual `TwitchMediaReadCostDeviceTest` for current measurements; its
`initialRegistryCommitted` field describes only the initial setup sample's
provenance, not a later transaction or cached authority.

The fixture also reports closed `lastObservationPhase`/`failurePhase`,
`startupOutcome`, `startupProgress`, `startupFailure` and
`startupReceiptAvailable` fields. These distinguish setup, startup validation,
returned admission, receipt acquisition, route/preparation creation and collector
allocation without retaining exception messages, provider URLs or account data.
The startup wrapper performs enrollment and receipt export internally; a
`REVOKED` result does not distinguish those internal refusal points. Cleanup's
cancellation progress does not replace the captured startup result.

Read-only startup means no refresh/device-authorization exchange; it can still
persist a tighter provider expiry for the same grant or mark certain
invalid grants for reconnection. Since 2026-12-02 it never marks a grant for
reconnection because of its age; a provider-expired or rejected grant stays
saved for the admitted path to refresh. The fixture keeps its strict
`recordsUnchanged` pass condition. Its additional `recordMutation` reports
`EXPECTED_EXPIRY_TIGHTENING` only when in-process before/after comparisons prove
the sole changed ciphertext is the selected catalog record, with the same
account, token pair, generation, revision and saved time, and only a newly
finite or reduced provider bound. It otherwise reports `UNCHANGED` or
`UNCLASSIFIED_MUTATION`. Those
protected comparisons add one grant read before startup and one after cleanup;
no compared values or filenames leave the app. Classification describes the
final transition, not every intermediate write or the cause of startup failure,
and it never changes the strict preservation assertion.

On October 26, 2026, a bounded observation on persistent `tachiai-dev`, Android
16/API 36 x86-64 with WebView 133.0.6943.137, stopped before player creation.
The first older-fixture attempt took 2.329 seconds, captured no frame or samples,
confirmed cleanup and configured-source identity, but changed one Twitch-prefixed
ciphertext. Its unclassified report cannot establish whether expiry tightening
caused that change or why startup failed. No original grant snapshot was captured
by that version, so the transition cannot be reconstructed from its digest.

After adding the closed fields, one retry took 2.250 seconds and reported
`failurePhase=STARTUP_VALIDATION`, `startupOutcome=HELD_FOR_MUTATION`,
`startupProgress=HELD_FOR_MUTATION`, `startupFailure=NONE` and no startup receipt.
It retained `recordMutation=UNCHANGED`, confirmed cleanup and configured-source
identity, and all eight encrypted-record digests matched its immediate baseline.
It captured no frame, samples, media costs or throughput estimate. The test
correctly failed its playback acceptance check; this is a startup-maintenance
finding, not evidence of network starvation or a need for interactive sign-in.
Read-only startup cannot perform the required authorization mutation; the normal
application's refresh path requires separate observation.

Both APKs used the shared development signer. The installed production code was
unchanged from the transport-diagnostic candidate; only the retry's test APK
added the stage fields. The final test APK SHA-256 was
`3e06edad369c7e166e97af2d01363a4d33a70c44f88438deec12a88133ad3d17`.
Audio was muted, the existing configured replay and System network were retained,
and exit region was not measured. No provider page, credential, private URL,
protected-media capture, physical device or acoustic output was observed.

On 2026-10-18, the actual configured muted Twitch replay/System-network fixture
passed in 47.293 seconds on persistent `tachiai-dev`, Android 16/API 36 x86-64,
installed WebView 133.0.6943.137, with its existing catalog account. The initial
registry was committed. A frame rendered, all 159 samples reported playing with
none buffering, and position advanced 39.533 seconds. Body admission averaged
6.239 ms across 5,675 checks; 12,201,388 input bytes arrived in 2,834 positive
reads. Admission still consumed 35.404 of 35.844 seconds measured in datasource
reads, versus 0.236 seconds inside input reads. The final SDK delivery estimate
was 2,699,296 bit/s and selected video was 1,409,040 bit/s. Earlier runs used
different evolving network/rendition conditions; this is a bounded sequential
observation, not controlled throughput attribution or sustained-pair acceptance.
Cleanup, source identity and every saved encrypted record were preserved; the
original 16 picker assignments were verified after returning to the app. The
installed app/test APK hashes matched the verified build. All 2,266 JVM cases,
lint, isolation and app/test/unsigned-release assemblies passed, with stable
development signing and 16 KiB alignment.

A following 390.0-second observation used the configured ABEMA News live stream
through its saved Windscribe route and the same Twitch replay through System
network, with both local builders stopped. Telemetry began at Watch, excluding
older session context; each feed reported its first video frame. ABEMA had 74
playing samples over 372.612 seconds, with content time advancing 368.190 seconds.
Twitch had 64 playing and 11 buffering samples over 377.576 seconds, advancing
289.381 seconds. Its final video remained 852×480 AVC at about 1,409 kbit/s,
against a final SDK estimate of 1,055 kbit/s. No terminal feed failure occurred,
but intermittent buffering remains unresolved in #297; sampled playing states
do not prove continuous acoustic or physical-device output.

Normal Back/Stop returned to the picker, all 16 original assignments were
restored, and every saved encrypted-record digest still matched. No uncertain
cleanup, recovery block or release-timeout projection was observed. ABEMA
retained three unknown transport-open observations while continuing; Stop added
the separate admission-refused/inactive observations. Their distinction does
not establish a transport root cause. Exit country was not independently
remeasured, and no provider page, private request or protected media was captured.

## Twitch protected-store read-key reuse

Twitch catalog admission retains its registry/profile store wrappers and opts
those stores and its catalog grant store into opaque Android Keystore key-handle
reuse. Other stores keep the default behavior. Each read still opens the current
bounded AtomicFile envelope and performs fresh authenticated decryption with a
new Cipher and its original binding. Plaintext, envelopes, Ciphers, grants and
admission results are not cached. Route ownership, expiry, Forget and adoption
checks retain their existing ordering and frequency.

Key loading is serialized per store; file reads and decryption are independent.
File/key/decrypt failures invalidate the applicable handle and propagate the
original failure without retry or key creation. A failed older read cannot evict
a newer handle. Writes use their normal fresh key lookup and invalidate the
read handle before and after the operation, including a failed write.

The opt-in AndroidKeyStore fixture uses only newly reserved UUID bindings with
synthetic payloads. It checks cross-wrapper replacement reads, ciphertext/AAD
refusal, deleted-key and alias-replacement refusal, and concurrent reads. It
removes only proven-owned fixture files/aliases and compares the pre-existing
encrypted records and alias inventory afterward. Uncertain ownership/cleanup
retains the affected fixture for investigation. With playback stopped on the
verified persistent ordinary-debug emulator:

```sh
adb -s emulator-5580 shell am instrument -w -r \
  -e class net.fstab.tachiai.platform.storage.PrivateReadKeyReuseDeviceTest \
  -e privateReadKeyReuse true \
  net.fstab.tachiai.test/androidx.test.runner.AndroidJUnitRunner
```

Without the opt-in it skips before private storage access. JVM race tests do not
establish Android Keystore revocation behavior; the device fixture and an actual
media-read observation are needed before making a device/performance claim.

### Key-handle observation — 2026-10-18

The fixture passed on persistent `tachiai-dev`, Android 16/API 36 x86-64, in
0.170 seconds (149 ms inside its observation). Replacement reads, corruption/AAD
refusal, deleted-key refusal without regeneration, stale-store refusal after
alias replacement and 48 concurrent reads passed. All original encrypted-file
digests and the full alias inventory matched afterward; no fixture resource
remained. This establishes behavior only on this emulator/OS. Earlier Android
Keystore implementations and physical secure hardware remain unmeasured.

With the same existing replay, System network route and 1,409,040 bit/s selected
video, the configured-read fixture passed in 48.595 seconds after this change.
Across 159 samples, 130 reported playing and 29 buffering; position advanced
from zero to 32.404 seconds. It delivered 5,950,200 media bytes in 1,401 positive
input reads. Its 2,806 body-admission checks took 38.779 seconds (13.820 ms mean),
compared with 15.875 ms mean before the change. Underlying input reads took
0.113 seconds; total datasource reads took 39.002 seconds. Admission still
accounted for approximately 99.4% of that measured time. The final SDK bandwidth
estimate was 1,185,947 bit/s. Frame rendering, confirmed cleanup and unchanged
encrypted records/source identity passed, with no observed terminal failure.

This is a modest measured reduction in per-check cost; it does not resolve the
replay's buffering. The observations occurred sequentially, without a controlled
network or CPU benchmark. Request sizes, buffering samples and bandwidth may
vary between runs. The remaining repeated fresh-decryption cost and the
independent ABEMA errors remain under #297.

The actual configured ABEMA News live/Windscribe and Twitch replay/System-network
comparison first encountered the already observed ABEMA preparation refusal
(`CACHED_ABEMA_SOURCE_PREPARE`, `ILLEGAL_STATE`), before native player creation.
Twitch continued for the 390.6-second observation: 52 playing/23 buffering
samples, advancing 266.880 seconds across a 379.426-second sample span. This
attempt does not establish two-feed playback.

A fresh attempt with the same pair prepared both feeds. Its 390.4-second
observation included preceding context already playing; 85 samples per feed
spanned about 430 seconds. ABEMA reported playing in all 85 samples and its
content timestamp advanced 423.327 seconds. Twitch reported 28 playing/57
buffering samples and advanced 146.858 seconds, ending at a 483 kbit/s SDK
bandwidth estimate. Neither feed reported a terminal failure. ABEMA recorded two
unknown transport-open exceptions while continuing to play, so that cause
remains unresolved. No acoustic or physical-device acceptance is claimed.

Both attempts ended through normal Back/Stop. All 16 original picker assignment
controls were restored, every saved encrypted-file digest still matched the
pre-installation baseline, and no uncertain-cleanup/recovery block was reported.
No browser/account reset, credentials or protected-media capture was involved.

## Optional native media read timing

[Issue #326](https://github.com/altendky/tachiai/issues/326) adds an explicitly
owned, in-memory observer for actual native datasource boundaries. It aggregates
fixed manifest/media/other counters for setup, admission checks, response headers,
input acquisition and body reads, with requested/returned byte counts and five
fixed size bins. The observation window is at most 90 seconds. It retains no
URI, request identifier, headers, body, provider text, credentials or exception.
It does not write the failure journal or add telemetry.

The observer is absent by default, with no diagnostic clock or aggregation work.
Clock/observer failures disable evidence rather than changing playback. Existing
admission, expiry, revocation, route, timeout and cleanup checks remain in their
original order. Summed durations may exceed wall time across concurrent loaders;
they are not a utilization percentage. Setup residual time excludes separately
measured admission/header/input-acquisition spans. A boundary completing after
the fixed window is omitted, so in-flight requests may remain unclassified.

The opt-in `TwitchMediaReadCostDeviceTest` uses the production configured replay
startup receipt, preparation, route and player. It adds no per-read transport
wrappers or protected-store checks that would distort input-read wall time.
It requires ordinary debug on verified persistent `tachiai-dev`, one Twitch
instance whose entire route pool is System network, and an existing supported
configured replay. It freezes that source without writing assignments, mutes
playback, samples numeric state/quality for at most 40 seconds and reserves
bounded cleanup time within its original 90-second operation. It verifies saved
encrypted records and source identity afterward. No provider UI or protected
media is captured.

With playback stopped and the verified ordinary app/test APKs installed:

```sh
adb -s emulator-5580 shell am instrument -w -r \
  -e class net.fstab.tachiai.provider.twitch.TwitchMediaReadCostDeviceTest \
  -e twitchMediaReadCosts true \
  net.fstab.tachiai.test/androidx.test.runner.AndroidJUnitRunner
```

Without the opt-in, it skips before private reads. A completed diagnostic can
describe a playback failure if bytes and valid timings were captured and cleanup
and preservation passed; it is not a positive playback-acceptance test. Compare
admission and input-read durations plus returned sizes to distinguish local
admission amplification from transport wait. Header/setup costs, player samples
and bandwidth estimates provide additional context. Input-read wall time includes
the platform stream implementation, not just network transfer; admission time
includes storage and lock waits, not just CPU. Requested bytes are buffer demand,
not delivered traffic. Enabled-observer overhead is included in the timings.
One muted replay observation
does not establish sustained two-feed, acoustic or physical-device behavior.

### Configured replay observation — 2026-10-18

The first opt-in run passed in 48.686 seconds on persistent `tachiai-dev`,
Android 16/API 36, x86-64, with WebView 133.0.6943.137 installed. This was one
existing configured Twitch replay through its saved catalog connection and
explicit System network route; the production read-only startup validation was
used. No ABEMA feed or provider WebView ran in this fixture. Exit-country
geolocation was not independently measured, and audio was muted.

The player rendered a frame. Across 160 samples over approximately 40 seconds,
111 reported playing and 49 buffering; position advanced from zero to 27.860
seconds. Selected video was 1,409,040 bit/s and the final SDK bandwidth estimate
was 994,315 bit/s. These are bounded samples, not continuous output proof.

The media datasource returned 4,872,862 bytes in 1,231 positive input reads,
averaging about 3,958 bytes per read. Its 2,465 body-admission checks took
39.132 seconds, compared with 0.103 seconds inside underlying input reads and
39.327 seconds of total datasource-read time. Admission therefore accounted for
about 99.5% of measured body-read time in this run. Returned-size bins were 45
at up to 256 bytes, 136 at 257–1,024, 472 at 1,025–4,096 and 578 at 4,097–16,384;
none exceeded 16,384. Media response headers took 0.857 seconds; four manifest
opens took 2.028 seconds in response headers and 0.495 seconds in body admission.

This establishes local admission work as the immediate measured bottleneck for
that replay, without proving pure CPU cost, unrestricted CDN capacity or the
cause of the separate ABEMA errors in #297. Normal Stop can contribute aborted
requests/read failures to the final counters; the fixture reported no terminal
playback failure. Cleanup completed, the exact configured source and provider
were preserved, every encrypted-record digest matched across update and probe,
and the launcher was restored. No account renewal, assignment write, credentials,
private request data or media capture was involved. #297 remains open for the
appropriate optimization and wider sustained/failure-recovery acceptance.

### Twitch bounded read batching — 2026-10-18

The Twitch adapter now opts into combining short media input reads within the
buffer Media3 has already requested. Each delivery is capped at 16 KiB and 16
input fragments; after 100 ms no additional fragment starts. An individual
blocking read retains its existing ten-second socket timeout. No additional
buffer, read-ahead or authorization cache is retained. Fresh durable admission
still brackets each delivery, before accepted-byte callbacks; activity and
loader interruption are checked between fragments. Partial failures and final
admission refusal discard the delivery and close the request. Manifests and
ABEMA retain their existing read behavior.

[#895](https://github.com/altendky/tachiai/issues/895) later let a batch read
past Media3's request and keep the rest for its next reads, with the same
admission: see the next section.

Before this change, a fresh production fixture on persistent `tachiai-dev`
(Android 16/API 36, x86-64, WebView 133.0.6943.137 installed) delivered 12,201,388
bytes from an existing configured Twitch Rocket League replay through its saved
catalog connection and explicit System route. Its 5,713 body-admission checks
took 36.293 seconds of 36.742 seconds in datasource reads; actual input reads
took 0.241 seconds. The replay played in all 159 samples, with selected video
at 1,409,040 bit/s. A separate paired run with ABEMA News live through saved
Windscribe Tokyo-Shinkansen lost about 29 seconds of replay progress within a
153.896-second sampled span, with seven of 31 Twitch samples buffering.

After batching, the same isolated production fixture passed in 47.492 seconds.
It delivered 16,929,964 bytes, with 3,629 body-admission checks taking 22.413
seconds of 23.187 seconds in datasource reads; 4,009 actual input reads took
0.589 seconds. This is approximately 54% fewer admission checks per delivered
byte and 5.84 rather than 2.66 Mb/s of measured datasource delivery. Auto selected
2,277,638 bit/s video; all 159 samples reported playing, none buffering, and
position advanced from zero to 39.336 seconds. Auto's selected bitrate differed,
so this is a bounded production-path comparison rather than a controlled
fixed-rendition benchmark or a raw WAN capacity measurement.

Both fixtures rendered a frame and confirmed cleanup, exact source/provider
identity and unchanged encrypted saved-record digests. Audio was muted; exit
country was not independently measured. No provider WebView, private request
logging, credentials, media capture or account renewal was involved. JVM tests
cover byte/range/time/fragment bounds, zero/EOF, source reuse, interruption,
revocation and sanitized partial failures; device transfer-listener tests verify
that rejected batches do not publish bytes. The separate quality-switch
admission refusal and broader sustained-failure acceptance remain under #297.

### Twitch batches for fragmented MP4 (#895) — 2026-12-01

On the user's SHIELD Android TV (Android 11), a live Twitch feed played next to
an ABEMA replay stayed at its lowest rendition (284×160, 216 kb/s), played
1–2 s at a time and buffered. Its bandwidth estimate was 46–58 kb/s, while
ABEMA on the same device and System network reached 1080p.

Twitch live playlists now use fragmented MP4 (`EXT-X-MAP`). Media3 reads such
segments one sample at a time, so its reads averaged about 104 bytes. Each
read made two durable admissions, before and after it, and on the SHIELD each
admission took 9–10 ms. About 7 ms of that was the catalog grant store's
keystore decryption. Temporary numbers-only request logs showed:

| Twitch media requests | Before (60 s of playback) | After (80 s from Watch) |
| --- | --- | --- |
| Segments completed | 11 | 47 |
| Bytes | 292,546 | 16,459,473 |
| Admissions | 5,634 (59.2 s) | 2,338 (31.1 s) |
| Input reads | 2,823 (25 ms) | 3,534 (7.8 s) |
| Bandwidth estimate | 46 kb/s | 3.3–5.8 Mb/s |
| Video | 284×160 | 852×480, at times 1280×720 |

Admission took 97% of request time before the change. That capped delivery
at about 40 kb/s, below every rendition.

A coalesced batch now reads up to 16 KiB, or the response's remaining
length, whatever the size of Media3's read. Media3 gets what it asked for,
and the rest stays in the request's private batch buffer. Later reads
take those bytes without another admission or input read, until the batch is
empty. The batch's limits are unchanged: 16 KiB, 16 fragments and the 100 ms
bound on starting another fragment. So is its admission: a fresh durable
admission before and after the batch's input reads, before any of its bytes
reach Media3 or an accepted-byte callback. A refused or failed batch returns
none of its bytes. Every read still checks the playback budget and loader
interruption first. Closing the request discards an unreturned batch.

The batch buffer holds at most 16 KiB of one response, in memory, while it is
being returned. Nothing is written, logged or kept after the request closes.

After the change, the same pair played on the SHIELD for about 160 s with
`playbackHealth slot=B health=PROGRESSING` throughout and no buffering after
startup. The 80 s run above buffered once, for about 1 s, after 65 s of
playback. Admission still took about 70% of request time. At about 13 ms per
admission under two-feed load, that limits Twitch to roughly 5 Mb/s, so
adaptive selection moves between 480p and 720p.

## Verification boundaries

JVM tests inject multiple cleanup exceptions, malformed/secret-bearing exception
metadata, cancellation, broken diagnostic sinks, repetition/capacity/age limits,
concurrent writers and reopened journals. Media-request tests retain the
original thrown error while recording the exact disconnect stage.

Device tests use actual no-backup storage, the Activity disposer and replacement
Activity instances' reporter restoration.
Run `FailureDiagnosticsDeviceTest` only on an explicitly verified disposable
emulator: it replaces the diagnostic journal. Never run it or other resetting
instrumentation on `tachiai-dev` or the phone. These fixtures establish evidence
retention and safe error handling, not the cause of a provider playback failure.

ProviderFailureCategoryDeviceTest instead uses synthetic errors and an in-memory
reporter only, with no journal or application-store access. It can verify the
typed category capture and codec on persistent tachiai-dev without replacing its
evidence or accessing a provider.

`AbemaCachedHelperDiagnosticsDeviceTest` likewise uses synthetic responses,
blocked networking and an in-memory reporter in the explicitly targeted cached
process. It does not replace the journal or saved stores. Default instrumentation
skips before WebView access unless that process guard is satisfied.

On 2026-10-11, the integrated change passed 2,030 JVM tests in 243 reports,
56 direct owned-JavaScript cases, 10 collector cases, lint, release isolation,
instrumentation compilation and app/test assembly. Both APK certificates matched
the shared debug identity. Two networking-blocked diagnostic fixtures passed on
persistent tachiai-dev in 0.558 seconds, using in-memory reporting rather than
replacing its journal. They established timer/pre-HTTP categories, first-evidence
preservation, no hostile error-property inspection and refusal of late revival.

One explicitly selected historical News regression on the same build rendered a
native frame and advanced position in 17.042 seconds. The AVD was Android 16/API
36, Google APIs x86-64, WebView 133.0.6943.137; it used the existing ABEMA instance's
saved route with a fresh anonymous guest and native CDM. Region was not remeasured
and audio was muted. Cleanup and captured owner were confirmed, and protected
encrypted records remained byte-for-byte equal to the pre-install baseline.
The temporary cached-process test override was removed; ordinary instrumentation
was rebuilt, certificate/packaged targeting verified, reinstalled with data
preserved and the launcher restored. Final app SHA-256 is
`8456afcd40835cbbd9feb9533b7074342d59de46afecbcbdcd881b5d1257299d`;
ordinary test APK SHA-256 is
`d8d9e10fb6818e75f36277ec0252d82968a12fb08460fd49d9a3791f8427f284`.
This establishes bounded diagnostic fixtures and a success regression, not the
cause of the earlier transient failure or sustained/physical-device behavior.

## Physical Pixel 6 seek failure — 2026-11-07

The user reproduced a failed relative timing adjustment on a Pixel 6 running
Android 17/API 37 with WebView 157.0.8103.38. The ordinary debug application used
native ABEMA playback and a configured Twitch broadcaster. The captured failing
selection was an ABEMA broadcast slot resolved to its current live channel.
Saved routes and accounts were retained; exit region and account entitlement
were not independently inspected. No media was captured and audio was not
independently checked.

The user estimated an approximately 25-second content difference. Two requested
five-second advances of B failed in the initial report; a subsequent reproduction
failed on the first click soon after ABEMA started. The diagnostic build showed
that the relative planner selected A backward by exactly five seconds. ABEMA
received HTTP 200, then reported input setup failure and unconfirmed cleanup;
the run stopped both feeds. There was no byte-range refusal in this reproduction.
This evidence does not establish that the retained live window supports the full
25-second adjustment.

Two local TLS regression tests reproduced a transport defect: closing a response
or disconnecting on an already interrupted loader thread failed even without
lock contention. Media3 cancels old loads during seeks by interrupting their
worker. Response cleanup now retains its original bounded ownership deadline,
finishes despite interruption, and restores the interrupt flag. Reads and input
acquisition remain interruptible; real ownership timeouts and close failures
remain failures.

The account-check client had a related cancellation hazard: interruption while
waiting for its check lock or reply could revoke the whole playback lease.
Cancellation before dispatch now refuses only that caller. A dispatched check
drains its exact reply while holding the check lock under the original deadline,
then refuses the interrupted caller and restores its flag. A later caller issues
a fresh check. False, malformed or misbound replies, expired ownership and actual
timeouts still refuse authorization; acquisition cancellation is unchanged.

The corrected ordinary debug APK was installed in place on the same phone after
2,496 JVM tests passed (one opt-in network test skipped), targeted repository
checks passed and the shared debug certificate was verified. Its SHA-256 is
`4f0eae59b13724eb706ef0f45823d1435865d5523f173ff1993a262160b89995`.
The user subsequently confirmed that the adjustments worked and that they could
align the two streams. This is bounded acceptance on that phone and pairing,
not a general guarantee of live-window depth or provider timing precision.

## SHIELD ABEMA/Twitch timing follow-up — 2026-11-07

The user subsequently reported a 26.4-second Mark correction refusal and stalls
after repeated five-second adjustments, then after an isolated one-second step.
The physical device was NVIDIA SHIELD Android TV, Android 11/API 30, with its
existing saved provider configuration. Region/account entitlement were not
independently inspected and no media was captured. These reports concern ABEMA
plus Twitch. The one-second request selected Twitch forward by one second; the
logs then showed a Twitch request-admission refusal and network failure. Before
the request, ABEMA was still playing with a negative moving-window position.

Expected loader cancellation is now distinct from a fatal media request failure.
An interrupted load refuses before or after durable admission, closes its owned
resources and still throws the sanitized SDK I/O error, but emits
`REQUEST_CANCELLED` rather than poisoning the stream. Positively typed owned
transport cancellation is also recognized after a transport consumes the thread
interrupt. Bare I/O/interrupted-I/O without cancellation proof, timeouts, HTTP
refusal and real cleanup errors remain failures.

Twitch's canceled protected reads no longer invalidate a healthy shared route or
lease. Actual observed route failures and Forget/revision changes still revoke.
Successor adoption distinguishes its provisional and committed states, so a
canceled caller cannot leave session and attachment identities inconsistent;
fresh callers must perform full durable admission under the original deadline.

Automatic timing restoration can continue an untouched peer's existing buffered
negative live point only when it was already READY and playing before the hold,
has the same held own clock within 100 ms and still reports data ahead. It does
not seek that peer to an expired point, widen selected seek targets, or change
the strict window guard for ordinary explicit Play. Ownership, focus, identity
and transaction cancellation still prevent late automatic restoration.

The [shared focus contract](prototype-ux.md#timing-and-overlay-focus) separately
prevents a repeated Select from landing on fallback Pause while the chosen
timing action is disabled. Mark alignment can combine the verified movement
available in both current windows, with interior targets and exact dual-clock
settlement. Neither buffered continuation nor combined windows promise that
every measured offset is available.

The follow-up passed 2,539 JVM tests with no failures/errors and one opt-in test
skipped. The ordinary debug APK, SHA-256
`7945693065b7dbf898b9cb2d8b0d70683859b65f1d90a808e3d326dcf4cf2bab`,
was installed in place on the same SHIELD and Pixel 6 after verifying the shared
debug certificate. Account/route data was not reset. Provider-free physical UI
checks exercise synthetic source clocks and controls; they do not establish
recovery or alignment of the actual ABEMA/Twitch streams after these fixes.

On each physical device, 38 of 39 provider-free timing, focus, remote, Quality
and dismissal cases passed together. The remaining remote Back/reveal case
expected the former fallback to Play; after updating it to require the last
toolbar action (Audio), that case passed separately on both devices. All six
new focus cases and all fourteen timing cases passed, including the synthetic
26.4-second split correction and joint restoration. Popup fixtures render/scroll
their actual menu rows and keep synthetic viewports inside the host window;
these checks do not reset provider state or capture media. Both devices were
returned to the ordinary Tachiai launcher afterward.

## Back to live restoration follow-up — 2026-11-07

The user then reported that Back to live disrupted playback on the same SHIELD.
Fixed-vocabulary logs showed the selected seek reaching SDK READY, followed by
the former explicit-Play-required state with both feeds paused. Their held
content clocks stayed fixed while the advertised windows advanced: the untouched
Twitch position eventually reached -32 seconds and ABEMA -12 seconds. This
trace shows the recovery leaving playback held; it does not show a fresh
provider/network failure. The previous recovery deliberately never resumed and
subsequent explicit Play could reject or retire those now-expired positions.

Back to live now preserves an originally playing feed or pair's intent through
the bounded recovery transaction, resuming after fresh held-window, ownership
and audio-focus checks. An untouched peer uses the existing verified buffered
continuation rule; no extra seek is sent to it. Originally paused playback stays
paused. Pause, focus loss, membership changes and newer explicit Play supersede
an older automatic restoration. Refused/expired recovery does not retry, renew a
provider session or imply an exact live-edge position. The same behavior applies
on phone, tablet and TV.

The corrected ordinary debug build passed 2,552 JVM cases (one opt-in test
skipped), scoped repository checks and shared-debug-certificate verification.
APK SHA-256:
`951be6f9bcc88387e6d4b932d2becb1101f8bc8ad5f8cba2f2a8e66ecc73c178`.
It was installed in place on both named devices. All 21 provider-free timing
and focus cases passed together on the unlocked Pixel 6. On SHIELD, 20 passed
together; the single-feed case still checked the old explanatory text, and
passed separately after that expectation was updated, alongside the new
playing-pair Back-to-live case. An earlier locked/dozing phone run could not
keep its activity foreground and is not playback evidence. Both devices were
returned to ordinary Tachiai. These are synthetic control/clock checks; the
actual provider pairing still needs a post-fix live retest.

While the remembered-offset build was being prepared, the user reported another
two-Mark "timing anchor invalid" result on the installed Back-to-live-only
SHIELD build. They explicitly deferred investigation until trying the latest
build. That report remains unresolved live feedback, not a successful marked
alignment observation. The subsequently installed saved-offset build is
identified in the [remembered pair offsets](prototype-ux.md#remembered-pair-offsets)
record; it must not be described as fixing this new report without a live retest.

## Repeated Mark investigation — 2026-11-07

After the saved-offset build, the user reported another incorrect mark pair and
more invalid-anchor feedback on the same SHIELD. The available fixed-tag buffer
showed both native players READY but paused, with their content clocks held and
their advertised window positions moving negative. The initiating request and
target checks had already been evicted. The user deferred a fresh reproduction;
the attempted bounded capture was stopped. This is insufficient to attribute
that particular failure to one cause.

Code review and regressions identified three distinct cases: a persistent
historical validity warning after a later successful correction; selection of a
near-edge single target despite a safer alternative; and refusal to resume an
exact held READY target already buffered after its window advanced. The follow-up
implements the [updated Mark contract](prototype-ux.md#relative-timing-and-event-marks)
and preserves unknown historical totals without mislabeling a successful fresh
operation. Paused expired targets cannot publish settlement, and a failed pause
cannot claim that both feeds paused. Successive coarse/fine mark pairs are
covered in both correction directions.

Unconfirmed dispatched timing operations now retain at most eight bounded local
records in `no_backup/timing-failures.tsv`. The strict numeric/enum schema stores
relative positions, durations, signed buffered endpoints, own-target clock
errors, elapsed checks and player flags. It stores no provider identities,
absolute provider clocks, URLs, credentials, freeform status or exception text.
Writes run on the worker with a stable lock and atomic replacement. Corrupt
records are refused without a silent reset. Ordinary user cancellation does not
create a failure record. These diagnostics survive ordinary log-buffer eviction;
they do not constitute provider playback acceptance.

The follow-up ordinary debug APK passed 2,604 JVM cases with zero failures/errors
and one opt-in test skipped. Both APK certificates matched the shared debug key;
the ordinary APK SHA-256 is
`c2ba9c842c0050fd67fb1d04af71d5f185bc63ce9bfe8723f431885994d1dab0`.
It was installed in place on the same phone and SHIELD. Four focused
provider-free Mark UI cases passed on the SHIELD: ordinary second-mark dispatch,
the 26.4-second split, successive fine corrections in both directions, and
successful fresh alignment with an unknown historical total. The normal app was
reopened afterward. The user deferred the actual live reproduction; this build
still requires that retest rather than being claimed as fixing the specific
reported incident from synthetic checks alone.
