# Media-origin approvals

This is a user-approved network boundary for the debug-only cached ABEMA
prototype, not a claim of provider support, CDN ownership, or distribution
permission. Historical page-backed examples retain their exact-host policies.

## General integration scope — 2026-10-10

The user subsequently approved general ABEMA and Twitch access, including
undocumented endpoints where a needed operation has no documented API, and
replacement of fixed experiments after actual configured selections work. See
the [current integration approval](security-and-privacy.md#general-provider-integration-approval--2026-10-10)
and updated issues #99–#103. This supersedes earlier fixed-content permission
limits; necessary provider endpoint and network-policy changes can be developed
under that authority without a repeat approval for the same scope.

Verify and document each required destination and its request/resource binding
before changing an allowlist. This general approval does not admit arbitrary
hosts, redirects, lookalike domains or signed URLs without checks. Existing
runtime policies and pending-origin handling remain implemented behavior until
explicit code changes are verified. A review-journal entry remains evidence,
not an access grant or proof of provider ownership/entitlement.

The dated decisions below describe the historical cached prototype. They do
not establish a complete endpoint inventory for the approved general integration.

### Bounded web GLOBAL News decoder diagnostic

The separate [no-license decoder diagnostic](web-abema-playback.md) adds fixed
cookie-free region/context operations at `https://abema.tv/now-on-air/abema-news`,
the exact GLOBAL selected-region destination
`https://ds-glb-linear-abematv.akamaized.net/region`, and
`https://api.p-c3-e.abema-tv.com/v1/channels?division=1`. Region extraction and
the unchanged pinned division mapper must agree before the current catalogue
can feed the existing fresh guest/profile/token/source checks. These are closed
metadata operations; no URL broker, provider login, origin spoofing or CORS relay
is introduced.

The separate owned browser admits the exact fresh advertised MPD plus declared
SDK init/media reference URI/range/stream tuples at that manifest's exact HTTPS
origin, within the existing checked ABEMA CDN family. No generic directory,
other advertised origin, media query, redirects or license destination is
admitted. All media uses ordinary browser CORS with credentials omitted.
Manifest declaration is provenance evidence, not entitlement or proof of clear
media. Actual provider decoder acceptance remains unverified. This diagnostic
does not broaden the cached Android policy or change existing MPD-only commands.

### Bounded browser initial EME exchange

The separate [one-exchange diagnostic](web-abema-routing.md#separate-one-initial-exchange-eme-diagnostic)
adds `license.p-c3-e.abema-tv.com` only to its own temporary routed purpose.
The fresh unchanged browser configuration factory and independent parent already
validate this exact HTTPS host, canonical path, selected program, media token
and advertised template/output binding. The reviewed pinned browser response
caller uses the `abematv-dash` license family and exact JSON response contract.
The owned browser repeats those fixed checks before its one initial JSON POST;
it accepts no arbitrary endpoint, redirects, alternate transport or retries.
Normal provider TLS and browser CORS remain in force, with credentials omitted.

The new runtime-only `dash.js` download is the already reviewed exact public
`abema.tv/assets/compat/62ff7b58b1651206.abema-dashjs.js`, 617,926 bytes and SHA-256
`988f8bc1a196ae74faf5c9650ddce0d1104c4816a663e9ab534c6b2a1c87cab8`.
Its unchanged ClearKey adapter serializes the unchanged response-helper output
for the same fresh browser CDM. Source-only, MPD-only, Android cached and
no-license decoder policies are unchanged. This admission rests on configuration
and public-code evidence under the general integration scope. The separate dated
observation records one initial browser-CDM update acceptance; neither it nor
this host admission establishes decoded playback or entitlement.

### Public ABEMA channel metadata

The Channels adapter uses anonymous GET to
[the channel endpoint](https://api.abema.io/v1/channels) under the general
integration approval, with no query, account credentials, redirects
or playback request. Its separate catalog route purpose admits only api.abema.io
on normal verified HTTPS; the provider transport enforces the exact URL/method.
This does not expand Twitch's metadata/OAuth purpose or the cached playback
policy. Both System and imported routes own a cookie-free client with origin
authentication disabled, and imported credentials stay at the local CONNECT
listener. Channel IDs/names are metadata, never proof of live state or entitlement.
See [the bounded catalog implementation](abema-catalog-access.md#public-channels-adapter)
for snapshot limits, instance/route ownership and evidence boundaries.

### Desktop runtime public bundles

The desktop app fetches the web runtime's five pinned public files from their
exact `https://abema.tv/assets/compat/` URLs in `providers/abema/bundles.json`
under the general integration approval, as Android fetches its four (#886).
`abema.tv` is already an ABEMA route host, and the request takes ABEMA's route
or is refused. It is a cookie-free GET with no redirects, Origin or Referer, and
every file must match its pinned size and SHA-256 before it is cached or
served. No other path on `abema.tv` and no other host is admitted. The pinned
identities remain the reviewed `bundles.json` process; the fetch establishes
neither entitlement nor playback.

### Desktop guest live channels and broadcasts

Desktop live playback ([#885](https://github.com/altendky/tachiai/issues/885))
uses only destinations already recorded above for Android under the general
integration approval: the public channel list, the fixed public
`https://abema.tv/now-on-air/abema-news` region page, the two reviewed exact
`/region` CDN GETs (only when the returned region requires the check), the
exact slot at `/v1/media/slots/{slotId}?include=payperview` (guest bearer), the
selected channel or slot MPD and its declared media on the reviewed
`*-abematv.akamaized.net` family, and the legacy ClearKey endpoint
`https://license.p-c3-e.abema-tv.com/abematv-dash` with `ct=channel` or
`ct=slot`. The desktop CORS relief and app CSP add exactly the slot, region
page and two region CDN requests; no other host, path, query or redirect is
admitted, and all requests stay cookie-free on ABEMA's route.

The license server refuses the player frame's origin, `tachiai://abema`
([#1256](https://github.com/altendky/tachiai/issues/1256)). The desktop CORS
relief therefore also covers that one existing destination: the JSON POST to
`https://license.p-c3-e.abema-tv.com/abematv-dash` and its preflight, from the
ABEMA frame origin only, with `Content-Type` as the only non-safelisted header
and a query of `t`, `ct` (`channel`, `slot` or `program`) and `cid`, plus a
replay template's `tt`, `tk` or `dt`. Main removes the request Origin and
grants only the frame origin; it neither reads nor changes the license body.
No other host, path or method is added, and the request stays cookie-free on
ABEMA's route.

### iPhone episode keys

AVPlayer asks for the key that an ABEMA episode's HLS playlist names
([#1646](https://github.com/altendky/tachiai/issues/1646)). On 2026-12-14 the
iPhone app's Debug log named that key's server for a free on-demand clip, as a
guest over a route in Japan: `license.p-c3-e.abema-tv.com`, the license server
Android, web and desktop already use. Under the general integration approval and
the decision on [#1641](https://github.com/altendky/tachiai/issues/1641), the
iPhone's gateway may ask it for a key
([#1729](https://github.com/altendky/tachiai/issues/1729)): a cookie-free
HTTPS GET on ABEMA's route, only for an address that the playing episode's own
playlist names as its AES-128 key, with no redirect and an answer of exactly 16
bytes. The log does not name the address's path, so none is required. Playlists
and segments stay on the chosen playlist's host, and no other host is admitted.

### iPhone live channels

The iPhone's live channels ([#1733](https://github.com/altendky/tachiai/issues/1733),
user decision 2026-12-15) use only destinations already recorded above for
Android and the desktop: the guest setup and media token on
`api.p-c3-e.abema-tv.com`, the public channel list, the channel MPD that
ABEMA's selector chose and the files it declares on that MPD's own host in the
reviewed `*-abematv.akamaized.net` family, and the legacy ClearKey endpoint
`https://license.p-c3-e.abema-tv.com/abematv-dash` with `ct=channel`, which
ABEMA's own helper sends from the app's ABEMA page. The in-app gateway asks for
the MPD only at the exact address the selector chose, and for its
initializations and segments only without a query on that host
(`abema_declared_media_verdict`). All requests are cookie-free HTTPS on ABEMA's
route, with no redirect. No other host, path or method is admitted, and the
gateway asks for no key: the key comes from the one licence the page received.

Its broadcast slots ([#1747](https://github.com/altendky/tachiai/issues/1747))
add no host: as the desktop's ([above](#desktop-guest-live-channels-and-broadcasts)),
the page asks for the fixed public region page, the reviewed `/region` CDN
check only when the region requires it, and the exact slot on
`api.p-c3-e.abema-tv.com`, each admitted by the core
(`abema_bootstrap_request_allowed`). A finished slot's catch-up MPD that ABEMA's
selector chose, and the files it declares on its own host, are in the same
`*-abematv.akamaized.net` family, and its licence goes to the same ClearKey
endpoint with `ct=slot`. The gateway admits them as for a channel.

### Memory-only ABEMA device-authorization challenge

The explicit guest diagnostic's device-authorization operation uses the existing
`abema.tv` and `api.p-c3-e.abema-tv.com` origins under the general integration
approval. After one fresh guest POST and matching server-profile GET, its owned
policy admits one exact JSON POST to
`https://abema.tv/api/auth/oauth/device/authorization`. The destination and
profile-derived client request are verified static first-party bundle findings;
cookie-free response acceptance remains a bounded runtime check. Its separate
route purpose leaves catalog and playback purposes unchanged. No token-polling,
renewal, verification-navigation, collection or media destination is added.
The returned verification URIs remain in JavaScript, are locally restricted and
discarded, and confer no navigation approval. See
[the challenge boundary](abema-metadata-runtime.md#optional-device-authorization-challenge-verification).

### Memory-only ABEMA pre-approval device-token observation

Under the same general integration approval, the separate explicit observation
operation adds one exact JSON POST to
`https://abema.tv/api/auth/oauth/device/token` after its own fresh guest, matching
profile and strictly validated challenge. The endpoint and unchanged four-field
request DTO are static first-party bundle findings. A distinct route purpose,
owned policy and CSP admit this sequence once; existing purposes are unchanged.
No new host, browser navigation, cookie use, polling/retry, renewal or media
destination is admitted. Kotlin and the core read a refusal body into bounded
refusal-schema and reviewed recovery-vocabulary categories, which the operation
reports after confirmed cleanup. An
unexpected success body is never opened or adopted. See
[the observation boundary](abema-metadata-runtime.md#optional-pre-approval-device-token-observation).
Actual response acceptance is recorded separately and cannot qualify unobserved
terminal states or establish a connected account.

### Debug ABEMA device sign-in trial

A debug-only trial ([#196](https://github.com/altendky/tachiai/issues/196),
[#1989](https://github.com/altendky/tachiai/issues/1989)) adds one destination on
the already admitted `abema.tv` host. Its runtime operation admits the guest,
profile and one challenge request; the account transport, whose rules already
list the URL, repeats `POST https://abema.tv/api/auth/oauth/device/token` at a
bounded pace and makes one email-registration read. After an approval it makes
one `POST https://abema.tv/api/auth/accessToken` with the cookies the approved
answer set and no bearer, the only account request that sends cookies. The verification link opens only on a tap, in
the device's own browser. See
[the trial](abema-metadata-runtime.md#debug-trial-of-device-sign-in).

### ABEMA TV sign-in by QR code

The Android TV sign-in ([#1989](https://github.com/altendky/tachiai/issues/1989)) uses the trial's destinations in product
use and adds no host, path or method. The isolated runtime's
`PREPARE_ACCOUNT_LINK` operation, now allowed in every build for a captured
owner, admits the guest, profile and one challenge request. The account
transport repeats `POST https://abema.tv/api/auth/oauth/device/token` with the
guest's bearer at the shared core's pace and makes the email sign-in's profile
and email-registration reads. The approved answer's `Set-Cookie` headers stay in
memory until its `user_session` cookie is saved with the account. Nothing opens
the verification link on the TV. The Apple host's sign-in
([#2039](https://github.com/altendky/tachiai/issues/2039)) makes the same
requests: the same operation runs on its QuickJS page, and its account
requests use the instance's route. See
[the TV sign-in](abema-metadata-runtime.md#tv-sign-in-by-qr-code).

### ABEMA device session renewal

A saved grant with a TV sign-in's device session
([#1989](https://github.com/altendky/tachiai/issues/1989)) renews in product
use with the trial's `POST https://abema.tv/api/auth/accessToken`, followed by
the email sign-in's profile and email-registration reads. It adds no host,
path or method: the account transport's rules already list the URL. The
request sends the device ID as its body and the saved `user_session` cookie,
and no bearer; its `Set-Cookie` headers stay in memory until the newest cookie
is saved with the account. See
[the renewal](abema-metadata-runtime.md#renewal-with-a-tvs-device-session).

### Routed ABEMA account approval — 2026-10-11

The owner requested an in-app browser using the configured provider route after
the external Chrome approval page displayed Sorry. That report does not establish
a regional or routing cause. The approval-only route admits exact HTTPS hosts
`abema.tv`, `auth.abema.tv` and `api.p-c3-e.abema-tv.com`; top-level navigation
is restricted to the first two. Retained first-party account bundle5206,
SHA-256 d342d230d1f24a90a576597b673990a412a94bb5465cfa9b7567a9dc04e85b81,
uses same-origin `/api/auth/…` login/session/device requests and declares the
auth and modern API origins. No media, license, image, advertising, analytics,
lookalike, non-HTTPS or arbitrary redirect destination is added.

The owner's subsequent in-app screenshot shows ABEMA's regional-refusal page.
Retained cookie-free public HTML (SHA-256
8e77b27dab161384ea4cd9a3a3d2c174d440ac22af3ab09af76ec4c397eba7a6)
establishes a separate provider-supplied region check at
`https://ds-glb-linear-abematv.akamaized.net/region`, without a query.
The matching9298 bundle (SHA-256
34207e8d8ff54721927e7dc93edcdfa20c2af99e50c66c8ad5defe5e8e0f03e5)
module32735 checks this resource when client-region status is
set; HTTP403 produces region denial, while failed requests fall back to the
initial eligibility value. The previous three-host policy returned synthetic403
for this resource, which can itself cause that page. Under the existing general
integration approval, a narrow native adapter owns this exact HTTPS GET resource
through the captured saved route. It refuses redirects, reads no response body
or cookies, and returns the real status plus the provider's safe CORS header to
the page. Initial browser resource admission permits this path without queries
or fragments and refuses CDN navigation/media requests. The shared CONNECT
listener necessarily includes the CDN hostname: Android does not re-intercept
an account-origin resource redirected to a different path on that same host.
No such redirect was observed, but the browser boundary cannot claim universal
CDN path enforcement. Its region adapter does enforce its exact request. Actual
provider200/403 remains decisive; the browser never rewrites the region result.
The screenshot does not establish the saved route's actual exit country or
whether the provider will accept that exit after this correction.

The subsequent email comparison found a second exact resource. Two cookie-free
`https://abema.tv/account` GETs through tachiai-dev's configured Windscribe
WireGuard connection returned HTTP200, initial Japan/Tokyo eligibility and
`isAllowed=true`, using the default WebView and the recorded desktop identities.
A bounded follow-up established the provider-supplied `cdnURL` as
`https://ds-linear-abematv.akamaized.net/region`. The old browser policy refused
this resource with a local403, which module32735 treats as denial. Under the
existing general integration approval, approval networking now admits both
verified exact `/region` GETs. The adapter requests the resource selected by the
page through the same captured saved route, refuses all other URLs and redirects,
and preserves the actual status. CDN navigation, query strings and media paths
remain refused. The CONNECT boundary now includes these two exact CDN hosts;
the same Android resource-redirect limitation described above applies to both.

Exact broadcast native preparation also admits these same two reviewed `/region`
GET resources. Its bootstrap follows the single `cdnURL` returned by the fixed
public region page; the policy and CSP require an exact selected slot context.
It still requires returned allowed, Japan and NONE-division proof and performs
the selected CDN check only when the provider's status flag requires it. Neither
an HTTP200 alone nor the saved route establishes region eligibility. Other paths,
queries, redirects, navigation and episode/channel contexts remain refused.
The initial native policy admitted only the global endpoint despite the second
endpoint already being verified for account setup.
Under the user's 2026-12-08 decision on
[#1300](https://github.com/altendky/tachiai/issues/1300), the bootstrap's region
page, slot, channel list, program and media token answers now pass from the
page to Kotlin and the shared core in memory, which read them and choose the
CDN check; the page still sends only the requests its policy and CSP admit.
The destinations, their order and their admission are unchanged.

The approval browser uses its own process and persistent WebView profile,
provider-controlled pages, normal TLS and the instance's captured route proof
and original challenge deadline. Device geolocation is disabled and location
prompts are refused; no fabricated coordinates or eligibility flags are injected.
ABEMA's network observation must use the configured route exit. The browser
loads only after proxy application, rejects
other destinations without a direct-network fallback, and has no native bridge
or injected scripts. Its own browser login is separate from protected native
grants and is never exported. Returning after confirmed cleanup allows the
existing explicit Continue action; it does not establish approval, token lifetime,
account identity, collection access or browser-email compatibility.
Both explicit System and imported connections use an authenticated, host-restricted
CONNECT bridge, enforcing the same approved provider hosts even after redirects.
The System bridge dials through Android's current network; it neither selects a
gateway nor promises an exit country. Imported transports never fall back to it.
Both browser modes require confirmed proxy installation because Android's
[request interception](https://developer.android.com/reference/android/webkit/WebViewClient#shouldInterceptRequest(android.webkit.WebView,%20android.webkit.WebResourceRequest))
does not recheck subsequent resource redirects. Native System account requests
and other route purposes retain their existing behavior. The bridge does not
terminate provider TLS, alter region responses or broaden the approved origins.

### Provider-owned approval resources — 2026-10-12

The owner explicitly requested `*.abema-tv.com` after the account page's startup
gateway was omitted by the exact-host policy. The first-party 9298 bundle's
module23208 performs a provider-controlled landing-status request to
`https://gateway.p-c2-x.abema-tv.com/web` before the region check; repeated
failure renders the generic display-failed Sorry page. The successful desktop
reference also recorded200 for that exact GET without a query. Provider request
headers remain opaque, generated by the page and forwarded unchanged.

The approval browser and its CONNECT bridge now admit HTTPS resources on every
valid subdomain of `abema-tv.com`, including nested subdomains. This is an
explicit provider-family approval, not a list inferred from individual captures.
Top-level account navigation still uses `abema.tv` and `auth.abema.tv`; the two
external Akamai `/region` resources keep their exact GET adapters. TLS, captured
route ownership and the absence of direct-network fallback remain enforced.
The native bridge recognizes this explicit wildcard; apex/lookalike domains and
invalid hostnames are excluded. This change does not by itself update the
separate native endpoint, helper/CSP or selected-media policies identified in
the [gateway admission audit](abema-catalog-access.md#gateway-admission-audit--2026-10-12).

### Exact broadcast catch-up preparation — 2026-10-11

Under the general integration approval, the cached native adapter adds one
cookie-free GET to the exact selected slot at
`https://api.p-c3-e.abema-tv.com/v1/media/slots/{slotId}?include=payperview`.
The strict response must match both saved channel and slot IDs. Its separate
slot policy reads the fixed public `https://abema.tv/now-on-air/abema-news` HTML
as bounded data, without provider navigation or script execution, and permits
the exact region CDN GET above only when the returned region requires it.
Positive returned Japan/NONE-division eligibility remains necessary; no physical
or fabricated location, cookie, country override or redirect is supplied.

The verified legacy license request uses the existing exact HTTPS endpoint
`https://license.p-c3-e.abema-tv.com/abematv-dash` with slot content type, the
selected slot ID and the fresh guest media token. Source admission retains the
existing approved CDN family and requires the exact slot path segment and closed
initial selector query. MPD-declared resources remain bounded by the existing
declared-media consumer; no guessed root, current-channel fallback or arbitrary
host is admitted. These are implemented request boundaries, with actual eligible
slot manifest/license/rendered playback still unverified. See
[the catch-up adapter](abema-catalog-access.md#exact-broadcast-catch-up-adapter).

### ABEMA series content list — 2026-11-22

Under the general integration approval, the metadata runtime's series operation replaces
its series-program GET with three cookie-free bearer GETs on the existing
`api.p-c3-e.abema-tv.com` host: `/v1/contentlist/series/{seriesId}`,
`/v1/contentlist/episodeGroups/{groupId}/sections` and
`/v1/contentlist/episodeGroups/{groupId}/contents`. These are undocumented
endpoints used by ABEMA's own series page
([#622](https://github.com/altendky/tachiai/issues/622)). Admission binds the
group and season IDs to the requested series, rebuilds each query exactly and
admits each URI once, in order. No new host, redirect, media or license
destination is added; broadcast rows reuse the existing exact slot path. See
[the series operation](abema-metadata-runtime.md#exact-series-page-catalog-operation).

### ABEMA replay lengths — 2026-11-24

The user approved, on 2026-11-24, fetching the replay manifest (MPD only) of
each finished broadcast listed in Episodes, to show its real length
([#672](https://github.com/altendky/tachiai/issues/672)). The same day the
user asked for the provider screen's Browse episodes list to show them too; it
uses the same operation and destinations. At the user's request in
[#713](https://github.com/altendky/tachiai/issues/713), configured
broadcasts on the provider screen show and keep the same real length through
the same operation and destinations; only the whole seconds are saved with
the configured item. The metadata
runtime's replay-length operation adds three cookie-free GETs, all on
destinations playback already uses: the media token
(`/v1/media/token` on `api.p-c3-e.abema-tv.com`, bearer), each requested
slot's existing `/v1/media/slots/{slotId}?include=payperview` (bearer), and
that slot's catch-up manifest from the provider playlist selector, on the
approved `https://*-abematv.akamaized.net` family with no credentials or
headers. The manifest must pass playback's selected-slot source policy: the
slot's own path, `.mpd` and the closed legacy query. No segment, license,
image, region or other destination is admitted, and no new origin is added.
Its route purpose adds the approved CDN family to the series hosts. Manifest
URLs and tokens are never logged or persisted, and the operation returns whole
seconds. Under the user's 2026-12-08 decision on
[#1300](https://github.com/altendky/tachiai/issues/1300) (the shared core is the
application; information passing into it is not a concern), the token, slot
answers and manifests now pass from the page to Kotlin and the core in memory
([#1340](https://github.com/altendky/tachiai/issues/1340)). The destinations,
their order and their admission are unchanged. See
[the replay-length operation](abema-metadata-runtime.md#replay-length-operation).

The web and desktop apps' Episodes read the same lengths
([#1333](https://github.com/altendky/tachiai/issues/1333)) through the same
three GETs from a fresh guest. Each selected manifest must pass the shared
core's port of the runtime's manifest rule (`abema_replay_length_manifest`)
for its slot and media token before the request. The web app's CSP adds the
approved CDN family to `connect-src` (`https://*.akamaized.net`, which the
CSP cannot narrow to `-abematv` labels; the core's rule does). The desktop
CORS relief adds one rule, `abema-replay-length-manifest`: a GET with no
request headers to a URL that rule admits for one of its path segments and
any media token. The token and slot requests reuse existing rules.

### Scrub-preview image hosts — 2026-11-24

The user approved scrub thumbnails for ABEMA and Twitch replays, including the
image hosts they need ([#673](https://github.com/altendky/tachiai/issues/673)).
These are public images, not media or license traffic, and only the viewer's
scrub preview fetches them, through the feed's own route:

- **ABEMA:** `https://image.p-c2-x.abema-tv.com`, only resized timeline sprites
  under the selected slot's or program's `timelineThumbComponent` prefix
  ([details](abema-catalog-access.md#timeline-thumbnails--673)). The host needs no
  cookie, token or Japanese exit; it was added to the playback route's CONNECT
  host list so imported routes can reach it.
- **Twitch:** the storyboard JSON and sheets that GQL `seekPreviewsURL` names on
  the VOD's CloudFront storage distribution (`d….cloudfront.net`), only this
  video's files in that storyboard directory
  ([details](twitch-catalog-access.md#vod-seek-previews--673)). The playback
  route's CONNECT host list first had no CloudFront entry, so imported Twitch
  routes showed no previews; see the next section.

No redirects, cookies or disk caching; addresses are never logged.

The desktop app's web viewer shows the same previews
([#956](https://github.com/altendky/tachiai/issues/956)) under this
approval, from the page through the provider's route. Neither host grants
CORS, so desktop main relieves the GETs: ABEMA's with its
`abema-timeline-sprite` rule, admitting only a sheet address the core
admits for the slot or program it names (`abema_timeline_sprite_possible`),
and Twitch's with the Twitch media rule that already admits replay
storage's hosts. The page's `connect-src` adds
`https://image.p-c2-x.abema-tv.com`; its existing `https://*.cloudfront.net`
entry, approved on 2026-12-13 for Twitch replay video, also covers the
storyboard JSON and sheets by the user's decision of 2026-12-20
([#956](https://github.com/altendky/tachiai/issues/956#issuecomment-7894297233)). It is wider than the storyboard rule, which the viewer's own
check (`twitch_storyboard_sprite_allowed`) keeps. The plain browser build
fetches no previews.

### Twitch storyboard hosts on imported routes — 2026-11-24

On 2026-11-24 the user asked for the missing route host to be fixed so Twitch
previews also work on imported routes
([#683](https://github.com/altendky/tachiai/issues/683)). The playback route's
CONNECT host list now carries the route bridge token `d*.cloudfront.net`, which
admits exactly one DNS label of `d` followed by 8–32 lowercase ASCII letters or
digits under `cloudfront.net`: the storyboard host shape the app already
accepts. Other CloudFront names, nested subdomains, lookalike suffixes and
uppercase or invalid hostnames are refused; only port 443 is eligible, as for
every route host. This is not a general CloudFront approval: the app's own
check still admits only that video's storyboard JSON and sheets. Twitch media
kept its own origin policy until
[2026-12-13](#twitch-replay-video-hosts--2026-12-13). The user kept the CONNECT
allow-list for now, although they are not sure it is needed long term.

### Twitch replay video hosts — 2026-12-13

On 2026-12-13 the user approved Twitch replay video from CloudFront hosts of
the same form, on Android, iPhone, web and desktop
([#1658](https://github.com/altendky/tachiai/issues/1658)). Until then only
`dgeft87wbj63p.cloudfront.net`, seen in one accepted replay, was admitted. The
approval's limits:

- The host is `d` followed by 8–32 lowercase ASCII letters or digits, then
  `.cloudfront.net`, with no further labels; HTTPS only.
- Only addresses that come from the replay's own playlists.
- Replays only. Live feeds keep the `ttvnw.net` and `twitchcdn.net` families.

Other companies' CloudFront hosts have the same form, so the form alone admits
nothing: this is not a general CloudFront approval. The shared core keeps the
directories a replay's playlists named, starting from its first playlist on a
Twitch host (`twitch_replay_places`), and admits only files directly in one of
them (`twitch_replay_media_admitted`). `dgeft87wbj63p.cloudfront.net` now needs
the same evidence. What each platform enforces:

| Platform | Own playlists | Host form |
| --- | --- | --- |
| Android | The player's request check, for each player | The same check, and the playback route's CONNECT list |
| Web page (also the desktop app's) | Each feed's media route | The same check. The page's Content-Security-Policy is wider, see below |
| Desktop main process | Cannot: it sees addresses, not the playlists they came from | `twitch_media_possible`, for removing `Origin` and granting the app's origin |
| iPhone | The gateway inside the app, for each feed | The same check |

The user also [approved](https://github.com/altendky/tachiai/issues/1658#issuecomment-7682514683)
`https://*.cloudfront.net` in the `connect-src` of `apps/web/app.html`, which
the desktop app uses too. **That policy is wider than the rule**: it lets the
page connect to every CloudFront customer, because a policy cannot express the
host form. The limit is the app's own check above. The approval covers replay
video only, and the diagnostic pages keep their single host.

The preview images of 48 public replays from six channels were on three hosts
of this form, none of them the admitted one. The video hosts themselves were
not recorded then.

## Decisions

| Date | Origin or pattern | Decision | Evidence and scope |
| --- | --- | --- | --- |
| 2026-10-07 | `https://*-abematv.akamaized.net` | Approved by user | One DNS label ending in `-abematv`, including the observed `linear-abematv`, `ds-vod-abematv` and gateway-selected `vod-abematv` hosts. Cached native News/replay only. |
| 2026-11-24 | `https://image.p-c2-x.abema-tv.com` | Approved by user | Scrub-preview timeline sprites of the selected slot or program only ([#673](https://github.com/altendky/tachiai/issues/673)); also in the web page's `connect-src` for the desktop app's previews ([#956](https://github.com/altendky/tachiai/issues/956)). |
| 2026-11-24 | Twitch storyboard host from `seekPreviewsURL` (`https://d….cloudfront.net`) | Approved by user | That video's storyboard JSON and sheets only ([#673](https://github.com/altendky/tachiai/issues/673)); not a general CloudFront approval. Playback route admits `d*.cloudfront.net` (`d` + 8–32 lowercase alphanumerics, one label) at the user's request ([#683](https://github.com/altendky/tachiai/issues/683)). |
| 2026-12-13 | Twitch replay storage (`https://d….cloudfront.net`, `d` + 8–32 lowercase alphanumerics, one label) | Approved by user | Replay video named by that replay's own playlists only, never a live feed's ([#1658](https://github.com/altendky/tachiai/issues/1658)); not a general CloudFront approval. |
| 2026-12-13 | `https://*.cloudfront.net` in the web page's `connect-src` (web and desktop) | Approved by user | Twitch replay video only ([#1658](https://github.com/altendky/tachiai/issues/1658#issuecomment-7682514683)). Wider than the rule: the app's own check keeps the limit. |
| 2026-12-16 | `https://www.sumo.or.jp` | Approved by user | Not media: the app's check for a new names-only JSA rikishi list (Android; the iPhone's, [#1796](https://github.com/altendky/tachiai/issues/1796), and the desktop app's, [#1906](https://github.com/altendky/tachiai/issues/1906), follow the same decision), directly over the device's normal network rather than a provider route, about once a day while the app runs: the English banzuke form POSTs and profile pages only for new or renamed rikishi, one request at a time ([#1752](https://github.com/altendky/tachiai/issues/1752#issuecomment-7776082932)). Only the URLs the core's `jsa_banzuke_requests` and `jsa_profile_url` give; no redirects or cookies. See [Text in the video](security-and-privacy.md#text-in-the-video--664). |

The observed domain is **akamaized.net**, not **akamized.net**. The wildcard
means a nonempty ASCII DNS prefix in that single label, not nested subdomains,
arbitrary Akamai hosts, or lookalike suffixes. Only HTTPS on the default port or
443 is eligible. User information, fragments, existing source-path/query rules,
fixed content eligibility and manifest-declared segment membership remain
independent restrictions. Approving an origin does not approve every URL on it.
API, license, public-bundle and browser navigation boundaries are unchanged.

No additional exact media origin has been approved or rejected for the cached
CDN policy yet; the 2026-11-24 rows are scrub-preview image hosts and the 2026-12-13 rows are
Twitch's, all outside it.

## Review workflow

At selected-manifest and encountered manifest-declared-media boundaries, the
prototype records the first observation of each decision/stage/rule/origin
combination. Already approved origins are recorded as APPROVED. An unfamiliar
eligible origin is PENDING and blocked before media network access. The viewer
returns to the picker with an approval-needed message. Unsafe/ambiguous
authorities remain rejected by URI validation and cannot become approval entries.

The app-private, no-backup `abema-cdn-review.tsv` journal is capped at 128 records
and 64 KiB. It retains timestamps, closed categories and
`https://hostname/<redacted-path>` only: paths, queries, fragments, user info,
tokens and signed URLs are not saved. Duplicate segment/token variations do not
create new rows. Atomic merge/write handles duplicate feed slots. Corrupt,
oversized or unwritable evidence stops preparation rather than silently
discarding it or widening access. This is encountered-boundary evidence, not a
complete inventory: validation may stop at the first disallowed declaration.

For an occasional user-requested phone audit, use the attached device's ADB
transport with a bounded reader. For example, replacing `TRANSPORT` with the
current transport ID:

```sh
set -o pipefail
adb -t TRANSPORT exec-out run-as net.fstab.tachiai cat no_backup/abema-cdn-review.tsv | mise exec -- node scripts/abema-cdn-review.cjs
```

The reader validates the entire bounded file before printing normalized rows;
invalid input and raw error details are not printed. A missing journal is not
proof that no origin was attempted. Logcat emits only a pending/unavailable
category, not the URL pattern. No scheduled monitoring is installed.

For each new pattern outside the approved general integration scope, ask the
user before granting access. For a necessary provider destination within that
scope, verify and document the bounded policy change. Record the sanitized
origin, observation context and explicit approval or rejection here. Then add
that exact HTTPS origin to the corresponding compiled approval/denial set in
the shared core's review (`APPROVED_EXACT` or `REJECTED_EXACT` in
`packages/core/src/provider/abema/cdn_review.rs`, which Android's
`AbemaCdnApprovalPolicy` calls, #1553) and to the web provider frame's
checked copy in `apps/web/src/abema-protected-binding.ts`, add a conformance
vector, rebuild, and retry. Denials take
precedence over family/exact approvals. A later observation records the new
decision without erasing earlier pending evidence. The journal is evidence,
never an executable permission database; neither its rows nor a successful
request silently approve a destination.
The reader's `pendingObservations` count includes historical pending rows; it
is not the current permission state. Consult this ledger and compiled policy
when reviewing a pattern that subsequently received a decision.

## Verification status

The policy and review workflow are implemented. On the Pixel 6 / Android 17 /
System WebView 153.0.8010.36, the cached free sumo replay produced native frames
in both independent slots after this change. The phone journal records
`https://vod-abematv.akamaized.net/<redacted-path>` as APPROVED at selected-
manifest and declared-media stages, with no pending observations in that run.
After a fresh-process two-News regression, the journal retained those rows and
added APPROVED `https://linear-abematv.akamaized.net/<redacted-path>` observations
at both stages. Both native News copies rendered and advanced; no new origin
approval was needed.
No new acoustic confirmation was requested. See
[native experiments](native-access-experiments.md) for build and device evidence.
