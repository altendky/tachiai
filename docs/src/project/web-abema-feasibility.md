# ABEMA web bootstrap feasibility

Investigation for [#366](https://github.com/altendky/tachiai/issues/366), performed
October 25, 2026 using harness baseline
`2f7a587a3cca71d224418c00961253883da8dd7f`. The current Android bootstrap cannot be
moved unchanged to an ordinary Tachiai web origin: its guest and media-token
requests encounter an origin restriction before a selected playback session can
be established. This is a reproducible blocker for that path, not proof that all
possible browser integrations fail. A separate extension-free backend experiment
successfully completed fresh guest/profile/media-token setup, as recorded below.

## Environment and scope

The trial used Linux x86-64, official Google Chrome 156.0.8078.47 and a fresh
browser context at `http://127.0.0.1:4173`. No provider account/cookies were
present; no source was selected, because the failure precedes source preparation.
Networking used the host's default browser connection; exit country, DNS/IPv6
coverage and a provider-specific route were not measured. The installed Widevine
module inventory reported 4.10.3112.0, without establishing a working DRM session.
This host is not an ABEMA-listed desktop environment; Windows Chrome/Edge and
macOS Chrome/Safari remain separate validation targets.
[ABEMA supported environments](https://help.abema.tv/hc/ja/articles/360013743211-ABEMAを利用できるデバイス)

All requests were credential-free. The browser guest request used deliberately
incomplete JSON; the media-token request used a fixed invalid placeholder, not a
saved grant. No provider response body was read, no licensing response was
requested or inspected, no DRM session was created, and no media was played or
captured. No redirects, TLS exceptions or browser-security overrides were used.

## Measured results

| Boundary | Observation | What it establishes |
| --- | --- | --- |
| Browser EME, `org.w3.clearkey` | Temporary-session `cenc` AVC/AAC configuration accepted | This browser exposes the requested interface configuration; no key/session/license/playback acceptance follows. |
| Browser EME, `com.widevine.alpha` | Same configuration accepted | Separate interface availability only. |
| Browser guest request | Fetch failed with `TypeError` | No readable guest response from this origin. |
| Browser media-token request | Fetch failed with `TypeError` | No readable token response from this origin. |
| Guest preflight, localhost Origin | HTTP 403, no Access-Control-Allow-Origin | Server refuses the intended JSON POST's origin preflight. |
| Guest preflight, provider Origin control | HTTP 204, matching Access-Control-Allow-Origin | The same endpoint permits its provider origin in this control. |
| Media-token preflight, localhost Origin | HTTP 403, no Access-Control-Allow-Origin | Authorization-bearing GET is refused at this boundary. |
| License endpoint preflight, localhost Origin | HTTP 200, matching Access-Control-Allow-Origin | Only these response fields were checked; requested method/header permission, license contract and entitlement were not established. |

Additional credential-free HTTP observations found that public channel metadata
reflects localhost CORS, while a pinned public application bundle responds to
HEAD without Access-Control-Allow-Origin. Those were header observations, not
browser bootstrap, fetched-bundle verification or media acceptance. A synthetic
hosted Tachiai Origin also received guest-preflight 403 without that header.
Further probes found the same refusal for JSON POST to both legacy and modern
`/v1/users`, authorization-bearing legacy/modern media-token GETs (including the
current public OS/app query shape), and ABEMA device-authorization/token POSTs.
These narrow the exact request alternatives tested; they do not establish that
every possible extension-free protocol fails.

`TypeError` alone does not distinguish CORS from every network failure. The paired
preflight observations and provider-origin control are the narrower evidence for
the origin restriction here. CORS decisions belong to the responding server;
`no-cors` would provide an opaque response rather than usable session data.
[CORS behavior](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS)

## Extension-free backend result

On the same date, an initial ad-hoc bounded native-HTTPS workflow fetched all four approved public
bundles and verified their existing sizes/SHA-256 hashes. Only required unchanged
guest helper/DTO modules executed inside a disposable Node 24.15.0 container,
using the pinned diagnostic image
`mcr.microsoft.com/playwright@sha256:9bd26ad900bb5e0f4dee75839e957a89ae89c2b7ab1e76050e559790e946b948`.
The outer container, rather than Node VM, provided isolation: no network, read-only
filesystem/public-code mount, non-root user, dropped capabilities, no new
privileges, resource limits and Docker logging disabled. No host credentials or
Docker socket were mounted. The request body crossed only a bounded private pipe
into the native HTTPS owner; it was never printed.

That owner made one cookie-free guest POST (200), verified a matching fresh profile
through GET (200), and obtained a shape-valid media token through GET (200). It
used normal TLS, refused redirects and ambient proxy/cookie/authorization state,
then discarded the anonymous identities/grants. The container was removed and
public runtime files cleaned up. No source, manifest, media or license request was
made; no existing account was accessed. Exit region was not measured.

This proves anonymous backend transport/bootstrap viability without an extension.
It does not prove browser-direct access, account login, selected-source/DRM
playback, route equivalence or a hosted deployment. An installed backend on every
viewer's machine would be a companion; this development proof does not select one.

The first source-proof execution of the reusable diagnostic later stopped before
its guest POST. Review found an inherited guard mismatch: the pinned provider
module's web-device enum is the string `DEVICE_TYPE_WEB`; the unchanged provider
DTO serializer converts that enum to numeric wire value `3`. The reusable helper
had incorrectly required the enum itself to be numeric. Its synthetic fixture
had modeled the same incorrect type. The owned guard and fixture were corrected,
while retaining the exact numeric DTO check and the guest runtime's original
absent browser globals. A local, networkless execution of the unchanged pinned
guest factories then prepared an accepted DTO. The earlier successful ad-hoc
experiment is distinct from that corrected reusable version's live result below.

## Bounded selected-source proof

The next development diagnostic extends that fresh chain with exactly one
cookie-free GET of the existing legacy channel catalogue, bounded to 512 KiB.
It requires exactly `abema-news`, positively opened viewing, valid optional
`status.drm` metadata and an advertised DASH URL under the approved single-label
ABEMA Akamai family. Present DRM flags must be boolean false; absence remains
absent in the projected metadata. As in the current Android adapter, the
unchanged selector receives `isDrm: channel.status?.drm === true`; absence makes
that selector input false, without establishing that media is unencrypted or
entitled. These are preparation guards, not evidence of media
encryption, entitlement or playback. Malformed, missing, duplicate, closed or
incompatible metadata stops the attempt; no alternate channel/protocol/context
or ad-free fallback is attempted.

A fresh headed desktop Chrome context supplies its actual navigator input.
All its page network routes are blocked; it opens no provider page. The unchanged
pinned UA classifier must identify Chrome 156, Blink and Linux. Headless Chrome
has a distinct provider classification and is refused rather than given a
replacement user agent. The unchanged source selector receives only the exact
channel's playlists, the fresh media token and that browser classification, with
`preferDashPlaylist=true` and `enforcePlainStream=false`. Its static dependencies
include DRM names/constants; no detection or licensing operation is invoked.
Imported diagnostics receive process-local event registration and console
methods that discard arguments, without DOM, storage or network facilities.

This second helper runs in its own verified networkless, read-only, non-root
container with capabilities dropped, logging disabled and core dumps disabled.
Only the minimal selected-channel/browser/token context and a fresh attempt
nonce cross bounded stdin; its private result crosses bounded stdout. Neither
enters command arguments, files or logs. The HTTPS owner separately verifies the
nonce, exact channel, advertised playlist choice, fresh token, closed query
schema and approved origin family. It then discards the result without fetching
the MPD or any media/license resource or creating a MediaKeySession. Public
runtime files and owned containers are removed on both acceptance and refusal;
unconfirmed cleanup fails closed. Host loss or a hard kill cannot prove cleanup.

The unchanged pinned source helper passed a synthetic-input container trial
with actual headed Chrome 156.0.8078.47 on Linux. The 32 offline guest/source tests
cover selection/refusal, query/session/browser binding, unchanged selector
arguments, discard-only diagnostics, bounded private pipes and owned cleanup.

After pre-execution review and the guest guard correction, a fresh-chain trial
reached the catalogue's HTTP 200 response but refused at the metadata stage. That
version required an explicitly false DRM flag. A separately approved single
grant-free catalogue GET then reported only closed diagnostics: `DRM` refusal,
`statusPresent=true`, `drmPresent=false`, with neither an explicit true nor false.
No raw catalogue or URL was printed or retained. Offline comparison established
that the extra explicit-false requirement was stricter than the existing Android
and unchanged provider-selector contract. The corrected projection preserves
absence and retains the existing rejection of present true/nonboolean flags.

The final reviewed fresh-chain source-only trial on October 25, 2026
(October 26 UTC) succeeded:
guest POST 200, matching-profile GET 200 (`identityMatched=true`), shape-valid
media-token GET 200, and one channel-catalogue GET 200. It accepted exactly
`abema-news` with `statusPresent=true` and `drmPresent=false`. The unchanged
selector then returned an advertised source whose channel, attempt nonce and
fresh token passed independent validation (`sourceMatched`, `sessionMatched`
and `tokenMatched` all true). The public destination classification was
`APPROVED_ABEMA_AKAMAI_SINGLE_LABEL`; the private URI was discarded.
No MPD, media, license or MediaKeySession operation followed, no fallback was
tried, and cleanup was confirmed with no grants persisted. Default host
networking was used; exit region and provider-specific routing were not measured.
This establishes bounded anonymous source preparation without an extension,
not playback acceptance, browser-direct bootstrap or a selected deployment design.

### Advertised query provenance

A separate October 26 diagnostic compared the legacy catalogue with the modern
public catalogue in the fresh page-selected GLOBAL division. Both advertised
the exact News channel, but their advertised DASH and HLS strings differed.
The modern metadata query deliberately omitted device context; it was a public
metadata subset, not completion of the provider's device flow or entitlement
validation. A subsequent fresh modern source attempt stopped before the MPD
because the owned query whitelist refused a component preserved from that
advertisement by the unchanged selector.

One grant-free modern-catalogue observation then exercised the unchanged pinned
selector with an actual headed Chrome 156/Linux navigator, a synthetic ASCII
media token and a fresh nonce in a network-disabled container. The wire, source,
nonce, browser and synthetic-token checks passed; the additional query component
matched the fresh advertisement. No guest, media-token, device, MPD, CDM or
license request occurred in that diagnosis. Only closed booleans/statuses were
retained, and cleanup was confirmed.

The owned binding now requires one unambiguous advertised origin/path candidate
from the fresh exact-channel metadata. Strict standard query decoding permits
additional name/value pairs only when they equal that candidate's complete
advertised query. Missing, changed or newly introduced pairs, duplicate or
encoded names, malformed escapes/UTF-8, empty names/values and more than 64 total
pairs are refused. Advertisements cannot supply reserved session parameters.
The fresh-token, nonce, channel, browser, approved-origin and known session-value
checks remain mandatory. The selector and its advertisement decisions are
unchanged; no query component is removed or rewritten to satisfy this guard.

Before the browser fetch, Python repeats the binding checks and sends the
selected URI, nonce, full fresh token and at most two advertised candidates over
private stdin bounded to 16 KiB. The browser helper independently checks the
same advertisement and token relationship. Only the validated URI and nonce
reach its owned page's fetch function. This context enters no command argument,
file or diagnostic output. An advertisement without additional query pairs
continues to use the same session checks. Offline regressions establish the
binding behavior; no new MPD, licensing or playback acceptance follows from
this correction.

## Manifest-only diagnostic gate

The separate development-only manifest proof preserves the source-only command's
stop boundary. Its private post-binding continuation can make one additional
cookie-free, authorization-header-free GET of the exact freshly selected MPD.
Before dispatch, the native owner repeats channel, attempt nonce, fresh-token,
advertised-playlist, query and approved-origin validation. It accepts no supplied
URL, redirect, arbitrary fetch, fallback or reusable session. The request has a
10-second worker deadline and a 512 KiB response bound; non-200 bodies are never
consumed. Status and MIME classification are closed diagnostics.

A 200 response with an admitted XML MIME type is parsed locally using Python's
standard ElementTree parser with UTF-8/document/tree limits, rejecting DTD/entity
declarations and XInclude. No external resource loader or inclusion expansion is
used. The only content evidence is namespaced MPD acceptance and structural
`cencPresent`/`psshPresent` booleans. IDs, attribute values, representation URLs and
PSSH text are not inspected or decoded. MPD bytes remain in bounded private IPC
and memory, then are discarded. No initialization data, segments, CDM, license
adapter or response filter is requested or invoked.

After pre-execution review, one fresh-chain manifest-only trial on October 26,
2026 at approximately 04:36 UTC used Linux x86-64 and the default host connection.
Headed Chrome 156.0.8078.47 supplied source-selection identity only. The MPD GET
used native Python urllib HTTPS, its default User-Agent, and no Origin or Referer
header; it was not a browser-origin request or CORS observation. Guest, matching profile,
media-token and exact News catalogue requests returned 200; the unchanged source
helper's channel, attempt nonce and fresh-token binding checks passed. The single
exact MPD GET then returned 403 with `sourceBound=true`,
`mime=NOT_CHECKED` and `manifestAccepted=false`. Its refusal body was not read,
so no cenc/pssh presence observation was made. The status alone does not establish
whether region, entitlement or another provider request policy caused refusal;
exit region and provider-specific routing were not measured.

The attempt stopped without fallback, retry, initialization/segment requests,
CDM or licensing operations. Owned browser/container/worker/public-runtime cleanup
was confirmed and no grants, private URI or MPD body were persisted. This is
evidence of CDN refusal for that request context, not regional diagnosis or
license/playback acceptance. The implementation's offline binding, MIME/size,
redirect-body, XML entity, privacy and worker teardown checks passed.

```sh
mise exec -- uv run scripts/tests/web-abema-backend-manifest.test.py
mise exec -- uv run apps/web/scripts/abema-backend-manifest.py --run-manifest
```

Only the second command contacts providers, and only with the exact opt-in flag.
It requires the source proof's same preinstalled image, dependencies and fresh
headed Chrome environment. Keep it outside routine CI. No additional provider
JavaScript is packaged by this gate.

### Separate browser-origin MPD gate

The explicit `--run-browser-manifest` command repeats the fresh chain and source
binding, then performs its sole MPD GET through actual headed Chrome on an owned
dynamic loopback origin. It uses a fresh profile with service workers blocked and
normal fetch CORS, credentials omitted, redirects refused, cache disabled and a
10-second/512 KiB bound. No request interception, fabricated preflight, native
response/header bypass, provider page or automatic native fallback is installed.
Chrome supplies its real User-Agent, Origin and Referer behavior.

Python revalidates the full binding before passing only the private URI and
attempt nonce through bounded stdin. The browser result and optional MPD bytes
return through bounded private stdout. A readable CORS response can report
`browserReadable=true`, `corsPermission=CORS_READABLE`, status and admitted MIME.
A rejected fetch reports `UNESTABLISHED` without inferring a hidden HTTP status
or distinguishing CORS from network/TLS/redirect failures. Non-200 bodies remain
unread; admitted XML uses the same structural-only parser.

After separate pre-execution review, one fresh browser-origin trial on October
26, 2026 at approximately 05:04 UTC used headed Chrome 156.0.8078.47 on Linux
x86-64 with the default host connection and a fresh owned loopback page. Guest,
matching profile, media-token and exact News catalogue requests returned 200;
fresh source, attempt nonce and token binding passed. The sole browser MPD GET
returned a readable 403: `sourceBound=true`, `browserReadable=true`,
`corsPermission=CORS_READABLE`, `mime=NOT_CHECKED`, `manifestAccepted=false`.
Normal Chrome CORS permitted reading this particular response from that origin;
HTTP access was refused. Its body was not consumed, so cenc/pssh presence remains
unobserved. Region, entitlement and other provider request policy remain possible
unresolved causes; exit region/provider routing were not measured. This result
does not extend the CORS finding to other endpoints or origins.

No retry, fallback, initialization/segment, CDM or license operation followed.
Browser/server/container/worker/runtime cleanup was confirmed, with no grants,
private URI or MPD persisted. The native and browser observations independently
establish refusal in their tested request contexts, without identifying its
cause or demonstrating license/playback acceptance.

The Node owner closes its loopback server/browser. Because Playwright detaches
Chrome, public process ownership records additionally bind its documented PID,
start time, process group and profile path to the fresh runtime. Python verifies
ownership before any forced group cleanup and removes that runtime only after
termination is confirmed. Interrupted/unverified launches retain it and fail
closed. No private URI, token or debugging endpoint enters those records.

The complete owner JSON is now published atomically from a closed mode-600
pending file. Existing records and pending writers cannot be overwritten.
Closing Node's debugging pipe can make Chrome's leader disappear before its
children exit; an absent, zombie or empty-argument leader therefore gets a
bounded five-second passive group-quiescence wait with no signal. Forced cleanup
still requires every original identity/profile check and a final identity
recheck. Malformed/unregistered ownership, stale identities and persistent live
children remain unconfirmed. This repairs ownership races shared by the source,
snapshot and provider-viewer launchers; it changes no provider request policy.

The repair passed 34 Python manifest/ownership tests with actual local Chrome,
25 additional serial repetitions of the real cancellation case, 11 manifest
Node cases including ordinary local CORS and five episode-manifest cases.
The ten local CONNECT/TLS tests and affected repository checks also passed.
Snapshot protocol checks passed with their three headed cases skipped locally;
the CI workflow supplies the headed display and runs those cases. These are
owned/local fixtures, without provider or user-browser operations. The original
CI failure did not distinguish which of the two races occurred.

The canonical source proof's initial desktop-browser snapshot now uses this same
owned Chrome launcher and shared parent-side process verification, before any
guest/account or provider work. It keeps the actual desktop navigator values,
blocks all page requests and service workers, and closes both connected browser
and browser server before returning a closed cleanup receipt. The Python parent
independently verifies teardown and removes the fresh runtime. Missing/false or
unparsable completed receipts and unverified interrupted launches remain sticky
`CLEANUP_UNCONFIRMED`, retain that runtime for review and prevent provider setup;
they do not become ordinary `REFUSED` results or later confirmed cleanup.
An interrupted/timed-out launcher whose ownership and teardown can be verified
keeps its original termination/refusal classification.

Snapshot runtimes use a short allocation prefix under the caller's selected
temporary root. Both launcher sides reject paths that cannot fit the pinned
Playwright 1.64.1 Unix socket's 103-byte budget before launching Chrome. A long
caller root is refused; there is no alternate-root, path-alias, profile, HOME,
environment or browser-security workaround. The shared cleanup module loads
after the canonical bootstrap so source exceptions and spawned native workers
keep their original module identity.

```sh
mise exec -- uv run apps/web/scripts/abema-backend-manifest.py --run-browser-manifest
TACHIAI_LOCAL_CHROME_TEST=1 mise exec -- uv run scripts/tests/web-abema-backend-manifest.test.py
TACHIAI_LOCAL_CHROME_TEST=1 mise exec -- uv run scripts/tests/web-abema-browser-snapshot.test.py
TACHIAI_LOCAL_CHROME_TEST=1 mise exec -- node --test scripts/tests/web-abema-browser-manifest.test.mjs
```

The first command is the separately opted-in provider trial. The latter commands
use synthetic data/local servers only: actual CORS rejection/readability,
credential omission, redirect refusal and detached-browser cancellation with an
unrelated process left untouched. The snapshot checks additionally exercise the
actual sanitized command environment, unchanged desktop classification, normal
teardown, interruption and timeout without provider operations. Repository hooks run browser-free protocol
tests; the web CI job also runs these local Chrome regressions after installing
its browser dependencies. Neither CI path invokes a provider command.

### Measured setup-browser media-token context

Source, manifest, decoder and replay attempts now take `osLang` from the owned
blank setup browser's actual `navigator.language`, and `osTimezone` from its
`Intl.DateTimeFormat().resolvedOptions().timeZone`. The setup snapshot closes
before provider work. Its independently validated context supplies the existing
media-token query without changing those observed strings or introducing browser
overrides. Missing or invalid context refuses before fresh guest setup;
source attempts cannot fall back to the standalone bootstrap's fixed `en-US`/`UTC`
diagnostic context.

The private boundary accepts bounded ASCII language tags and slash-separated
timezone names/aliases, including `UTC` and `Etc/GMT+5`; unexpected forms fail
closed. It checks admission syntax rather than inferring locale, region or
entitlement. Query encoding retains the exact admitted values. Neither value
enters diagnostics, provider helper envelopes or retained evidence. Existing
standalone bootstrap commands retain their explicitly fixed context.

This removes one artificial difference from the native adapter's measured
language/timezone inputs. It does not identify or fix the replay HTTP 403, establish
a working domestic route or account, or select hosting/storage. Later media probes
open another browser; they do not yet compare its locale/timezone with the setup
snapshot. The implemented claim is measured setup-context propagation, not proof
that both browser lifetimes had identical context. No further provider trial is
implied by the local regression coverage.

## Public runtime interface and regional context

An anonymous public entry-page review located the opaque adapter missing from
the initial four bundles. The page-identified
[ABEMA DASH library](https://abema.tv/assets/compat/62ff7b58b1651206.abema-dashjs.js)
contains module 58482, reports version 4.7.2-abema.4, and measured 617,926 bytes
with SHA-256
`988f8bc1a196ae74faf5c9650ddce0d1104c4816a663e9ab534c6b2a1c87cab8`.
Module 9065 was found in the page-identified
[support library](https://abema.tv/assets/compat/7459be98c1074c5c.youboralib.js),
160,733 bytes with SHA-256
`c7c1b2c250b5f526ebefc7085a54b50e338d636421729d5a2ead3d5315640fea`,
matching the existing Android CSAI support pin. No provider JavaScript was
packaged in the application or added to its runtime pin list by this review.

One isolated DOM-free Node interface check could not load module 58482 despite
complete static dependencies. A separate fresh headed Chrome 156/Linux blank-page
check loaded both modules and verified FactoryMaker and the named ClearKey factory
lookup. Auto-creation was disabled before loading, all page routes and service
workers were blocked, no network request was attempted, and cleanup was confirmed.
No factory instance, player, CDM, response filter or licensing method was invoked.
This establishes browser interface availability; opaque response compatibility
with a fresh browser CDM remains untested.

After the manifest trials, two separate credential-free status-only checks used
the same direct host connection, normal TLS, no ambient proxy, no redirects and
no response-body consumption. The already approved global regional gate
`https://ds-glb-linear-abematv.akamaized.net/region` returned 200; the separate
domestic gate `https://ds-linear-abematv.akamaized.net/region` returned 403.
The [documented provider regional check](media-origin-approvals.md) treats 403 as
regional refusal. The domestic gate therefore refused this request context even
though the global gate accepted it. This does not measure the exit country or
prove that regional refusal is the sole cause of the selected MPD's 403.

## Android comparison and remaining gates

The current Android DASH host explicitly selects `C.CLEARKEY_UUID` with
`FrameworkMediaDrm`; it must not be described as a Widevine-only implementation.
Its provider helper exchange remains opaque. Browser ClearKey interface
availability does not establish that the unchanged helper accepts the browser's
challenge/session contract, even where both use common initialization data.

The Android browser/runtime can use a provider-shaped synthetic origin together
with native request hosting. An ordinary website cannot adopt another site's
origin. Moving the page to localhost, installing a PWA, adding Wasm or selecting
Shaka does not supply that hosting behavior or grant source entitlement.

The direct-browser blocker and bounded anonymous source proof leave account
authorization, browser DRM/session binding, successful manifest/segment access,
opaque license exchange, live/replay controls, required advertising, renewal,
quality, sustained two-feed output and acoustic acceptance unestablished. No account
grant was adopted or persisted. The probe closes its fresh context/browser and
owned loopback server after success or failure; it does not exercise media-player
cleanup, which has separate controlled-fixture coverage.

## Reproduction

Install the pinned npm dependencies and ordinary Chrome as described in the
[harness README](../../../apps/web/README.md). Stop any server on loopback port
4173; the probe refuses to share an occupied port. From the repository root:

```sh
mise exec -- npm run probe:abema --prefix apps/web
mise exec -- npm run probe:abema --prefix apps/web -- --network
```

The default performs only local-page/CDM-configuration checks. The explicit
`--network` mode adds the fixed credential-free public-origin requests and
preflight control. It prints only closed outcomes, HTTP status, normalized origin
permission and environment metadata. It accepts no token, URL, account/profile
path or source input; reads no response body; and creates no MediaKeySession.
Do not add this live provider diagnostic to routine CI. Results can change;
record a new dated observation rather than making server policy a test fixture.

The separate backend proof is opt-in and requires Docker with the pinned
diagnostic image already available. It never pulls images automatically. It
creates a fresh anonymous guest and discards its grants, so use it to reproduce
that experiment rather than merely inspect the recorded result:

```sh
mise exec -- uv run apps/web/scripts/abema-backend-bootstrap.py --run
mise exec -- uv run scripts/tests/web-abema-backend-bootstrap.test.py
```

Without `--run`, the backend command performs no provider or Docker operation.
The script owns an ordinary temporary directory (the caller may set TMPDIR),
mounts only its public runtime files read-only, and closes its container/public
files before creating the guest. Native HTTPS runs in bounded private workers;
no existing cookies, proxy credentials, Docker login configuration or grants are
inherited. Output contains fixed phases, HTTP status and boolean acceptance/
cleanup evidence, never request bodies, account IDs, tokens or private URLs.
The offline regression command uses synthetic replies/containers only; it runs
in repository checks and does not contact providers or run real Docker jobs.
Cooperative termination attempts owned cleanup; a hard process kill or host loss
cannot establish cleanup. Unconfirmed helper cleanup refuses the guest stage.

The separate source-only proof is explicitly opted into with:

```sh
mise exec -- uv run apps/web/scripts/abema-backend-source.py --run-source
```

It requires the same preinstalled diagnostic image, web npm dependencies and a
working desktop display for fresh headed Chrome. It accepts no supplied token,
URL, account or source. Without exactly `--run-source`, it performs no browser,
provider or Docker work. It makes no manifest, media, license or key request and
must remain outside routine CI. Core dumps are disabled for its owner and
private workers as well as the private-input container. The offline test command
above covers both proofs without real provider/Docker/browser jobs.

The separate `--check-catalogue` mode performs just one cookie-free, grant-free
GET of that fixed public catalogue. It opens no browser/container and does not
invoke the source selector. It emits only closed refusal categories
(`SIZE`, `JSON`, `SCHEMA`, `EXACT_MATCH`, `OPEN`, `STATUS`, `DRM`, `PLAYLIST`)
or acceptance, plus optional metadata-presence booleans. Transport refusals remain
fixed outcomes. This mode also requires explicit opt-in and stays outside CI.

## Exact-episode SOURCE/CONFIG diagnostic

The separate episode diagnostic stops before requesting a manifest, media,
certificate or license and creates no MediaKeySession. Its fixed source is the
code-defined legacy catalogue seed `394-72_s10_p8529`; that identity is neither
a saved user selection nor evidence of current availability or eligibility.
It does not inherit the anonymous GLOBAL News context as replay entitlement.
The following command performs fresh provider operations and requires explicit
opt-in; it is excluded from routine checks:

```sh
mise exec -- uv run apps/web/scripts/abema-backend-episode-source.py --run-episode-source
```

Every other argument combination is inert. The command accepts no episode,
URL, token, existing account/profile or browser-storage input. It uses the
existing owned fresh headed Chrome/Linux navigator snapshot and fresh guest,
profile and media token. The device identifier is bound to the original guest
request, independently of the returned user identifier. The old bootstrap,
source and manifest commands retain their token-only completion path; only this
new private completion hook receives the short-lived guest context.

The parent makes one authenticated GET for that exact program. Before any
gateway operation, it requires exact identity, an explicit free label, a future
free window and nonempty unexpired advertising terms. It conservatively refuses
rental, precedence, device, trial and partner/authority restrictions. A true DRM
metadata flag is retained as protected-content metadata, not interpreted as clear
playback. A separate unchanged pinned DTO pass must preserve the program and
ARIN identities. Only then can the parent make one GET of that fresh ARIN's
fixed playback-resource gateway. Eligibility expiry and the original attempt
deadline apply before and after these operations and both helper passes. The
window is also anchored to the metadata request-start wall/monotonic clocks;
its immutable minimum with the attempt deadline prevents clock rollback or a
delayed response from extending eligibility.

Both private helper phases run the same four hash-verified public bundles in
the existing network-disabled, read-only, unprivileged owned container. Private
inputs and results use bounded pipes, with core dumps and container logging
disabled; only public runtime files are mounted. The metadata phase has no
gateway consumption. The selection phase supplies the fresh gateway JSON to
the unchanged gateway factory through one immutable, exact-URI frozen GET.
Repeated/foreign requests, retries, feature evaluation and response, guest,
device or player helper factories refuse in both phases. VM globals are an
additional guard; the container's disabled network is the isolation boundary.

The unchanged Chrome browser filter/comparator selects its first stream and
first manifest. Widevine remains preferred when the provider comparator chooses
it; custom protection is not substituted as a fallback. The original URL and
configuration factories build the candidate, with Widevine mapped to `wv` and
custom mapped to `clear` as in the pinned caller. This mapping alone establishes
no unencrypted-playback claim. Session/ad modes outside the supported direct
NONE/CSAI/ABEMA_DEFAULT modes and any unexpected manifest-query additions refuse.
The parent independently binds the returned nonce, exact program, fresh ARIN,
selected raw stream/manifest, protection, fresh media token and configuration.
All fresh advertised query pairs must survive unchanged in decoded meaning;
duplicates, encoded/reserved names, malformed escapes and reserved collisions
refuse. The license URL is validated as configuration only and is never fetched.
The supported configuration template is intentionally narrow: the existing
known ABEMA license host and a bounded canonical path. A literal template path
must survive exactly; a path containing only the exact nonsecret `{ct}` and
`{cid}` markers is checked after substituting `program` and the exact episode.
The complete final path must match. Each content value must be explicitly bound
by its exact query placeholder, supported scalar query variable or path marker;
when present in multiple places, all must match. The fresh media token remains
mandatory as the exact `{t}` query placeholder or supported query variable.
Token/ticket path markers, unknown expressions, percent
escapes and traversal paths refuse; no general template evaluator is added.
Other query-name, constant-value and origin restrictions remain unchanged.
It does not assume a native custom-protection path for Widevine. This validates
configuration metadata, not permission to request the resulting route. A
different fresh contract refuses rather than expanding origins or adding helper
calls. `configurationMatched` covers the key-system/license-URL
subset only; certificates, license response handling and adapter compatibility
remain unverified.

The independent query validator also recognizes one terminal RFC6570 query
expression, with only unique scalar `t`, `pt`, `ct` and `cid` variables. A
`{?...}` expression requires no existing literal query; `{&...}` must extend a
nonempty literal query whose pairs satisfy the existing placeholder/constant
rules. Collisions between literal pairs and expression variables refuse.
The current caller has no ticket token: an expression's undefined `pt` is
omitted and must remain absent in the final query; no literal ticket pair is
adopted. The final decoded query map must exactly preserve the fresh template's
constants and current token/content values. Nonterminal/multiple expressions,
unknown variables, prefix/explode modifiers and other operators refuse. This
is a standards-based validation subset, not a copy of the provider expander or
a general template processor. The terminal expression is separated before URI
splitting, so its `?` is not mistaken for a literal query delimiter inside a
path. [RFC6570 query expansion](https://www.rfc-editor.org/rfc/rfc6570.html#section-3.2.8)
and [continuation](https://www.rfc-editor.org/rfc/rfc6570.html#section-3.2.9)
define the underlying named-scalar and undefined-variable behavior.

Output contains fixed phases/refusal reasons, bounded HTTP status and boolean
binding/cleanup evidence, plus closed protection/ad-mode enums. It excludes
guest/account/device identifiers, ARINs, tokens, URLs, metadata and configuration
payloads. Even SOURCE/CONFIG acceptance establishes no device flow, account
entitlement, provider playback, browser key-system support, license adapter,
renewal or product UX approval. Owned container cleanup must settle before its
result is adopted; uncertainty refuses and retains only the public runtime for
ownership review.

A CONFIGURATION refusal also carries a fixed `configurationCheck` enum. Its
HELPER prefix distinguishes factory execution, key-system comparison, license/
source output types, the one-call guard and output assembly; PARENT distinguishes
protection/ad-mode validation and fresh-resource association, call count, license
endpoint, template and resulting query checks. These are owned guard/checkpoint
labels, never provider error messages, field names or values. The private reader
independently requires the CONFIGURATION reason and a helper-only enum for a
helper refusal; other reasons cannot retain this field. The classification does
not change admission, guard order, selected protection, URL construction or any
lifetime/cleanup rule.
Template/result text, HTTPS scheme, host and canonical-path checks have separate
PARENT_TEMPLATE/PARENT_RESULT labels; PARENT_PATH_BINDING reports unequal paths.
These labels describe existing predicates without returning an endpoint.

Browser-free synthetic regressions run in repository hooks:

```sh
mise exec -- uv run scripts/tests/web-abema-backend-episode-source.test.py
mise exec -- node --test scripts/tests/web-abema-episode-source.test.cjs
```

An additional opt-in local gate uses already available, hash-verified public
assets, owned blank headed Chrome and network-disabled Docker. It never
downloads assets or calls providers:

```sh
TACHIAI_ABEMA_PINNED_TEST=1 TACHIAI_ABEMA_PINNED_ASSETS=/path/to/verified-public-assets \
  mise exec -- uv run scripts/tests/web-abema-episode-source-pinned.test.py
```

This gate executed the new repository helper and immutable frozen-GET plumbing
in both phases. With synthetic gateway inputs, the actual pinned comparator
selected Widevine with either input order and retained custom for a custom-only
input. The current fixture repeats those three selections for literal-query,
terminal query-expansion and query-continuation forms, including exact content
path markers, fixed query provenance and omitted `pt`. The unchanged factories
produce all nine bindings; the independent parent checks their final paths,
queries and context. These are agent-run
software fixture observations, not provider eligibility or physical-device
measurements.

The first fresh exact-episode trial at signed
`df0d60eeca5b0a3631c0cc1321358930d8515975` verified headed Chrome
156.0.8078.47 on Linux x86-64,
the four public pins, fresh guest/profile/media-token HTTP200, exact program
HTTP200 and conservative eligibility, the pinned DTO pass and gateway HTTP200.
It then refused at SOURCE_CONFIG with the broad CONFIGURATION reason. Cleanup
was confirmed and no grant persisted; no manifest, media, certificate, license
or CDM operation occurred. No private response, URI or template was retained,
so the failing predicate and helper/parent origin cannot be reconstructed from
that result. The fixed subreason diagnostic above is the next bounded step;
this result does not justify guessing a template/DRM mismatch or loosening a
guard.

A second fresh attempt on signed
`9c062b1c1de9b493aca646638ee333f9554b85b5` passed the same guest/profile/token,
exact-program eligibility and DTO chain, and again received gateway HTTP 200.
The first configuration refusal was specifically `PARENT_LICENSE_ENDPOINT`.
At that revision, the grouped check covered bounded URI/type/character validation,
HTTPS and the known license host, canonical template/output paths and path
equality. The report does
not identify the individual condition, actual endpoint or selected protection.
No response, template or URL was retained; the result cannot establish a provider
license rejection or browser DRM incompatibility.

A third fresh attempt on signed
`1d4f0ed20f1e748e06c6e25113eed6eda260be28` again passed fresh exact-program
eligibility, DTO and gateway checks, then refused specifically at
`PARENT_TEMPLATE_PATH`. Cleanup was confirmed with no grant persisted and no
MPD, media, certificate, license or CDM operation. The unchanged public builder
binds nonsecret content values `ct` and `cid` while expanding its template;
requiring the unexpanded path to contain only literal canonical characters did
not account for that interface. The narrow path-marker validation above is
tested with synthetic inputs. The private template was not retained: this
result identifies the raw-path guard, not the actual template expression or
selected protection, and no fresh acceptance of the new validation is claimed.

A fourth fresh attempt on signed
`5fd1a4843881d4fe7179547c622cfc16193fa797` still refused at
`PARENT_TEMPLATE_PATH` after fresh eligibility, DTO and gateway success, with
cleanup confirmed and no grant persisted. It made no MPD, media, certificate,
license or CDM request. The template was not retained. Static inspection of the
pinned generic builder established query-expression capability, and the
standards-based subset above is covered only by synthetic fixtures so far;
neither the actual template form nor fresh acceptance is inferred.

A fifth fresh attempt on signed
`2571d1835d7f230ab0371c80b0c6361ffca68aad` passed the independent
SOURCE/CONFIG binding after fresh program eligibility, DTO and gateway success.
The unchanged browser factory selected `CUSTOM` protection and `CSAI` ad mode.
Exact source, session, token and the key-system/license-URL configuration subset
matched. The template was not retained, and this does not identify its syntax
or establish that the selected protection/advertising path can run in a browser.
No manifest, media, certificate, licensing or MediaKeySession operation occurred;
device flow and entitlement remained unestablished. Cleanup was confirmed with
no grant persisted. This source-only result does not establish replay playback.

All five attempts used a fresh anonymous guest and owned blank headed browser,
the fixed legacy replay seed and default host networking. Exit country was not
independently measured. No GLOBAL News catalogue result was used as replay
entitlement. All confirmed owned cleanup with no grant persisted and performed
no MPD, media, certificate, license or CDM operation. The next prerequisite is
verification of the browser endpoint/configuration contract before any admission
change or protected playback trial.

## Program-bound replay MPD diagnostic

The separate diagnostic below makes at most one replay MPD GET after the same
fresh episode eligibility, DTO, gateway and SOURCE/CONFIG proof. It is opt-in
provider work and remains excluded from routine CI:

```sh
mise exec -- uv run apps/web/scripts/abema-backend-episode-manifest.py --run-episode-manifest
```

Other arguments are inert. The source-only command still stops before MPD
access. The new sibling does not relax the News path/query validators. Parent
and child independently bind the exact episode, nonce, selected original
gateway manifest, complete advertised query, fresh token, protection and ad
mode. Only the selected source subset crosses the private pipe; no bearer,
user/device identity or license URL is sent to the MPD browser. A separate owned
blank headed Chrome156/Linux context makes ordinary Fetch with CORS, omitted
credentials, refused redirects and no-store. There is no request interception,
provider page, fallback, retry, arbitrary-fetch HTTP endpoint or media player.

The deadline remains the original minimum of attempt and program free-window
limits. Python rounds it down and passes an absolute Linux CLOCK_MONOTONIC
deadline; Node checks its corresponding hrtime clock rather than restarting a
duration after launch. After browser startup, a renderer performance sample
taken before the Node clock read yields a conservative local deadline. A
one-use owned Fetch wrapper rechecks it at dispatch and combines deadline abort
with the caller's abort signal. Wall expiry is an additional check, never the
only lifetime clock. Fetch/classification and parent adoption after cleanup
recheck lifetime. Requests retain the ten-second body limit and 512KiB cap;
the whole owned child is bounded by the remaining source lifetime or 30 seconds.
This clock bridge is Linux-specific and is verified by a Node/POSIX fixture;
the public Node API alone does not promise a cross-platform shared epoch.
[Python monotonic clocks](https://docs.python.org/3/library/time.html#time.monotonic),
[Node24 hrtime implementation](https://github.com/nodejs/node/blob/v24.21.0/src/node_process_methods.cc)
and [libuv1.52.1 Linux precise clock](https://github.com/libuv/libuv/blob/v1.52.1/src/unix/linux.c)
provide the implementation evidence.

The MPD remains transient. An inert, unattached DOMParser rejects NUL,
DTD/entity declarations, malformed XML, XInclude and bounded node/depth/attribute
overruns. It returns only exact-namespace/case DASH counts and segment-model
classification; ContentProtection/CENC/PSSH-presence flags; recognized CENC
`default_KID` metadata presence; and closed auxiliary/reference flags. No ID or
PSSH value is decoded or emitted. Reference coverage is explicitly
`DECLARED_SUBSET`: absolute HTTPS references are classified as same/other origin,
while relative or templated references remain unresolved. It does not resolve
the DASH graph, infer origin approval, fetch permission, advertisement identity,
clear media or a valid CDM contract. Foreign-namespace lookalikes do not count as
DASH structures. No declared reference is followed.

Only bounded status/enums/booleans/counts leave the child. MPD-body references
are dropped before browser cleanup and no body reaches child stdout; this is
not a secure-erasure claim for JavaScript strings. Owned cleanup must settle
before adoption; uncertainty remains fatal with the owned runtime retained for
review. Ad handling is always `UNKNOWN`. No initialization, segment, ad,
certificate, license, CDM or renewal operation occurs. This diagnostic does not
establish source entitlement or protected replay playback.

These private-pipe and child-output limits describe this historical harness.
They do not limit what current code passes to the shared core: on 2026-12-08
the user decided that the core is the application and information passing into
it is not a concern ([decisions](decisions.md)). Logging, persisting or sending
URLs, tokens, cookies or protected media off the device remains forbidden.

One fresh trial on signed
`1c36cc4b9f2898fb136f2897a3adb045a93cb8b6` repeated source/configuration
acceptance with CUSTOM protection and CSAI ad mode, then made the one browser
MPD GET. The browser read HTTP403 under normal CORS; the refusal body was not
read, MIME was not checked and no XML graph was inspected. Cleanup was confirmed
with no grant persisted. No initialization, media, ad, certificate, licensing or
CDM operation followed. The conditions were Linux x86-64, owned headed
Chrome156.0.8078.47, a fresh anonymous guest, the code-defined legacy replay seed
and default host networking; exit country was not independently measured.
This is a CORS-readable refusal in that context, not evidence of its cause,
provider entitlement, browser DRM incompatibility or a need for an extension or
media relay. Compare the source/request/route/account contract before another
provider attempt; do not alter query parameters or relax admission by guesswork.

Browser-free protocol/ownership tests run in hooks. The optional owned Chrome
group uses loopback fixtures only and is also registered in web CI:

```sh
mise exec -- uv run scripts/tests/web-abema-backend-episode-manifest.test.py
mise exec -- node --test scripts/tests/web-abema-browser-episode-manifest.test.mjs
TACHIAI_LOCAL_CHROME_TEST=1 mise exec -- node --test scripts/tests/web-abema-browser-episode-manifest.test.mjs
```

The loopback group uses actual Fetch without interception for CORS, redirect,
credential omission, size and dispatch/body-expiry controls. Inert XML fixtures
with external stylesheet/image/XLink/DTD/XInclude references produce no extra
HTTP requests. These are software-fixture observations, not provider or
physical-device acceptance.

## Next decision

The opt-in `AbemaLocalConfiguredContextDeviceTest` grounds the default Android
ABEMA instance without launching an Activity, opening a route, contacting a
provider or invoking account readiness/renewal. It reports bounded configured
resource-kind counts, exact legacy-replay/News membership comparisons, configured
first-candidate route category, unchanged owner and the existing local account
expiry-readiness enum. Registry provenance and the configured-store fallback
callback distinguish committed records from a read-only legacy-derived view.
No resource IDs, titles, account/grant values, route proofs or record hashes are
emitted. It requires the verified persistent `tachiai-dev`, ordinary debug build
and main instrumentation process, and skips before private reads without opt-in:

```sh
adb -s emulator-5580 shell am instrument -w -r \
  -e class net.fstab.tachiai.provider.abema.AbemaLocalConfiguredContextDeviceTest \
  -e tachiaiReadOnlyAbemaConfiguredContext true \
  net.fstab.tachiai.test/androidx.test.runner.AndroidJUnitRunner
```

Success requires target-app no-backup records and legacy/shared-preference
inventory/digests to remain unchanged; incomplete encrypted writes and preference
backups refuse before store access. Any recovery,
maintenance or concurrent mutation fails preservation and is never restored.
Normal store reads retain their locking behavior. The projection explicitly
leaves picker assignments, effective networking and entitlement UNKNOWN: list
membership is not a selection, local expiry is not provider validation, and the
configured first route is not an observed startup winner or exit country. This
adds a local evidence fixture, not a new provider result or explanation of403.

One opted-in observation on the persistent `tachiai-dev` passed in 0.206 seconds
on Android 16/API 36 with ordinary app version 0.1.0. Only the shared-signed test
APK was updated; its SHA-256 was
`3ee87afffd778b4fc5a719fddd1373afe8de142b0d5399ba4c096d1cd3ff726c`.
The committed registry/configured list contained three entries: one channel,
one episode and one collection, including exactly one copy of the web probe's
legacy replay and News. The configured first route was a saved connection,
ownership remained stable and local account readiness was EXPIRED_READY.
Protected records were unchanged; the fixture made no provider request or
Activity launch. Picker assignments, effective networking, region and entitlement
remained unknown, and no browser engine or media was exercised. The emulator
was shut down normally with saved data preserved. This confirms context
differences from the fresh-guest/default-network web trial without identifying
the cause of its HTTP 403.

Before another MPD or CDM attempt, compare the current provider/native source
context against the legacy-chain proof and establish one known working domestic
route and entitlement context. Reproduce the selected source in that context
before deciding whether extra backend transport is necessary. The observed
manifest and domestic-gate refusals do not themselves require an extension or
justify changing origin, entitlement or TLS enforcement.

The user's October 25 direction strongly prefers avoiding an extension, with one
potentially acceptable only if needed. This is not approval to install one or to
change any product UX. Keep browser-owned media/EME as the candidate playback
boundary and investigate browser-compatible provider bootstrap/account handoff
first. A narrowly scoped web backend is another installation-free candidate;
it needs explicit account/route/session trust design and is not selected here.
If those approaches cannot satisfy the requirements, investigate the smallest
bounded extension/native operation needed for the demonstrated origin gap. Extension
origin requests with exact host permissions are a candidate; content scripts do
not automatically acquire that access. Verify source/session provenance and
runtime byte hashes before using any result. Classic cross-origin script loading
is a different execution/verification design, not a substitute for verified bundle
fetches. A TLS-preserving CONNECT proxy alone does not rewrite CORS response
headers. [Chrome extension networking](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)

No extension, companion, generic fetch broker or media relay is selected or
installed by this investigation. [#367](https://github.com/altendky/tachiai/issues/367)
owns the account/route/deployment comparison. The existing entitlement, unchanged
helper, no-key-extraction and no-response-reuse boundaries remain in force. Any
resulting product UX difference still requires its specific approval.
