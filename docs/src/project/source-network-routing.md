# Per-source network routing research

Research for [issue #35](https://github.com/altendky/tachiai/issues/35), checked
2026-10-08 against repository commit
`0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc`.
This section is the original documentation-only assessment, not a routing implementation or a new
playback experiment. No phone, VPN configuration, credentials or provider
sessions were inspected or changed for this research.

The subsequent [connection-import prototype](connection-import.md) implements
guided Proton configuration handoff, protected local profile storage and separate
route/provider setup screens. Provider defaults cover their streams/feeds;
conflicting historical defaults require explicit review. Saved-profile playback stops before provider
preparation; System network keeps the existing path.
That importer-only milestone did not implement or test any routing backend described here. The user now
prioritizes independent native playback routes, including necessary ABEMA setup
and licensing requests, over external companion VPN automation; the external
system network remains the current implementation, not the intended final UX.

## Subsequent native transport implementation

The user subsequently requested implementing both initial mechanisms: HTTP
CONNECT and WireGuard, with Proton-exported profiles as the known VPN input.
The debug native prototype now has session-owned authenticated loopback CONNECT
bridges. HTTP CONNECT and SOCKS5 backends connect to explicit proxies; WireGuard
uses upstream wireguard-go's in-memory netstack, not Android `VpnService`. Origin HTTPS remains
end-to-end and uses normal certificate/hostname checks. No TLS interception,
provider algorithm change, credential capture or System-network fallback is added.

Provider route choices are frozen per presentation, except that
[automatic route recovery](prototype-ux.md#automatic-route-recovery) can move a
failed route's feeds to another configured route. Identical canonical profiles
share one tunnel/bridge, including duplicate imports, to avoid competing
WireGuard endpoints for one peer. Within each Android process, every WireGuard
route of one key pair (playback, account checks, catalogs) also shares one
device: each use leases its own loopback listener, credentials and allowed
hosts from it, and the device retires 5 seconds after its last lease
([#733](https://github.com/altendky/tachiai/issues/733)).
Another configuration with the same key waits for that retirement, and an
unconfirmed device close blocks the key in that process rather than starting a
second device. The playback process starts no WireGuard device of its own: it
leases from the ordinary process over a same-UID Binder service that its bound
viewer keeps alive. Owner death revokes the lease and fails that route into
existing recovery; an unconfirmed lease close is unconfirmed route cleanup.
Neither falls back to a local device or System. The ABEMA guest and approval
WebView processes lease the same way (#275 stage 4); their WebView proxy
override points at the lease's loopback listener. The approval browser waits
up to the lease IPC deadline plus one second for its route close to be
confirmed.

The idle period is short so that retirement runs before Android's cached-app
freezer stops the ordinary process. With none of its own screens open, that
process is cached once the last lease binding goes, and AOSP freezes it after a
10-second debounce. Until #733 the period was 30 seconds. On `tachiai-dev` on
2026-11-26 the main process froze 10 s after `LEASE_CLOSED leases=0`, and
`ENGINE_RETIRED engines=0` appeared only after `am unfreeze`, 30.005 s after
the close; earlier the idle engine stayed for minutes, until the viewer was
reopened. The 5-second period still covers quick reuse, such as a feed change
or reopening the viewer within a few seconds; longer reuse was already lost to
the freezer. The timer starts at the last lease close, before the binding
goes. Where a device freezes sooner, the overdue retirement still runs at the
next thaw, as before, and never beside a second device. The 5-second period
itself has not yet been observed on a device.

The renewal job's routes go through the same owner
([#275](https://github.com/altendky/tachiai/issues/275) stage 5), the user's
2026-11-19 decision:

- **An engine is held for the key:** the job joins it, both for the account
  checks in the ordinary process and for the approval browser's lease. That
  engine's outer WireGuard traffic then uses the default network rather than
  the job's `Network`. Destination traffic still goes only through the tunnel.
- **None is held:** the owner starts a job-bound engine whose outer endpoint
  DNS and UDP use only the job's `Network`. The approval browser's lease
  request carries that `Network` and the job's deadline, so the engine still
  starts in the ordinary process. Other job leases join it. It retires as soon
  as its last job lease closes, without the 5-second idle period, because its
  `Network` belongs to the job.
- **An ordinary lease arrives while a job-bound engine runs:** the owner
  retires the job's engine first, which revokes the job's leases, and then
  starts the ordinary engine. It does not adopt it: an adopted feed or
  catalog would lose its route when the job's `Network` and deadline end. The
  interrupted renewal fails into its existing handling (a job retry or
  deferral, the pre-expiry timer, or the foreground readiness retry, which
  then joins the new engine).
- **Unchanged:** an unconfirmed close or failed start blocks the key for every
  consumer until the owner process restarts. Nothing falls back to System or a
  direct connection, and TLS and entitlement checks are unchanged.

Each process logs closed engine events under `TachiaiRouteEngine`, each led by
the event and then its process role, such as `ENGINE_STARTED process=MAIN
engines=1` (#1330): `ENGINE_STARTED`/`ENGINE_RETIRED` with the engine count, `LEASE_OPENED`
with the lease count, or `ENGINE_CLEANUP_UNCONFIRMED`. Job leases add
`JOB_LEASE_JOINED engine=SHARED|JOB`, `JOB_ENGINE_STARTED engines=…`,
`JOB_ENGINE_RETIRED reason=RELEASED|LEASE_REQUESTED engines=…` and
`JOB_LEASE_REFUSED reason=CONFLICT|CLEANUP_UNCONFIRMED`. Every lease close logs
`LEASE_CLOSED leases=…`, with `engine=RETIRED` for a lease whose job-bound
engine an ordinary lease already retired. An unconfirmed lease close logs
`LEASE_CLOSE_UNCONFIRMED reason=…`: in the owner, `TIMEOUT`, `FAILED`,
`REJECTED` or `INTERRUPTED`; in the leasing process, `OWNER_UNCONFIRMED`,
`NO_REPLY` or `RELEASE_FAILED`. The owner now allows a lease close up to 4 s,
inside the leasing process's 5 s wait for its verdict, rather than 2 s.
The approval browser logs the first failed step of an unconfirmed cleanup as
`event=CLEANUP_UNCONFIRMED check=…` under `TachiaiAbemaApproval`, for example
`check=ROUTE_CLOSE detail=BACKEND` or `check=REGION_CHECK detail=REQUEST_RUNNING`.
No configuration, key, host or `Network` is logged. Only the ordinary process (`process=MAIN`) starts
engines; an engine event from another process would be a second device.

Every connection a route's loopback bridge refuses is also logged, as a warning
under the same tag
([#684](https://github.com/altendky/tachiai/issues/684)):
`ROUTE_REFUSED process=… purpose=… reason=… hostClass=… port=… count=…`. The reason
is closed: `NOT_ALLOWED` (host not on the purpose's allow-list), `BAD_PORT`
(not 443), `MALFORMED` (not a well-formed CONNECT; no host), `AUTH` (missing or
wrong local route credentials) or `CAPACITY` (the connection cap was full; no
host). A CONNECT with no credentials at all gets the ordinary 407 challenge,
which WebView answers; it is logged at info level as `ROUTE_CHALLENGED
reason=AUTH_CHALLENGE` instead, so the warning stays specific. The host is only the requested DNS name or IP literal, validated by both
the bridge and the app; without a valid host or port the line leaves out
`hostClass` or `port`. The shared core writes the line (#1320), with the
process role in capitals (`process=MAIN`). The line names only its
closed class from the shared core's provider host lists
([#1342](https://github.com/altendky/tachiai/issues/1342)): `ABEMA_PROVIDER`,
`ABEMA_CDN`, `TWITCH_PROVIDER`, `TWITCH_CDN` or `OTHER` (IP literals and
unknown hosts). Paths, queries, headers and
credentials are never logged. The first refusal of a reason, host and port is
logged at once. Identical repeats are counted into one `collapsed=true` summary
per 30 seconds and when the route closes, so none is dropped. Routed HTTPS
callers name the refusal too: their transport evidence reports
`ROUTE_REFUSED` instead of generic I/O, and the failure journal records
`TRANSPORT_ROUTE_REFUSED`. Coarse failure and retry decisions are unchanged.
A WebView behind a route sees only its own tunnel error, so the bridge's
warning is the record there. The bridge's 502 is different: its own dial
toward the provider host failed (a dead or refusing proxy, VPN or network)
before any provider answer, so routed HTTPS callers report it as `Connect`
evidence of route unavailability, as desktop does for its dispatcher's answer
([D6](core-route-ownership.md#d6-chromium-transport-evidence),
[#271](https://github.com/altendky/tachiai/issues/271)). A provider's own HTTP
502 through a working route stays an HTTP response.

On 2026-11-21 on the NVIDIA SHIELD (Android 11, Windscribe Tokyo WireGuard,
saved ABEMA account):

- A live News start and a News + sumo-replay pair each used one engine, in the
  ordinary process only. The account checks and both feeds leased it (up to
  two concurrent leases); the playback process started no engine.
- Both feeds of the pair reached video frames and played for a further minute
  without a feed failure or another engine.
- Opening the collection Episodes page started a separate engine in
  `abema_guest_bootstrap` while the ordinary process's idle engine had not yet
  retired. Nothing was playing at the time. Stage 4 closes this gap; see
  below.
- Live News reached its first frame in 22.1 s from feed start (23.0 s on
  `main` earlier the same day). With a warm engine, the account step still
  spent 3.6 s on the profile check and 2.0 s on the email check, so those
  provider round trips, not tunnel setup, dominate it.

On 2026-11-22 on the `tachiai-dev` emulator (Windscribe Tokyo WireGuard, saved
ABEMA account), #275 stage 4:

- Before, on `main`: opening ABEMA大相撲2026 Episodes started an engine in the
  ordinary process for the account check and, seconds later, a second engine
  for the same key in `abema_guest_bootstrap`. The guest's series request then
  ran to its 45 s deadline and was cancelled.
- With stage 4: the guest opened a lease on the ordinary process's engine
  instead; no engine started in `abema_guest_bootstrap`. Its content-list
  requests went through the lease and the tabs loaded.
- Live News and a sumo replay each played through a lease on one ordinary
  process engine.
- The guest's preparation still took about 34 s, about 27 s of it after the
  route lease, before the page loaded. That time is spent before any provider
  request and is unrelated to route sharing; it leaves little room under the
  45 s operation deadline.
- The approval browser path was not exercised on a device.

Native Twitch validation/access/HLS and ABEMA
bundle cache misses/MPD/media use explicit connection factories. Cached ABEMA
guest/source/initial-license requests remain unchanged Chromium requests, routed
by an awaited process proxy override in its dedicated host. The two ABEMA
helpers share their provider's route; different simultaneous ABEMA routes are
not implemented. Twitch's native route is independent of that override. The
historical page-backed comparison does not accept imported ABEMA routes.

The loopback listener requires fresh ephemeral credentials before dialing and
admits only reviewed HTTPS destination host families on port 443. HTTP upstream
proxy credentials are scoped to its CONNECT handshake, not origin headers.
HTTP proxies do not encrypt their outer authentication; do not treat them as
HTTPS proxies. WireGuard destination DNS uses the profile's DNS inside its
netstack; missing DNS is rejected instead of resolving destinations on System
network. Endpoint bootstrap DNS and outer proxy/tunnel connections intentionally
follow the system network, which may itself include an external VPN.

The subsequent SOCKS5 backend uses the already-pinned `golang.org/x/net/proxy`
client with `ContextDialer`, TCP CONNECT and remote hostname resolution. Its
small method guard rejects unsupported negotiation and requires RFC 1929 when
the profile contains credentials. Destination DNS never falls back locally.
Like HTTP proxy authentication, SOCKS5 username/password authentication is
unencrypted on the outer proxy connection.
[Pinned Go client API](https://pkg.go.dev/golang.org/x/net@v0.59.0/proxy#SOCKS5),
[RFC 1929](https://www.rfc-editor.org/rfc/rfc1929.html).
The same loopback admission,
provider-origin/TLS policies, cancellation and tracked-socket cleanup apply.
No UDP association, proxy TLS, system VPN, provider login, or new media origin is
added. [Configuration and executed fixture coverage](connection-import.md#socks5-configuration)
describe the implemented subset; there is no commercial SOCKS5 playback result.

The subsequent certificate-only OpenVPN backend statically links pinned
OpenVPN3 under its documented MPL-2.0 option. It connects through an owned
datagram socketpair to a private userspace packet stack. The first profile subset
requires a numeric outer endpoint and independent verified server certificate
name; destination DNS remains inside the assigned tunnel. Passwords, challenges,
scripts/files, compression directives and unsupported pushed network features
are refused. Existing reviewed destination admission, normal origin TLS and
provider preparation boundaries remain unchanged.
[Profile, source/license and verification details](connection-import.md#openvpn-configuration)
describe the implemented subset.

Owned host and actual Android UDP/TCP fixtures passed gateway TLS refusal,
two simultaneous independent tunnels with identical inner address ranges,
explicit tunnel DNS, authenticated CONNECT, separate origin CAs and distinct
40 KiB HTTPS responses, traffic cancellation and confirmed cleanup. The actual
TCP cases also passed on the separate Android 16/API 36 x86-64 16 KiB emulator;
its measured page size was 16,384 bytes. An initially observed Android teardown
crash was repaired by making the cancellation owner outlive the native base
client; both ABIs and the actual JNI link were rebuilt before the successful
reruns. Native ASAN/UBSAN and Go race fixtures passed in separate compatible
runtime regimes. A same-family DNS regression that stalled on a silent first
address and returned a typed-nil connection was reproduced and repaired with
bounded, joined candidate attempts. The full Go race suite passed ten runs.
These are owned transport results, not commercial-provider playback, ARM64
runtime, physical-device decoding/audio/performance or Android TV evidence.

The certificate-only OpenConnect backend uses pinned OpenConnect 9.21 and eight
separately packaged dynamic libraries, with the selected LGPL-3 dependency path
and matching application/native source and replacement materials. Its HTTPS
server hostname is checked against an explicit CA while a numeric IPv4 bootstrap
avoids outer DNS. IPv4 TLS/CSTP connects to a private userspace stack; destination
DNS stays inside that tunnel. Redirects, password/forms, browser/SSO, CSD/scripts,
HTTP authentication, DTLS, compression, IPv6, unsupported pushed settings and
post-establishment reconnects are rejected. Existing reviewed origins, normal
origin TLS, cancellation and fail-closed cleanup remain unchanged.
[Configuration, source and staged verification](connection-import.md#openconnect-configuration)
describe this subset.

With all eleven patches, host lifecycle/FD and bounded HTTP fixtures, ten Go race
runs and fresh owned ocserv interoperability passed. All three actual Android
owned cases passed on Android 16/API 36 x86-64 emulators with measured 4,096-byte
and 16,384-byte pages. They checked gateway CA/name refusal, two sessions with
distinct credentials/CAs and identical
inner address ranges, tunnel DNS, distinct 40 KiB HTTPS responses, wrong origin
CA, cancellation and repeated close without disrupting the second route.
Both ABI dynamic closures and 16 KiB ELF alignment passed static checks.
These owned results do not establish commercial-provider playback, ARM64 runtime
or Android TV behavior.

Cached-viewer teardown requires confirmed helper destruction before clearing
Chromium's override, then its matching acknowledgment before closing owned
transports. A process-owned run retains preparation, both feed slots, helper
contexts and routes across Activity recreation or late worker delivery. Pending
preparation must finish before transport closure. Destruction, cancellation,
clear dispatch/acknowledgment or backend-close uncertainty strongly retains the
resources and blocks another run; a timeout or late callback cannot clear that
state. Each distinct route closes once after successful teardown. Stop,
background and the existing presentation deadline govern route lifetime too;
explicit recovery may require restarting the dedicated process. Role swaps
retain route ownership. Import/Save still does not activate a route; Open viewer
is the explicit connection action. These receipt rules are tracked in
[#161](https://github.com/altendky/tachiai/issues/161).

Route initialization receives a per-presentation preparation owner before a
backend constructor starts. Stop, background, destruction and presentation expiry
signal pending initialization; a backend returned after cancellation is closed
instead of published. Native adapters must register only bounded, nonblocking
cancel signals before network work, remove those registrations after initialization
and before freeing handles, and perform wait/join/destruction on their worker.
Signal or late-backend cleanup failure remains a process-wide admission blocker,
including after Activity recreation. This contract adds no VPN engine; the
registered proxy/WireGuard constructors retain their existing behavior.

Eight new JVM checks passed, including blocked initialization, late completion,
cleanup failure and 200 cancellation/removal races. Three Go token checks and the
existing complete Go race suite passed. The actual ARM64/x86-64 API-26 JNI build
passed 16 KiB LOAD checks; packaged native entries are uncompressed and 16 KiB
aligned. Full Android tests, lint, instrumentation compilation, release isolation,
both APK assemblies and scoped hooks passed; both certificates match the shared
debug identity. All 38 combined route/provider/picker and actual JNI checks passed
on the disposable Android 16/API 36 x86-64 emulator. Four additional real cached
Activity checks passed for Back, background/destruction, expiry while routes are
empty and cleanup-failure admission after recreation. Their temporary test-only
process override was restored before the final ordinary-manifest build. No new
VPN handshake, provider playback, persistent-device modification or 16 KiB runtime
observation is claimed by this contract change.

This is implementation, not verified provider compatibility. Build, native
fixtures, installed-WebView proxy authentication, actual Proton playback and
TV results must be recorded independently below; earlier system-Proton playback
does not establish this new path. The remaining research sections retain their
original evidence and estimates.

### Transport verification on 2026-10-08

- The pinned Android build passed 600 debug and 416 diagnostic JVM tests,
  instrumentation compilation, release isolation and both APK assemblies.
  Both APK signing certificates match the shared debug-key reference. Lint has
  no errors; two new proxy-feature warnings remain despite explicit runtime
  capability checks, alongside the existing warnings.
- Seven Go fixtures passed, including a synthetic WireGuard peer handshake,
  destination DNS inside the tunnel, authenticated HTTP CONNECT byte forwarding,
  cancellation and rejection without direct fallback. Repeated race tests and
  vet passed. Native binaries cover arm64 and x86_64 with 16 KiB ELF alignment;
  this does not establish 32-bit Android or Shield compatibility.
- On the Pixel 6, Android 17 and System WebView 153.0.8010.36, the installed
  browser completed the local proxy authentication callback with synthetic
  credentials. The fixture deliberately returned 502 without contacting any
  provider; it proves the callback, not browser DNS-leak freedom.
  All 27 focused device tests passed, including actual JNI initialization and
  teardown for both transports, browser authentication and route/setup UI
  regressions. Synthetic WireGuard JNI initialization alone is not a handshake.
- With the user's saved Proton Japan configuration assigned to ABEMA and
  System network assigned to Twitch, native ABEMA News completed fresh guest,
  source and initial CDM setup and rendered video. Chillhop Radio also rendered,
  and both native playback clocks advanced concurrently during the bounded run.
  Android reported no active system VPN. The original provider page was not
  loaded; this tests the in-app tunnel rather than the companion Proton app.
  No fresh acoustic confirmation, packet-level leak audit or long-duration
  reliability claim is made. The account state was anonymous ABEMA plus the
  existing saved Twitch grant; no account credentials were inspected.
- One interrupted preparation/retry reported a playback-cleanup
  failure and refused another run. Force-stopping Tachiai restored operation;
  teardown under interruption still warrants further device investigation.

HTTP CONNECT has owned transport/TLS fixtures, not a commercial-proxy playback
observation. Provider acceptance of any particular exit remains an independent
condition; a saved profile name is not proof of its location or compatibility.

### Explicit Android Network prerequisite

The internal bound account-transport path accepts one supplied Android `Network`
and an absolute monotonic deadline of at most 90 seconds. It does not choose a
default network or bind the process. Direct System HTTPS uses that Network's
socket factory and resolver; the authenticated loopback proxy remains local.
Bound HTTP/SOCKS proxy connections and WireGuard's outer UDP sockets use the
same supplied Network. WireGuard destination DNS and TCP remain inside its
userspace tunnel. Existing unbound factories and ordinary application callers
retain their previous behavior. Bound OpenVPN/OpenConnect construction is
refused before backend allocation; their ordinary transports are unchanged.

The scope bounds waiting, rather than claiming Android can forcibly cancel a
blocking platform resolver. At most four distinct DNS workers may run, with
only outstanding same-host work shared. Cancellation retires the entire scope,
wakes waiters and refuses late answers. Actual resolver, synchronous socket-bind
and socket-creation work retain ownership until they finish. Accepted sockets
also require an explicit close receipt; cancellation and `Socket.isClosed` are
not cleanup confirmation. Borrowed Go descriptors stay live through synchronous
binding, and Android closes its own duplicate descriptor.

Unconfirmed native, resolver, descriptor or socket cleanup is sticky and retains
the actual owner. A bound WireGuard peer reservation spans construction, its
published route or engine (#275 stage 5) and cleanup; replacement for the same
key pair is allowed only after confirmed cleanup. Unknown cleanup quarantines that peer until process
exit. No key, peer digest, provider URL or platform exception is reported by
these ownership guards.

This is a prerequisite for operation-owned renewal in
[issue #294](https://github.com/altendky/tachiai/issues/294), with explicit bound
factories for account session, bootstrap and approval-browser routes. It adds
no scheduler, background consumer, account adoption rule, setting or UX exception.
The optional renewal handoff below subsequently connects the native HTTP and
approval-process factories. End-to-end renewal using a supplied Network and
actual Android Network behavior still require device evidence; host fixtures
and JNI compilation do not establish them.

Local verification passed the full pinned Go race suite, including 20 focused
Network tests, both Android ABI bridge builds, 2,383 debug JVM tests (44 new),
instrumentation compilation, debug lint and release isolation. The new tests
cover blocked platform work, same-host coalescing, original deadlines, borrowed
descriptor lifetime, WireGuard publication/reopen/close ordering, peer quarantine,
constructor rollback and the actual OkHttp socket-factory handoff. These are
owned fixtures; no supplied-Network provider or device trial was performed.

### Optional renewal Network handoff

The internal readiness entry can now capture one supplied Android `Network` and
the original absolute operation deadline. Native account verification and the
hidden approval browser receive that same immutable capability; each independently
owned resource creates a fresh egress scope. A second readiness observer waits
for the existing account operation without replacing its Network or extending
its deadline. The ordinary null-capability path remains unchanged.

Only the private START message carries a typed Network Parcelable with an
explicit bound-mode discriminator. Since #275 stage 5, the approval process
hands that Network back, with the job's deadline, in a WireGuard lease request
to the ordinary process's route owner; it starts no device of its own. Legacy START keeps its original four scalar
fields; partial, wrong-type, unknown or stale envelopes are refused. CANCEL and
results retain the existing scalar instance/owner/nonce/deadline identity and
cannot replace the captured capability. No Network handle enters saved account
state, diagnostics or an Activity intent.

The approval runtime publishes its scope owner before allocating a backend,
uses the bound approval route and cancels the scope before region/HTTP cleanup
waits. Partial and late preparation retain actual owners. Confirmed closure
after cancellation can release them; an earlier unknown cleanup verdict stays
failed even if work completes later. The remembered browser profile, normal TLS,
destination policy, proxy acknowledgment and grant-adoption checks are unchanged.

Renewal uses native HTTP and the hidden approval browser, not device-authorization
bootstrap. The Network-bound account binding explicitly refuses bootstrap rather
than falling back to its unbound implementation. No scheduler, Network-loss
observer, new permission, UI or ordinary caller is wired by this slice. JVM
fixtures use a typed mockable SDK Network for protocol identity; they do not
establish real Parcelable transport or supplied-Network behavior across Android
processes. Those remain separately controlled runtime acceptance.

Local handoff verification passed 2,402 debug JVM tests (19 new), instrumentation
compilation, debug lint and release isolation. The new cases cover strict START
admission, captured Network/deadline identity, independent scopes, observer
coalescing, bootstrap refusal and partial/cancelled cleanup. Go inputs are
unchanged from the verified two-ABI prerequisite build. No APK deployment,
provider operation or persistent device/profile change was performed.

### Owned renewal admission

Readiness now separates an internal owner reservation from observation. Only
the caller receiving a RAM-only lease can activate or cancel that exact
operation; another observer cannot replace its captured Network or deadline.
Reservation constructs the owner before dispatch, so a caller can retain its
lease before any provider work starts. The existing foreground check activates
its reservation immediately and retains the same observer-facing result.

An unactivated or queued reservation expires against its original deadline.
Its expiry handler and reconciliation before readiness observation cancel only
that still-pending owner. Active work retains its existing operation lifetime;
stale callbacks cannot cancel an active operation or a successor. Refused
dispatch or expiry scheduling also goes through actual operation cancellation.

Cancellation takes the operation's existing adoption lock before coordinator
invalidation. A committed replacement remains successful if cancellation arrives
after commit. Only the operation's actual cleanup receipt releases the owner and
profile reservation. Unknown cleanup remains retained, and rejected completion
delivery preserves the exact computed outcome through an in-process fallback.
No lease, operation, Network or candidate grant is persisted.

Admission itself adds no scheduling or product flow. The expiry-based job below
uses that control boundary. Runtime supplied-Network and background execution
acceptance remain separate from host regression coverage.

Local verification passed 2,436 debug JVM tests, including 34 new admission and
operation cases, plus main/instrumentation compilation, debug lint and release
isolation. Lint retained the same 29 warnings and one hint as the handoff baseline.
Coverage includes abandoned reservations, delayed expiry delivery, rejected or
partial dispatch, active/stale callback isolation, unknown cleanup retention and
actual operation adoption/cancellation ordering. No APK was assembled or deployed,
and no provider operation or saved device/profile mutation was performed.

### Expiry-based Android renewal job

On Android API 28 and newer, ordinary-process startup reconciles saved ABEMA
instances with a persisted, network-constrained JobScheduler job. Its earliest
due time is 15 minutes before the saved grant's natural expiry, but not before
half its accepted lifetime, so a playing feed can carry over to the replacement. An untouched
entry scheduled at natural expiry by an earlier version moves to that time. An
early attempt that does not renew, for example because the provider still
issues the current grant, tries again 10 and 5 minutes before expiry, then once
at natural expiry; uncertain cleanup and storage failures do not. Early
attempts are counted separately from the bounded retries after expiry. Execution rechecks unlocked
protected storage, instance/route ownership, the decoded expiry and current grant
generation. A record outside that lead, missing or invalid causes no provider attempt.
The supplied JobParameters Network is captured once for the original at-most
90-second operation; it does not fall back to the ambient network. System,
HTTP CONNECT and SOCKS5 routes use the existing bound transports. Since #275
stage 5, a WireGuard route joins an engine already held for its key, whose
outer traffic uses the default network, or else starts one job-bound engine
in the ordinary process; see the
[route owner](#subsequent-native-transport-implementation).
Bound OpenVPN/OpenConnect remains unsupported and defers before provider work.
API 26/27 retains foreground renewal because the assigned job Network API is
unavailable there.

Default-process initialization does not run in the approval, guest or playback
process. The JobService requires the system BIND_JOB_SERVICE permission; normal
ACCESS_NETWORK_STATE and RECEIVE_BOOT_COMPLETED permissions support its network
constraint and persisted scheduling. It adds no background Activity, notification,
foreground service, account screen or alternate sign-in flow. Interaction
requirements defer to the existing foreground account flow.

The private no-backup scheduling file contains only bounded public metadata:
opaque instance/schedule IDs, job ID, public grant generation/acceptance/expiry
times, due time, attempt count and a closed disposition. It contains no grant,
identity, owner proof, route, Network or diagnostic. A RUNNING marker is committed
before activation. Cold recovery converts an interrupted attempt to a durable
deferral; corrupt or unreadable metadata disables dispatch instead of resetting
attempt history. Repeated reconciliation of the same generation cannot clear a
deferral. Every actual scheduling call publishes a fresh invocation key, including
rearming an early delivery; late Stop/Network callbacks cannot control a successor.

Stop and Network changes retire only the owned lease. Job completion is separate
from actual cleanup; unknown cleanup retains the operation and prevents automatic
retry. Only a confirmed pre-TLS availability failure permits retry, with at most
three provider attempts per generation and two-/ten-minute backoffs. TLS, generic
IO, interaction, storage and interrupted/uncertain outcomes defer. Configuration
wakeups recheck protected owner/generation and leave unrelated providers alone.
Accepted replacements and Forget update scheduling after their existing account
boundaries; tentative storage writes are not scheduling hooks.

An early attempt is the exception to Stop withdrawing scheduled work. The job's
90-second limit and the operation's deadline are the same instant, and the job's
timer fires first. Before 2026-11-20 its Stop deferred the RUNNING early attempt
before the cancelled operation reported, so the early-step fallback above never
ran and nothing was scheduled before natural expiry. Stop now leaves an early
attempt for its outcome to settle: it moves to the next early step or natural
expiry. A natural-expiry attempt is still withdrawn by Stop.

Since #635 step 4, a job that finds a renewal already in flight for the same
account scope (instance, grant snapshot and route pool) joins it instead of
deferring. The joined renewal counts as the job's attempt and its result is
adopted under the policy above: success completes, a temporary failure retries
only with the same pre-TLS availability evidence, and interaction, storage and
unconfirmed-cleanup results defer. The job only reads that renewal's in-process
result; its Network is never handed to it, and the job starts no second
renewal. A joined renewal still running at the job's 90-second deadline, or at
Stop, is left running: the job settles its own attempt as a Stop (an early
attempt falls back as above). Work for a changed scope, another instance's
renewal holding the device slot, or a remembered result still defers.

Since #635 step 5, the main process also keeps an in-memory timer for each
saved grant while it is alive, due at the job's first due time. It is
rescheduled on process start, accepted replacements, Forget and route or setup
changes. When it fires, it renews through the foreground readiness path: the job's
lead, but the process's own route rather than a job Network, the device's single
renewal slot and the readiness retry loop. It joins a renewal already in flight,
including the job's, and the job joins the timer's. It makes one attempt per
grant generation, or one more after a route or setup change, and is postponed
while a manual approval holds the approval browser. Since 2026-11-24 (#682), an
attempt that ends without a result is retried up to twice, as described under
[renewal stalls in frozen processes](#renewal-stalls-in-frozen-processes--2026-11-24).
The job remains the wake-up when the process is dead.

Scheduling failure preserves desired metadata for later reconciliation without
consuming a provider attempt. Running jobs are not replaced merely to update
metadata. API 34 adds the Network-change callback; older supported versions rely
on JobScheduler stop/failure handling while their captured network binding still
prevents ambient migration. Android quotas, battery/network constraints, force
stop and process death prevent promises of exact timing or guaranteed closed-app
execution.

The reviewed implementation passed 2,469 local JVM tests, including durable
consume/crash recovery, finite retries, stale callbacks, targeted mutation checks,
Stop/receipt ordering and callback isolation. Compilation, debug lint with the
same baseline findings, release isolation and 15 manifest-isolation fixtures
passed. App/test APKs were built and both matched the shared debug certificate.
An explicitly approved provider-free smoke then passed on a fresh API 36
Android 16/x86-64 AVD with software rendering and KVM. One opt-in test took
2.035 seconds and observed unforced system delivery, production service binding
and retirement of a synthetic job without account authority. Its 99.931-second
driver pass receipt also includes fresh boot and installation; it is not a
provider-operation duration. Persistent AVD data and the phone were untouched.

The immediate post-shutdown inventory guard refused confirmation. Its original
receipt remains distinct from a later postflight under the global emulator lock,
which confirmed the owned PID, emulator process and ADB device were absent.
The transient guard's exact cause remains unknown. No second fixture was run.
This smoke does not exercise provider renewal, a remembered session, actual
Network Parcelable delivery or process-death recovery. Cold closed-app renewal
and physical naturally expired acceptance remain open.

#### Debug renew-now trigger and renewal check — 2026-11-24

A renewal change used to be verifiable only at the next due time, hours away
(#689). Debug builds add a renew-now trigger that runs the pre-expiry timer's
own attempt now: the same timer entry, readiness admission and slot, operation,
approval-browser service, route and grant handoff. Only the due time is
bypassed. That check is enforced at the timer, at the readiness admission's
renewal lead and in the operation's record match, so the trigger opens all
three for the saved grant's current generation only. That admission closes at
the next operation result, or after the timer run's and operation's limits
(three minutes), whichever is first.

- **Reach:** a `ContentProvider` in the default process, declared only in the
  debug manifest. The system refuses it to callers without `DUMP`, which only
  the shell and system hold, and `call()` also accepts only the shell or root
  UID. It is disabled in the local inspection build, like the other debug
  probes. The release manifest omits it, as `verifyReleaseIsolation` checks.
  The main-source entry it calls returns `UNAVAILABLE` unless
  `BuildConfig.DEBUG`.
- **Refusals** (closed constants, also logged as `TRIGGER_RESULT result=…`):
  `NO_ACCOUNT` without a saved ABEMA grant; `AMBIGUOUS` when several instances
  have one and none was named; `RUNNING` while the timer, the job or any
  approval slot (#1483; including an unconfirmed cleanup) is busy;
  `WINDOW_SPENT` when this process's timer already attempted this grant
  generation; `MANUAL_APPROVAL` while a manual approval holds the browser;
  `UNAVAILABLE` otherwise.
- An accepted trigger spends the window like the due attempt, so the due time
  does not fire again for that generation in this process. The renewal job is
  unchanged.
- **Job `Network` (#275 stage 5):** the trigger runs the timer's attempt, so
  its routes are the process's own, not the job's. Method `renew-job-network`
  instead captures the device's active `Network` for that one attempt, as the
  job captures its JobParameters `Network`, so the account checks and the
  approval browser take the job's route path: join a held engine or start a
  job-bound one. It skips only the job's scheduling ledger, and it logs
  `TRIGGER_JOB_NETWORK` when the attempt starts. Without an active `Network` it
  returns `UNAVAILABLE`. A retry after a result-less attempt uses the process's
  own route.

`mise run android-abema-renewal-check <serial> …` drives one forced renewal on
an explicitly chosen device; see the
[development-device guide](android-development.md#abema-renewal-check). Each
run is a real ABEMA account confirmation, so it stays manual: not in CI or a
loop.

On `tachiai-dev` (API 36, x86-64, software rendering) on 2026-11-24, with the
stream picker in front:

- **Without #687,** both processes were ranked cached (adjustment 905). The
  freeze step froze them 4.2 s after the trigger, just after `PAGE_COMMITTED`.
  In earlier runs without the step taking effect, the system's own freezer
  froze them at about 11 s, after `REGION_HTTP_200`. On thaw after 100 s, the
  overdue deadlines reported `OPERATION_RESULT result=TEMPORARY_FAILURE
  cleanupConfirmed=false phase=LIFETIME reason=DEADLINE`: the #682 stall.
- **With #687 merged locally,** the hold kept both processes out of the cached
  state while they worked. `OPERATION_RESULT result=SUCCESS
  cleanupConfirmed=true` came after 15.6 s and 17.8 s in two runs. In one of
  them the system froze the approval browser's idle process after its
  `BROWSER_RESULT result=DELIVERED` and confirmed cleanup, which the check
  reports separately and does not count.

#### Renewal diagnostics in logcat — 2026-11-20

A stalled renewal used to leave no trace (#582). On the SHIELD, two attempts
logged `PAGE_STARTED` and then nothing: one renderer was lost under memory
pressure, and in the other the main frame never committed. Each attempt now ends
with closed-category logcat lines and nothing else (no URL, identity, nonce,
grant or exception text):

| Tag | Line | Process |
| --- | --- | --- |
| `TachiaiAbemaApproval` | `event=RENDERER_GONE crashed=<Boolean>` | approval browser |
| `TachiaiAbemaApproval` | `event=PAGE_COMMIT_TIMEOUT` | approval browser |
| `TachiaiAbemaApproval` | `event=APPROVAL_END automatic=… success=…` plus the frozen diagnostic fields | approval browser |
| `TachiaiAbemaRenewal` | `BROWSER_RESULT result=…` plus the diagnostic fields | approval browser |
| `TachiaiAbemaRenewal` | `OPERATION_RESULT result=… cleanupConfirmed=…` plus the diagnostic fields, and `OPERATION_PRODUCER …` when the browser supplied one | default |
| `TachiaiAbemaRenewal` | `JOB_JOINED early=…`, `JOB_STOPPED early=…` and `JOB_SETTLED outcome=… early=… disposition=…` | default (job path only) |
| `TachiaiAbemaRenewal` | `RETRY attempt=… reason=…` (`TEMPORARY_FAILURE` or `CANCELLED`) | default (foreground readiness only, #635) |
| `TachiaiAbemaRenewal` | `TIMER_SCHEDULED`, `TIMER_POSTPONED reason=MANUAL_APPROVAL`, `TIMER_FIRED` and `TIMER_RESULT result=…` | default (pre-expiry timer, #635) |
| `TachiaiAbemaRenewal` | `TIMER_TRIGGERED` and `TRIGGER_RESULT result=…` | default (debug renew-now trigger, #689) |
| `TachiaiAbemaRenewal` | `TRIGGER_JOB_NETWORK` | default (debug trigger with the job's `Network`, #275) |

The diagnostic fields are `phase`, `reason`, `progress`, `region`, `account`,
`transport`, `transportPhase`, `transportCancelled`, `startup` and `cleanup`.
Logcat is not persistent, so the scheduling file and failure journal still hold
no renewal diagnostic.

An automatic renewal page that starts but does not commit within 30 seconds (or
the remaining operation deadline, if shorter) now fails as `phase=PAGE
reason=DEADLINE`, instead of waiting silently for the whole operation deadline.
Interactive approval is unchanged. Neither this nor renderer loss is a retryable
availability failure, so retry policy is unchanged apart from the early-attempt
Stop fix above.

Why the 16:12 main frame never committed is not established. The route proxy
had accepted the request, and the renderer stayed alive until the system killed
the process five minutes later, after the attempt had ended. A later attempt on
the same route and device succeeded within three seconds.

#### Renewal stalls in frozen processes — 2026-11-24

An automatic renewal on a Pixel 6 stalled after `PAGE_COMMITTED` and was
recorded only when the user returned to Tachiai, about a minute after its
deadline (#682). The cause is Android's cached-app freezer. Renewal runs in the
main process (route engine, deadlines, grant handoff) and in the
`:abema_approval_browser` process that the main process binds (since #1483,
the process of the renewal's approval slot, `:abema_approval_browser` or
`_1`). A launcher
start hands off from `MainActivity` to the stream picker and viewer
(`CachedPrototypeActivity`), which run in the `:prototype_cached_player`
process. So the main process is visible only while a screen such as Providers
or Routes is open. Otherwise, with no job running, Android ranks both renewal
processes as cached and freezes them about 10 seconds later. That stops the page, the route and every deadline until
the main process is visible again.

This was reproduced on `tachiai-dev` (API 36, WebView 133) in two ways. One was
`install -r` followed by a launcher start: the timer fired, the stream picker
opened in the player process, and `ActivityManager` froze both processes after
`REGION_HTTP_200`. The
other was a cold boot, where the renewal job ended before the timer's renewal
finished. In both cases `dumpsys activity lru` listed both processes as cached
and frozen, and the browser's WebView DevTools socket did not answer. Returning
to the main screen thawed them. Both overdue deadlines then ran in the same
instant, and the main process recorded `cleanupConfirmed=false` before the
browser could report its confirmed cleanup. The SHIELD's 16:12 attempt above
also ended with both processes killed while cached, which fits the same
mechanism. That attempt was not reproduced.

The following changes address this:

- While any renewal operation is in flight (job, timer, readiness or account
  access), the main process keeps one JobScheduler job running. It is a hold
  job under ID `0x54410010`, just past the ledger's range, and it runs in
  `AbemaRenewalJobService`. It is expedited on API 31+ when the platform
  accepts that, and otherwise an ordinary job. Its only constraint is a
  network. An executing job keeps the main process, and the browser process it
  binds, out of the cached state. The hold carries no account data, Network or
  route, starts no provider work and is not persisted. It ends when the
  operation completes, or 30 seconds after the operation's deadline if
  completion never arrives. Ledger reconciliation never cancels it. A refused
  hold leaves renewal as before, and the next renewal asks again. If the
  platform stops the job early, a new one is requested at once rather than
  after JobScheduler's backoff, which is longer than the freezer's delay. If
  the process dies, a hold left pending may still start it once; the hold
  then finishes at once. It adds no notification, foreground service or
  Activity.
- In the main process, the browser's lost-result guard (deadline + 7 s) no
  longer fires when the deadline's own cancellation has already armed its
  7-second watchdog. After a freeze, the browser still gets 7 seconds to report
  cleanup, so a thawed attempt is not left with unconfirmed cleanup that is
  never retried and holds the device's renewal slot.
- The pre-expiry timer (#635 step 5) retries an attempt that ended without a
  result, 30 seconds and then 2 minutes later, at most twice per window. An
  attempt without a result is `TEMPORARY_FAILURE`, or `STOPPED` or `TIMED_OUT`
  before any result. The readiness retry loop can't cover these: it needs 20
  seconds left before the caller's original deadline, and a deadline failure
  leaves none. #582 left retry policy unchanged, and this is the case it
  didn't cover. Final, interaction and storage results are still not retried.
  An unconfirmed cleanup reads as a temporary failure, but its retained work
  keeps the renewal slot, so a retry only observes that result again. A
  retry still waits for a manual approval, and a
  renewed or replaced grant has its own schedule. The job's ledger policy is
  unchanged.

New logcat lines use closed constants and counts only (no URL, host, identity,
nonce, grant or exception text):

| Tag | Line | Process |
| --- | --- | --- |
| `TachiaiAbemaRenewal` | `HOLD_SCHEDULED`, `HOLD_REFUSED`, `HOLD_STARTED`, `HOLD_STOPPED`, `HOLD_ENDED` | default |
| `TachiaiAbemaRenewal` | `BROWSER_DEADLINE lateMs=…` | default |
| `TachiaiAbemaRenewal` | `BROWSER_STALL lateMs=… sinceProgressMs=… page=… pendingMain=… pendingRegion=…`, then one `BROWSER_STALL kind=… admitted=… policyRefused=… inactiveRefused=… errors=…` per request kind, at the browser's lifetime deadline | approval browser |
| `TachiaiAbemaApproval` | `event=PAGE_COMMIT_STALL` with the same fields and lines, after `PAGE_COMMIT_TIMEOUT` | approval browser |
| `TachiaiAbemaRenewal` | `TIMER_RETRY_SCHEDULED attempt=…` | default |
| `TachiaiAbemaRenewal` | `JOB_STOP_CAUSE cause=…` (`SYSTEM`, `NETWORK_CHANGED`, `SCOPE_CHANGED`, `DEADLINE`, `FORGOTTEN`, `DISABLED` or `DESTROYED`) before `JOB_STOPPED` | default (job path only) |

What the stall fields mean:

- `lateMs` is how far past its due time the deadline callback ran. A large
  value means the process was frozen or otherwise not running.
- `sinceProgressMs` is the time since the page's last state change or admitted
  request, left out when there was none or no clock.
- `admitted`, `policyRefused`, `inactiveRefused` and `errors` are counts for
  the line's request kind: `MAIN`, `GATEWAY`, `REGION` or `OTHER`. Until #1320
  one line held every kind's counts (`admitted=main:1,gateway:0,…`).
- WebView reports no completion for ordinary subresources. Only the main frame
  (until it commits or fails) and the region check this app performs itself
  report a pending count.

The job stop that cancelled the phone's first attempt right after the update
(`JOB_STOPPED early=false`) also appeared at the emulator's cold boot. Its
trigger is not established. `JOB_STOP_CAUSE` now records it.

### Private Network parcel fixture

A separate opt-in instrumentation fixture exercises an actual active Android
Network through Messenger/Binder into a non-exported debug service in the exact
approval-browser process. It uses the production START envelope and decoder,
checks private Network equality and the original request/deadline after the
round trip, and rejects ten malformed bound envelopes alongside valid bound and
legacy cases. Its finite service owner acknowledges handler retirement before
the test releases the binding. No Network handle or private payload is printed.
The probe constructs no renewal operation, browser, provider runtime or route.
Release-isolation checks exclude its service from ordinary release builds.

Run this fixture only on a newly agreed disposable emulator with host-verified
empty app state before installation. Instrumentation starts the normal
Application, which can schedule real renewals on configured data before any
test guard runs. The in-app guard first drains empty startup reconciliation,
then permits only the three exact empty startup coordination locks and an
optional strictly decoded empty public scheduler ledger; it refuses private
preferences and unknown files without opening them. This guard does not replace
the clean-device schedule or authorize use on a persistent configured AVD.

The opt-in is `tachiaiFreshNetworkParcel=true`, with the exact
`AbemaRenewalNetworkParcelDeviceTest` class selected. Acceptance requires ARMED,
PASSED and one executed JUnit test, plus independent binding and emulator shutdown
confirmation; a skipped test or zero exit status alone is insufficient.
One separately approved run passed on November 2, 2026 using signed source
`543b080462c27a865102c7f950d419e2e62e5147` and the verified shared-signed APKs.
The new API 36/Android 16 x86-64 AVD used KVM, software rendering, 2 GiB/2 cores
and no snapshots. Host preinstall emptiness was confirmed before either install;
no configured account, persistent AVD or phone was used. The exact one-test
lifecycle, ARMED/PASSED markers and all twelve cases passed in 6.113 JUnit
seconds. Driver elapsed time was 135.389 seconds including fresh boot, installs,
execution and cleanup. Independent normal-shutdown acknowledgement, owned
process exit and two empty process/ADB-emulator inventories were confirmed under
the global lock. Handler retirement and binding release were also confirmed.
This establishes the same-UID private Parcelable/codec boundary only;
JobParameters Network provenance, socket/resolver binding, provider renewal,
process-loss recovery and physical-device acceptance remain separate.

## Recommendation and scope

Keep the external system VPN as the current baseline. If routing becomes an
approved feature, start with named profiles and a credential-free, native HTTP
proxy fixture. Do not label that result complete per-source routing until all
of a source's preparation, licensing and media requests follow its route.
ABEMA's Chromium requests make that a separate architectural gate.

An app-owned WireGuard userspace network stack is a plausible later backend,
not a drop-in capability of the Android WireGuard tunnel library. Android's
ordinary per-app VPN rules and a WebView profile cannot select independent
exits for Tachiai's two feeds. A remote HTTP proxy is the smaller first
experiment, provided its request coverage, authentication and failure behavior
are verified.

These recommendations are provisional. The existing
[requirements](requirements.md#initial-non-goals) exclude geographic-restriction
circumvention and VPN bypass from the initial product. Researching transport
options does not change that scope, establish provider permission, confer
content entitlement or authorize new private API/DRM behavior. Any integrated
routing implementation needs an explicit product/security review. Existing
[media-origin approvals](media-origin-approvals.md) and
[security boundaries](security-and-privacy.md) still apply behind a proxy.

Evidence classifications below mean:

- **Documented:** primary platform/vendor documentation or inspected source.
- **Inferred:** an engineering consequence or proposed design, not tested here.
- **Unknown:** exact application behavior still needs validation.

There is no exact-application routing test establishing compatibility on the
Pixel 6 or NVIDIA Shield. Phone findings do not imply TV, iOS or desktop support.

## What needs routing in this application

The current default Prototype uses native players, but not exclusively native
HTTP. A route must belong to a playback session, not its visual A/B label or
primary/secondary position. Swapping videos must not swap sockets or exits.
Two copies of one source must be able to select different profiles; hostname
rules alone cannot distinguish those copies.

The following code ownership is **Documented** at the baseline commit. Links
are fixed to that commit, not a changing branch.

| Surface | Current transport | Routing implication |
| --- | --- | --- |
| Twitch grant validation, device/token requests | Native `HttpsURLConnection` | Native connection factory seam; external browser activation is separate. |
| Twitch playback-access query | Native bounded HTTP | Route this along with subsequent HLS, not just video segments. |
| Twitch HLS manifests and segments | Media3 custom bounded datasource | Per-session datasource injection is the useful seam. |
| ABEMA public runtime bundle download/cache verification | Separate native HTTPS downloader | Declare whether immutable public artifacts use a shared system route or the session route; do not silently exempt them. |
| ABEMA fresh guest, media token, source metadata/gateway | Chromium `fetch` in the cached bootstrap WebView | Not affected by native HTTP connection factories. |
| ABEMA selected MPD, refresh, initialization/index/media | Native bounded HTTP and Media3 | Preserve source admission, budgets, Range handling and TLS checks. |
| ABEMA initial license exchange | Native CDM callback delegates to the slot's Chromium runtime | License HTTP is Chromium, not a native `HttpMediaDrmCallback` transport. |

Evidence:

- [Twitch transport](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/main/kotlin/net/fstab/tachiai/provider/twitch/TwitchDeviceHttpTransport.kt#L46-L117)
  and [access/media policy](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/main/kotlin/net/fstab/tachiai/provider/twitch/TwitchNativePlayback.kt#L20-L64).
- [Native datasource](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/main/kotlin/net/fstab/tachiai/platform/media/BoundedMediaDataSource.kt#L21-L159)
  and [access transport](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/main/kotlin/net/fstab/tachiai/platform/net/AccessProbeHttp.kt#L37-L98).
- [ABEMA preparation and native creation](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/debug/kotlin/net/fstab/tachiai/provider/abema/CachedPrototypeAbemaSession.kt#L196-L455)
  and [Chromium bootstrap requests](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/debug/assets/abema/native-bootstrap.js#L129-L347).

Later, scrub-preview images (#673: ABEMA timeline sprites, the Twitch
storyboard query, JSON and sheets) use the feed's own route session through
native bounded HTTPS, not the System network, although ABEMA's image host needs
no Japanese exit. The ABEMA image host is in the playback CONNECT host list.
Twitch's per-VOD CloudFront storyboard hosts are admitted there by the route
bridge token `d*.cloudfront.net` (#683, user request 2026-11-24): exactly one
label of `d` plus 8–32 lowercase alphanumerics, the shape the app accepts, not
other CloudFront hosts, so imported Twitch routes can show previews too. The
same token carries the replays' video
([#1658](https://github.com/altendky/tachiai/issues/1658)); the player itself
admits only what a replay's own playlists name.

Both feed slots currently run in one presentation process. Historical and
cached prototypes have different named processes and WebView data-directory
suffixes, but neither creates a process per feed or a separate application UID.
Both cached ABEMA helpers use the same process/profile. The older page-backed
and single-WebView experiments have broader browser subresource traffic,
including provider-controlled media and advertisements; they are not covered
by this native request map.
[Debug process declarations](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/debug/AndroidManifest.xml#L3-L18),
[WebView initialization](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/debug/kotlin/net/fstab/tachiai/feature/presentation/PrototypeActivity.kt#L79-L86).

Historical page-backed ABEMA and the composite's Twitch child keep page assets,
browser authentication/storage, original-player manifests/media, license and
advertisement/analytics traffic in Chromium. The generic interceptor serves
packaged resources, not a full native routing replacement. Inspect those paths
separately if they become routing targets:
[BrowserPane interception](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/main/kotlin/net/fstab/tachiai/platform/web/BrowserPane.kt#L189-L203),
[composite browser setup](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/main/kotlin/net/fstab/tachiai/feature/diagnostic/AbemaTwitchSingleWebContentsProbe.kt#L47-L59),
[official embed construction](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/main/assets/twitch/composite.js#L71-L75).
External browser authorization and other installed apps remain outside a slot's
connection factory. Routing never licenses Tachiai to collect their cookies.

The prior [native experiments](native-access-experiments.md) recorded
user-controlled system Proton connectivity, not per-feed routing or independently
verified exit geography. A VPN icon proves neither the selected exit nor a
provider's acceptance of it. Provider session/IP affinity across preparation,
license, manifests and refresh remains **Unknown**.

## Candidate comparison

Effort is an author estimate for a bounded prototype by an engineer familiar
with this app, not a quote or schedule commitment. Production security, TV UX,
testing and maintenance add work. Costs are categories, not current plan prices.
All independent-feed outcomes in this table are untested in Tachiai.

| Approach | Actual selection boundary / fit | External VPN coexistence | Setup and operating cost | Estimated prototype effort |
| --- | --- | --- | --- | --- |
| External VPN with guidance/status/handoff | Whole device or application; good current shared-route baseline, not two independent feeds | Uses the existing VPN | Installed companion, account and any subscription; no Tachiai tunnel infrastructure | Days for guidance; provider automation has unknown API support |
| Native HTTP/CONNECT/SOCKS proxy | Explicit client/connection per session; technically matched to native seams, incomplete for ABEMA Chromium | Proxy connections normally follow the system route, possibly through Proton | User-supplied endpoint and optional proxy credential; service fee or gateway/egress cost | Weeks for bounded native coverage and fixtures |
| WebView proxy override | Host-process-wide; mismatched to two independent helpers in the current process | Proxy's outer connection still follows system routing | Same endpoint costs; potentially isolated host processes and IPC | Weeks for one shared route; several weeks or more for per-feed isolation |
| Import WireGuard into stock Android tunnel backend | System VPN / selected applications; not a per-feed socket API | A new system VPN displaces the existing service | User configuration plus server/provider account | Weeks for shared routing, consent and lifecycle; does not solve independent feeds |
| App-owned WireGuard userspace stack | Explicit dialer/netstack per route; plausible independent-feed backend with local proxy bridge for WebView | No second OS VPN required; outer tunnel may itself traverse Proton | Imported secret configuration, native bindings, endpoint infrastructure and bandwidth | Months; high uncertainty around Android/TV integration and confinement |
| Custom `VpnService` with one or multiple upstream tunnels | Application TUN plus custom flow broker; app lists alone cannot identify feeds | Replaces Proton; a single engine could multiplex upstreams, but would need source-aware flow mapping | VPN consent, foreground service, tunnel configuration and infrastructure | Months for genuine per-source routing and leak/recovery testing |

The complementary matrix describes proposed UX, not existing Tachiai controls.
All new backends need separate phone and Shield validation; iOS/desktop remain
later investigations rather than inherited support.

| Approach | Configuration level / everyday usability | Switching behavior | Android phone/tablet and TV fit |
| --- | --- | --- | --- |
| External companion | Simple named guidance; configure account/exit in another app | Manual companion switch then retry; both feeds may be interrupted | Existing phone workflow; companion TV availability varies; no per-feed control |
| Native proxy | Intermediate import with simple saved-profile selection; advanced auth/timeouts only where supported | Session-scoped restart; ordered fallback only after confinement tests | Native APIs available; TV needs usable import; ABEMA coverage incomplete |
| WebView override | Shared route is simple; independent routes require hidden host-process complexity | Await override completion and restart affected browser session; current shared process affects both | Runtime feature check on every device; independent hosts unverified |
| Stock WireGuard backend | Intermediate secret-file import, then simple tunnel selection | System VPN/tunnel replacement; shared-route interruption | Android library documented; TV consent/import/lifecycle unverified |
| Userspace WireGuard | Intermediate import; advanced DNS/address/MTU; simple per-source profile once validated | Explicit route-instance restart; no assumed automatic provider recovery | Custom bindings/bridge required; no Tachiai phone/TV compatibility evidence |
| Custom OS VPN | Advanced engine setup can be hidden behind named profiles; consent/service remains visible | TUN/app-rule changes may affect both feeds; custom flow ownership needed | Android service APIs available; independent routing/TV UX unverified |
| Guided remote gateway | Guided endpoint import; self-host administration remains advanced | Inherits selected proxy/tunnel backend behavior | Client backend determines support; reachable gateway alone proves no device fit |

### External VPN and companion profiles

**Documented:** Android permits one active `VpnService` per user/profile.
Allowed/disallowed VPN lists select applications, not playback panes. A VPN may
permit bypass via `allowBypass`; lockdown prevents non-VPN connections.
[Android VPN guide](https://developer.android.com/develop/connectivity/vpn).

**Inferred:** Keep an explicit “System network” option, show only observed VPN
presence and offer an ordinary launcher handoff to a user-selected companion.
Return to Tachiai with a manual retry, not a claim that a named exit connected.
Do not depend on Proton private activities or UI automation as a production API.
No supported public third-party profile-selection/result API was established
by this research; the [Proton app manifest](https://github.com/ProtonVPN/android-app/blob/master/app/src/main/AndroidManifest.xml)
is not such a contract.

For a simple setup, the user chooses the companion's profile themselves, then
both feeds inherit the system route. Companion split tunneling can include
Tachiai while excluding other apps, but cannot split Tachiai A from B. This is
acceptable if both sources can use the same network; it is explicitly not the
independent-route feature.

### Native HTTP proxies

**Documented:** Android's Java URL API provides explicit
[`openConnection(Proxy)`](https://developer.android.com/reference/java/net/URL#openConnection(java.net.Proxy)).
That API also warns that protocol handlers without proxy support may ignore
the parameter; exact HTTPS/SOCKS behavior must pass the fixture, not merely compile.
Media3 supports custom `HttpDataSource` factories and recommends contract tests
for custom stacks.
[Media3 network stacks](https://developer.android.com/media/media3/exoplayer/network-stacks).

**Inferred:** Supply a session-bound connection factory to existing transports,
including validation, access, bundles where required, manifests and media.
Avoid global `ProxySelector`, `Authenticator` or process-network changes for
per-source selection. A new networking library is optional, not prerequisite
architecture. Keep the existing bounded datasource's policy outside the chosen
transport; replacing it with an unrestricted Media3 factory would regress the
current safety model.

HTTP CONNECT can transport provider HTTPS without terminating provider TLS.
An HTTPS proxy adds encryption to the proxy connection. SOCKS support, proxy
authentication and DNS resolution differ between native libraries and Chromium;
do not promise one imported proxy definition works identically in both.
Native proxy credentials must be scoped to the proxy and never forwarded to an
origin. Certificate failures must remain fatal.

For the first native fixture, use a credential-free HTTP CONNECT proxy for
controlled HTTPS origins, assign it to one source and leave the other on System
network. Java's documented [`Proxy`](https://developer.android.com/reference/java/net/Proxy)
selects HTTP/SOCKS and an address, not a TLS-to-proxy scheme. Supporting an HTTPS
proxy securely is a separate transport capability to validate. Intermediate
users could then import supported named proxy profiles. ABEMA must remain
labelled unsupported for a profile until its Chromium route is also handled.

### WebView scope and isolation

**Documented:** `ProxyController` is process-specific, applies to all WebViews
in its scope, requires the `PROXY_OVERRIDE` feature and applies changes
asynchronously. Wait for the completion listener before loading. Its override
ignores system proxy settings; this does not mean it bypasses a system VPN.
[ProxyController](https://developer.android.com/reference/androidx/webkit/ProxyController).
Rules accept HTTP, HTTPS or SOCKS endpoints, scheme filters, ordered alternatives
and direct/bypass rules.
[ProxyConfig.Builder](https://developer.android.com/reference/androidx/webkit/ProxyConfig.Builder).

**Documented:** WebView profiles separate browsing data. The current API has
no documented per-profile proxy setter.
[Profile](https://developer.android.com/reference/androidx/webkit/Profile).
Separate host processes require distinct WebView data directories configured
before initialization.
[ProcessGlobalConfig](https://developer.android.com/reference/androidx/webkit/ProcessGlobalConfig).
WebView networking resides in the embedding host process, not independently in
each sandboxed renderer.
[Chromium WebView architecture](https://chromium.googlesource.com/chromium/src/+/HEAD/android_webview/docs/architecture.md).

**Inferred:** Separate ABEMA helper host processes plus explicit IPC could be a
future boundary for distinct overrides while keeping native presentation in
the viewer. This requires fresh session ownership, cancellation and crash
handling; it is not obtained by creating another WebView or renderer. The
historical two-provider single WebView cannot route frames independently by
calling `ProxyController`. Hostname bypass rules fail for duplicate sources or
shared CDNs and must not stand in for source identity.

**Documented for Chromium, not verified for the installed WebView:** its proxy
documentation describes proxy-side destination DNS for HTTP and SOCKS5, TCP-only
SOCKS URL traffic, no SOCKS5 authentication, and ignored credentials embedded in
manual proxy URLs. HTTPS proxies do not negotiate QUIC.
[Chromium proxy behavior](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md).
**Unknown:** exact WebView authentication callbacks, auxiliary DNS, service
workers, bypass behavior and pooled-connection transitions. A local proxy
bridge would need its own authorization and isolation, not an unauthenticated
LAN listener. Never reroute browser content through a native JavaScript bridge
or convert intercepted requests into unrestricted native fetches.

### WireGuard and OS VPN alternatives

**Documented:** the official Android embedding option is the tunnel library.
Its `GoBackend` establishes an Android `VpnService` TUN, protects outer sockets
and brings down its current tunnel before bringing up another.
[Embedding options](https://www.wireguard.com/embedding/),
[GoBackend implementation](https://git.zx2c4.com/wireguard-android/tree/tunnel/src/main/java/com/wireguard/android/backend/GoBackend.java).
Importing two files into that backend is not evidence of simultaneous routes.

**Documented:** wireguard-go has an in-memory netstack; its upstream HTTP
example connects a WireGuard device to that stack and supplies its dialer to
an HTTP transport.
[Netstack implementation](https://git.zx2c4.com/wireguard-go/tree/tun/netstack/tun.go),
[HTTP-client example](https://git.zx2c4.com/wireguard-go/tree/tun/netstack/examples/http_client.go).
**Inferred:** multiple independently owned stacks could support per-source
routes without an OS VPN. Android bindings and a bounded loopback CONNECT/SOCKS
bridge for WebView would still have to be built and tested. This is not a
reason to introduce a shared Rust/KMP core.

**Documented:** Proton supplies standard WireGuard configurations selected by
the user on its account site. Its guide discusses simultaneous tunnels with
compatible clients/routers and separate address/DNS configuration. That does
not establish compatibility with Android's stock tunnel backend.
[Proton configuration guide](https://protonvpn.com/support/wireguard-configurations).
**Unknown:** plan accounting for several custom tunnels, configuration lifetime,
revocation and support for a proposed Tachiai backend. Account login remains
outside Tachiai; import a user-exported configuration, not Proton credentials.

A custom OS VPN could forward flows into multiple upstream tunnels inside its
one service. **Inferred:** it would require explicit source-aware socket/flow
ownership, probably a broker shared with application transports. Destination
IP/port inference alone is unreliable for shared hosts and duplicates. Android
[`Network` socket APIs](https://developer.android.com/reference/android/net/Network)
can select a network, but do not inherently identify a feed or override VPN
policy. Process-wide binding would affect both current slots. OS VPN lifecycle
also requires user consent, cancellation/revocation handling and foreground
service operation; app rules change at TUN establishment.
[`VpnService.Builder`](https://developer.android.com/reference/android/net/VpnService.Builder).

License review is a prerequisite, not permission to copy implementations:
[WireGuard Android](https://git.zx2c4.com/wireguard-android/tree/COPYING)
is Apache-2.0;
[wireguard-go](https://git.zx2c4.com/wireguard-go/tree/LICENSE) is MIT;
[gVisor](https://github.com/google/gvisor/blob/master/LICENSE) includes
Apache-2.0 and additional file notices. Pin actual dependencies, inventory
transitive/native components and distribute required notices before shipping.

### Guided profiles and remote gateways

These are setup options layered on the transports above, not a seventh routing
primitive. Support user-supplied standard proxy or WireGuard profiles first,
with optional provider-specific import guidance. A future catalogue could
describe supported capabilities without embedding provider account passwords.
No profile format should be hard-coded to Proton, Japan or ABEMA.

A self-hosted gateway needs a reachable host, secure administration, software
updates, bandwidth and an acceptable exit network. A managed proxy/VPN needs
an account, suitable endpoint/plan and verification of simultaneous-use limits.
Neither guarantees provider acceptance. Remote gateways must be explicit
forwarding endpoints, not servers that receive provider cookies, decrypt
protected media or rebroadcast it.

Operating cost depends mostly on exit count, concurrent throughput and egress
allowance. As an illustrative calculation, two feeds totaling 8 Mbit/s consume
about 3.6 GB/hour before protocol overhead; this is an assumption, not measured
Tachiai usage. Obtain current endpoint/hosting quotes before choosing a service.
External guidance adds no Tachiai hosting cost; user-supplied endpoints move
that cost to the user. Built-in tunnel software does not make exits free.

## Proposed profile and switching UX

This model is **Inferred** and not implemented:

- A named reusable profile identifies a backend and one or more ordered endpoint
  alternatives, a credential reference and supported capabilities. Keep a stable
  profile ID separate from its display name. Example names are “Home gateway”,
  “Travel proxy” and “System network”, not a baked-in provider/region.
- Resolve a slot's explicit session override first, then its saved-source
  preference, then its provider default, then System network. Selecting the same
  source twice permits two different session overrides. Show the resolved
  profile beside each selected source before playback.
- Freeze the resolved route for each preparation/playback attempt. Generic
  presentation owns selection/status; platform networking owns transports;
  provider adapters declare request coverage and prepare through the selected
  route. No provider selectors or protocols belong in a generic route profile.
- Show “Configured”, “Connecting”, “Transport checked”, “Preparing source”,
  “Playing” or a specific failure. Endpoint reachability is not provider
  compatibility; a provider error is not proof of VPN failure.

“System network” means **no application proxy/tunnel override**. It may already
go through Proton or another OS VPN. Do not call it “VPN off” or “physical
direct”. Selecting underlying Wi-Fi/cellular outside a VPN is a separate,
explicit capability subject to VPN bypass/lockdown policy, not a silent fallback.

Keep the initial UX small: source row → Network → named profile → Apply/restart
this source. Simple users can open their companion VPN and retry. Intermediate
users import a proxy and assign separate profiles to the feeds. Advanced users
can inspect backend-specific endpoint, DNS, tunnel address/AllowedIPs, MTU,
keepalive and timeout settings when supported. Do not display inert universal
“DNS”, “UDP” or “bypass VPN” switches for backends that cannot honor them.

During playback, a manual switch should cancel in-flight preparation/requests,
close old pools/tunnels, release the affected provider/CDM session and prepare
afresh. Warn that playback will be interrupted; do not promise position or
alignment preservation. Requested timing intent may remain visible, but any
measured timeline relationship must be invalidated. If two feeds explicitly
share a route instance, disclose whether its restart affects both.

That affected-source-only recovery is a future requirement. The current viewer
deliberately tears down the pair and its shared foreground budget after a
member failure, Stop or background transition. A routing implementation must
either keep that joint-stop behavior explicit or separately review session/group
ownership before promising independent restart. Connection-factory injection
alone does not change the lifecycle contract.
[Current joint cleanup](https://github.com/altendky/tachiai/blob/0e6bb1ff66ab715c8b4824f7e4fb19b9a22fdebc/apps/android/app/src/debug/kotlin/net/fstab/tachiai/feature/presentation/PrototypeActivity.kt#L309-L342).

Fallback should progress in stages:

1. Manual switching with explicit failures and an optional “Try next profile”.
2. Bounded ordered alternatives for pre-session transport failures, after
   fixture evidence establishes failure confinement.
3. Optional health-based selection only after false positives, provider/session
   affinity and rate limits have been characterized.

Never silently fall back to System network. Bound attempts, deadlines and
cooldowns; cancellation must stop retries. Authentication failures, provider
denials, unexpected origins, TLS errors and DRM failures must not trigger route
rotation. Even an HTTP timeout after provider state was created may require a
fresh session and explicit approval to restart. Automatic alternatives should
not imply WebView's built-in proxy precedence guarantees fail-closed behavior.

Phone setup can use Android's file picker for local configuration import.
TV should offer D-pad-accessible profile selection and a deliberate phone-assisted
import/pairing flow rather than expecting long secrets typed by remote. QR/code
pairing must not put a private key or credential in a public URL. Secure pairing,
file availability and secret deletion on TV are future design/test work.
**Documented:** Proton itself offers Android TV support from Android 8 and a
phone-assisted account flow; its split tunneling is application selection, not
feed selection.
[Android TV guide](https://protonvpn.com/support/android-tv),
[split tunneling](https://protonvpn.com/support/protonvpn-split-tunneling).
The available Shield's OS, engine, import UX and sustained performance remain
**Unknown**. iOS and desktop need separate API/lifecycle research.

## Security, reliability and performance gates

- Store imported private keys and proxy credentials locally, encrypted with
  platform-backed keys, excluded from backups and diagnostics. Keep route
  credentials separate from provider grants. Redact imports by default; explicit
  export is a secret-bearing operation with a warning and controlled destination.
  Deleting a profile must delete its secret reference and stop its sessions.
- Never log complete proxy/config URLs, signed manifests, credentials, tokens,
  provider cookies, license bodies or imported files. Record only route IDs,
  sanitized backend/status codes and bounded timings. Debugging does not require
  uploading a configuration to a health-check service.
- Preserve origin TLS and normal certificate validation. No custom interception
  CA or TLS-error bypass. A proxy/tunnel operator can observe destinations,
  timing and bandwidth; ordinary HTTPS does not expose provider plaintext to a
  CONNECT proxy. Protect proxy authentication on the outer path as well.
- Verify destination DNS, proxy/tunnel endpoint bootstrap DNS, IPv4 and IPv6,
  service-worker/subresource paths, direct/bypass defaults and refresh after
  connectivity changes. SOCKS TCP forwarding does not prove UDP/QUIC coverage.
  An HTTP-only design may intentionally use TCP, but that must not allow an
  alternate UDP path to escape the selected route.
- Route redirects only under existing source/origin policy; a proxy must not
  turn a rejected origin into an allowed one. Preserve CDM/session binding and
  opaque license handling; this work adds no renewal, keys or DRM extraction.
- Specify behavior on sleep, backgrounding, process death, network handover,
  VPN loss, tunnel revocation and profile deletion. Any future continuous
  background tunnel must meet Android service/distribution requirements; this
  research adds no permission or manifest entry.
- Benchmark startup latency, buffering, seeking/recovery, two-feed throughput,
  CPU, memory, thermal load and battery. Proxy detours and nested tunnels may
  worsen latency and live-window recovery; no performance improvement is
  established. Include JNI/Go ABI packaging, updates, dependency notices and
  vulnerability maintenance in a userspace-tunnel estimate.

## Cheapest validation sequence

Use controlled HTTPS origins, proxies and tunnel endpoints without provider
credentials first. Synthetic responses can exercise preparation, manifest,
segment, license-like and refresh paths without expanding real DRM scope.
No step below was performed for this research.

| Gate | Smallest useful check | Pass / fail criterion |
| --- | --- | --- |
| Native isolation | Two identical fixture sources, each using a different session connection factory | Origin observes intended exits for every request; swapping UI changes neither route; no global-client leakage. |
| Failure confinement | Stop one proxy mid-request, force timeout/cancel and a forbidden redirect | Only the affected session fails; no fallback/direct request, credential spill or policy bypass; cancellation ends retries. |
| Chromium scope | Two helper WebViews in one process, then separately hosted helpers if approved | Shared-process override demonstrably shared; isolated design routes all fetch/subresource/service-worker paths independently before it is accepted. |
| Protocol/credential coverage | IPv4/IPv6, destination/endpoint DNS, proxy authentication and possible UDP traffic observed at owned infrastructure | No unintended destination path; origin never receives proxy credentials; unsupported protocol/auth mode rejected clearly. |
| Lifecycle/coexistence | Existing external VPN, its loss/lockdown, Wi-Fi handover and process restart | Defined stop/reprepare behavior, no physical-network escape or stale pooled socket; outer tunnel route accurately described. |
| Userspace WireGuard | One stack/dialer to an owned endpoint, then two stacks plus bounded WebView proxy bridge | Independent exits and failure scopes established, imported DNS/address behavior verified, acceptable two-feed throughput without an OS VPN takeover. |
| Phone/TV usability | Non-secret imports and saved-profile switching on Pixel 6 and Shield | D-pad/touch setup, error recovery and deletion work; exact OS/WebView feature support recorded. |
| Provider fit, only after approval | One bounded live and replay attempt per provider with full route coverage, then duplicate/mixed pairs | Record preparation/license/refresh outcomes and interruption behavior; successful transport alone does not count as playback or provider support. |

Provider validation must separately record device, OS, WebView/native engine,
configured route and independently observed exit if available, account state,
content identity/type and actual video/audio results. Do not infer exit country
from a VPN marker or a successful manifest request. The current five-minute
debug playback limits and one-shot license scope remain unchanged.

## Remaining decisions

The next implementation proposal should choose only the controlled native proxy
fixture and a minimal route model, or explicitly explain why a different gate
is cheaper. Before calling it a product feature, resolve:

1. Is independent routing worth the added setup and security burden, or does a
   shared external route meet the initial need?
2. Can ABEMA helper requests be isolated without widening provider/DRM scope,
   and how should external authorization browsers be presented?
3. Which proxy authentication/DNS modes are actually supported across native
   HTTP and the installed WebView, including TV?
4. Does a provider require one stable exit through guest/access/license/media
   refresh, and what restart policy is safe after transport failure?
5. Would a userspace WireGuard bridge justify its dependency/maintenance cost
   compared with an ordinary remote proxy?

Reject, for now, promises of per-feed isolation from app split tunneling,
per-profile WebView storage, renderer separation, domain-only rules, stock
Android WireGuard multi-file import or media-only proxying. Reject silent direct
fallback, credential/cookie copying, private companion control and DRM/region
circumvention as shortcuts. None is needed to validate the transport seams.
