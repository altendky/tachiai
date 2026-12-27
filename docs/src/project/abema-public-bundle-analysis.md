# ABEMA public bundle analysis

This page records a static analysis of the public ABEMA JavaScript chunks that
the Android native bootstrap and metadata runtime download, verify and load. The
goal is to understand what Tachiai actually uses from them. That understanding
informs two questions: could more of the work run natively, and where does
startup time go?

Unless a row says it was measured, findings are **static first-party
implementation evidence** from minified public code. They are not a documented
provider API or a statement of provider support. They also do not change the
[security boundaries](security-and-privacy.md#general-provider-integration-approval--2026-10-10).
In particular, this analysis characterizes the license helper's interface and
host dependencies only. It does not decode, reproduce or document the helper's
response-processing algorithm, any keys, or the application-key secret.

Analysis date: 2026-11-19. Environment: Linux desktop, Node 24.21 with Acorn 8
for parsing and Prettier 3 for readability; the outbound network was not in
Japan. No provider code was executed. Compile timings constructed
`vm.Script` objects without running them.

## Pinned assets and how they are used

The current pins are recorded in one place, `providers/abema/bundles.json`.
It holds the web `appVersion`, and for each bundle its role, public URL, chunk
id, size and SHA-256, plus the module IDs and export names Tachiai calls. The
web app and diagnostic scripts read it directly. The shared core compiles it
in (`abema_public_bundles`, with the 2 MiB and time limits in
`abema_public_bundle_limits`,
[#1374](https://github.com/altendky/tachiai/issues/1374)), and Android's
bundle cache and the desktop's runtime store read their pins from the core.
`scripts/abema-bundle-manifest.py --write` regenerates the copies that read
neither: the Android enum's entry names and assets, the classic worker and the
fixtures, including the core's conformance vector. CI's pre-commit job runs the same script with
`--check` and fails when any copy disagrees. Module IDs and exports are only
checked, never rewritten, because a renumbered module is a code change that
needs review. Since 2026-12-19 the pinned build is the one described in
[Pin refresh](#pin-refresh--2026-12-19). The analysis on this page was made on
earlier pins, build `v26.1001.1`. Module counts and timings below describe
that build unless a row says otherwise.

| Manifest role | Android asset | Loaded by |
| --- | --- | --- |
| `application` | `APPLICATION` | native + metadata runtimes |
| `support` | `BOOTSTRAP_SUPPORT` | native + metadata runtimes |
| `legacy` | `LEGACY_SOURCE` | native + metadata runtimes |
| `utilities` | `SOURCE_UTILITIES` | native + metadata runtimes |
| `csai-support` | `CSAI_SUPPORT` | pinned; not loaded by either Android runtime |
| `dash` | none | web EME and opaque runtimes only |

The analysed `v26.1001.1` pins were:

| Pin (previous) | Chunk id | Modules | Bytes | Loaded by |
| --- | --- | --- | --- | --- |
| `3850f3e68c3aa3c0.5206.js` (APPLICATION) | 5206 | 785 | 1,801,458 | native + metadata runtimes |
| `a3d61a8507a3f772.framework.js` | 26 | 101 | 326,667 | native + metadata runtimes |
| `1deb672fea92d35e.8204.bundle.js` | 8204 | 17 | 18,786 | native + metadata runtimes |
| `7977ee0696dadeb7.9328.js` | 9328 | 64 | 187,143 | native + metadata runtimes |
| `7459be98c1074c5c.youboralib.js` (CSAI_SUPPORT) | 5504 | 86 | 160,733 | pinned; not loaded by either Android runtime |

All five previous URLs still served byte-identical content on 2026-11-19 and
2026-11-20.

Each chunk has the form
`(globalThis.__LOADABLE_LOADED_CHUNKS__ ||= []).push([[chunkId], {moduleId: factory, …}])`.
None of the four loaded chunks includes the webpack runtime or entry callbacks.
`native-bootstrap.js` and `metadata-runtime.js` each implement their own small
`__webpack_require__` (`load`, with `d`/`r`/`n`/`o`/`g`/`nmd` helpers). They
register every factory but execute only those that are reached from explicit
`load(id)` calls.

Every native or guest preparation therefore:

1. reads all four chunks from the cache directory and hashes them (about 2.33 MB);
2. serves them to a fresh WebView through `shouldInterceptRequest` with
   `Cache-Control: no-store`;
3. has V8 parse and compile all four scripts, 967 factories in total;
4. executes only the reached factory closure.

## Module map

### Modules loaded directly by Tachiai

The manifest is authoritative for the current module IDs and exports. This
table records their static reading.

| Module | Export used | Role (static reading) | Used by |
| --- | --- | --- | --- |
| 74284 | `kt`, `FH` | API origin table (`api`, `license`, `playbackResources`, …) | native, guest |
| 24968 | `T` | `/api/auth/*` path constants (guest login, device authorization/token) | native, guest |
| 5304 | `rM`, `V8` | Guest-login request/response DTOs (`device_id`, `application_key_secret`, `device_type`; `user_id`, `access_token`, `refresh_token`) | native, guest |
| 50052 | `bq` | `DeviceType` enum (WEB = 3) | native, guest |
| 2833 | `b2`, `B9` | Application-key secret derivation: an iterated WebCrypto HMAC-SHA256 chain over an embedded static secret, the device UUID and current UTC time fields. `B9` gives the next whole hour | native, guest |
| 2953 | `pG`, `dK` | Device-authorization and device-token DTOs | guest |
| 29441 | `Z` | localStorage key names (`abm_token`, …) | native (modern channel) |
| 60506 | `N` | Parsed user-agent singleton (browser/OS name, version) | native |
| 87328 | `xl` | Desktop-versus-mobile layout flag (default DESKTOP) | native |
| 17453 (was 91966) | `sD` | Feature-flag client; uninitialized `stringVariation` returns the fallback | native |
| 91060 | `OW` | Program (episode) metadata DTO | native replay |
| 17046 | `PlaybackResourceGateway` | Unauthenticated `GET {playbackResources}/v1/playbackResources/{arin or channelId}`. It retries twice on unexpected statuses, with 1 s and 2 s backoff, then filters, chains and sorts streams | native replay |
| 18278 | `WebStreamFilter` | Stream/manifest admission by DRM, technology, capability and ad mode | native replay |
| 29067 | `WebManifestComparator` | Ranks stream/manifest candidates | native replay |
| 43306 | mappings | DRM system-ID map, use case/technology/MIME maps, `isRawKeyStream` | native replay |
| 45808 | `PlaybackResource*` | Protobuf-JSON message/enum definitions (32.6 KB) | native replay |
| 32025 | `getManifestQuery` | Adds `disable_ad`, `utc_timing` and `max_height` query items | native replay |
| 65364 | `createMediaURL` | Appends `t`, `enc` and `dtid` to slot/program manifests | native replay |
| 73418 | `createConfiguration` | Builds the license URL per key system (`custom` → `/abematv-dash`) | native replay |
| 75284 | key-system IDs | Widevine / FairPlay / custom UUIDs | native replay |
| 78307 | `rC` | `{license}/playready`, `/widevine`, `/abematv-dash` | native channel/slot |
| 21470 | `tw` | Legacy channel/slot playlist selector. It picks the DASH or yospace playlist and adds `t`, `enc`, `dt=pc_*`, `ccf`, `dtid`, `ut=1` and `sw` | native channel/slot |
| 68610 | `Y1` | Source type enum (`streaming`/`progressive`) | native channel/slot |
| 40579 | `c` | Channel model | native (modern channel) |
| 42561 | `w` | Division query from `__CLIENT_REGION__` | native (modern channel) |
| 44680 | `L` | `deviceTypeId` lookup (`/v1/media/deviceTypeId?os=&osVersion=&drm=`), cached in storage | native (modern channel) |
| 27594 | default | Full **crypto-js** library (35 sub-modules) | native (helper dependency) |
| 14405 | default | Opaque license-response helper: `factory(cryptoJs)` returns `operation(ArrayBuffer, userId) → ArrayBuffer` | native |

### Transitive closures

The closures were computed statically. They count every `require(N)` call that
appears in a factory body, so they over-approximate what actually runs.

| Closure | Modules | Factory bytes | Notes |
| --- | --- | --- | --- |
| Native bootstrap (all roots above) | 309 | 770,537 | 33% of the 2.33 MB that is parsed |
| Guest bootstrap | 14 | 98,269 | 69,296 bytes of that is Luxon (framework module 40310), reached only through 2833 → 32746 for a seconds-from-milliseconds helper |
| License helper (14405 + 27594) | 37 | 119,252 | Agrees with the earlier on-device probe's 37 modules / 119,430 characters |
| Application key (2833) | 7 | 74,948 | Again mostly Luxon |
| Gateway, filter, comparator and URL/config builders | 29 | 56,718 | |

Per-root attribution shows the pure logic Tachiai needs is small, but two tiny
modules drag in most of the native closure:

- `21470` (legacy playlist selector, 1.6 KB) reaches 233 modules / 550 KB.
  That is through `1955` (EME capability cache), which reaches `91966` (feature
  flags) and then React, bunshi and analytics glue.
- `44680` (device type id, 1.9 KB) reaches 159 modules / 376 KB.
- `91966` alone reaches 225 modules / 545 KB. The native bootstrap uses it only
  to obtain an uninitialized flag client whose fallback is always returned.

Unresolved static references are harmless:

- `401` and `500` in module 9355 come from a local `createResponse` parameter
  shadowing the require name.
- `521`, `523` and `528` in 14405 are references inside the helper's own nested
  module table.
- `48488` is an empty `crypto` stub that lives in the webpack runtime chunk and
  is only reached in a `try` block.

### License helper characterization (interface only)

- Module 14405 is 55,435 bytes. It contains its own nested module table, a
  single dispatch `switch`, and no `eval`, `Function(…)` or `debugger`.
- Its only host globals are `window`, used as a global-object fallback
  (`typeof window` → `r.g`), plus crypto-js's own `self`/`window`/`globalThis`
  crypto lookup. It uses no DOM, network, storage or timer APIs.
- Between the pinned build and the 2026-11-19 live build, all 37 helper-closure
  modules are **identical after identifier renaming**: same token shape and
  same literals. The helper did not change across that rebuild.

The closure's only possible platform dependency is crypto-js's secure-random
lookup. If the helper never calls `WordArray.random`, that lookup is unused.
This has not been determined, and determining it is a runtime check, not an
algorithm review.

## Request chain driven by the bundles

What follows is the native bootstrap (`native-bootstrap.js`). Arrows are
sequential awaits in the app-owned orchestration. Square brackets mark Kotlin
work that precedes the WebView. Since #1300 Kotlin (`AbemaBootstrapDriver.kt`)
drives the chain after the guest identity: the page fetches each answer below
and Kotlin reads it with the shared core before asking for the next step.

```text
[saved-account acquire IPC (account mode)] → [4 × cache read + SHA-256] → [WebView load, parse 2.33 MB]
  guest mode:   guest login POST abema.tv/api/auth/login/guest (2833 + 5304)
  → media token GET api…/v1/media/token
  replay:  → program metadata GET api…/v1/video/programs/{id}
           → playbackResources GET streaming-api-cf…/v1/playbackResources/{arin} (17046)
  slot:    → region page GET abema.tv/now-on-air/abema-news (SSR HTML, parse __CLIENT_REGION__)
           → CDN region GET (if status=true)
           → slot metadata GET api…/v1/media/slots/{id}
           → legacy selector (21470) + legacy license URL (78307)
  modern channel: → region page → CDN region → deviceTypeId GET (44680)
           → channels GET api…/v1/channels (≤1 MiB) → legacy selector
  → READY (Kotlin polls status() every 100 ms; each driven step polls its reply every 20 ms)
  → native MPD / CDM request → begin(): license POST → helper 14405 → take()
```

### Measured network observations (desktop, outside Japan, 2026-11-19)

| Request | Observation |
| --- | --- |
| `abema.tv/now-on-air/abema-news`, Android UA | `cache-control: no-store`, `x-cache: MISS`. Time to first byte 1.0–2.35 s over five samples; gzip body ≈31 KB (224 KB uncompressed). `__CLIENT_REGION__` starts at byte ≈65 K |
| Other SSR routes (`/`, `/timetable`) | TTFB ≈1.0 s; also carry `__CLIENT_REGION__`. 404 pages do not carry it |
| `ds-glb-linear-abematv.akamaized.net/region` | ≈0.2 s; HTTP 200 with a 2-byte body even from outside Japan, consistent with the existing note that this check is not region proof |
| `streaming-api-cf…/v1/playbackResources/abema-news` | HTTP 400 `Specified ARIN is not supported`, consistent with the existing finding that linear News must use the legacy selector |
| Pinned 5206 chunk | Served gzip-encoded (490 KB on the wire) with `cache-control: no-store` |

Region-page latency from Japan, or from a VPN exit there, was not measured.
These figures show the shape of the cost (server-side rendering), not its
on-device value.

### Existing device timing context

From [native access experiments](native-access-experiments.md#cached-native-bootstrap-without-the-provider-page--2026-10-07)
(Pixel 6, WebView 153):

- Helper-only factory initialization took 381–427 ms when the cache was hit.
- Fully cached code preparation took about 70–92 ms.
- Opening the viewer to both first native News frames took 10.6–12.9 s.

That page already concluded that most startup time is network, session, source
and licensing work rather than code.

### Compile cost (desktop V8, compile only, median of 15)

| Input | Bytes | Compile | Code-cache size | With code cache |
| --- | --- | --- | --- | --- |
| 5206 | 1,801,458 | 78.4 ms | 170 KB | 1.6 ms |
| framework | 326,667 | 19.9 ms | 35 KB | 0.3 ms |
| 9328 | 187,143 | 10.0 ms | 19 KB | 0.2 ms |
| 8204 | 18,786 | 1.1 ms | 4 KB | <0.1 ms |
| All four | 2,334,058 | 109.6 ms | 229 KB | 2.0 ms |
| Native closure only (309) | 773,741 | 37.6 ms | 76 KB | 0.7 ms |
| Helper closure only (37) | 119,504 | 5.8 ms | 8 KB | 0.1 ms |

This is top-level compile only. Lazily compiled functions add more cost when
they first run. Mobile CPUs are typically several times slower, so on-device
values are unmeasured estimates, not observations.

### Series content list (#622, 2026-11-22)

ABEMA's series page lists a series through three bearer GETs on the modern API
origin. Static analysis of the public web code gave the endpoints and fields; a
throwaway probe build on a Pixel 6 (saved account, Tokyo route) confirmed them
for series `394-72`. Every request returned 200 in about 1.3 s.

| Request | Observed reply |
| --- | --- |
| `GET /v1/contentlist/series/{seriesId}?includes=liveEvent,slot` | `{id, title, seasons[{id, sequence, name, order, episodeGroups[{id, name}]}], version, …}`, about 1.6 KB; one season `394-72_s10` with five groups (`394-72_eg1` 生中継・見逃し first) |
| `GET /v1/contentlist/episodeGroups/{groupId}/sections?seasonId=…&premiumUser=false` | `{sections:[{viewingTypes:[1]}]}` for every group |
| `GET /v1/contentlist/episodeGroups/{groupId}/contents?seasonId=…&orderType=desc&limit=20&offset=…&includes=liveEvent,slot&viewingTypes=…` | `{episodeGroupContents:[{id, type, episode{number?, title}, info{duration}, slot?{channelId, startAt, endAt, timeshiftEndAt, timeshiftFreeEndAt}}]}`, no total |

`type` is numeric: `1` is an on-demand video (ID such as `394-72_s10_p8544`)
and `3` a broadcast slot (slot ID, `slot.channelId` `sumo`). `info.duration`
is in seconds and times are epoch seconds. Group IDs looked like
`{seriesId}_eg{n}` and season IDs like `{seriesId}_s{n}`. The `asc` order,
other series' shapes and live-event items were not observed live. Tachiai's
operation sends `includes=liveEvent%2Cslot` and comma-joined viewing types as
`%2C`, the URLSearchParams encoding.

## Pin durability

The live site has rebuilt since the pins were taken. Desktop and mobile entry
pages now reference `8a1c293b222b2390.framework.js`, `4a27c7be953150a2.9328.js`
and `7235b06ae31ed875.9627.js`. The 5206 chunk is no longer referenced; its
successor is chunk 9627 (1,801,760 bytes). The runtime maps chunk 8204 to
`bc0cf249bb46f180.8204.bundle.js`.

The pinned URLs still resolve, but only because the CDN retains old assets. The
cache lives under `cacheDir`, which Android may evict. If the provider purges
the old assets, a later cache miss becomes a hard preparation failure.

An alpha-normalized comparison (identifiers renamed, token shape and literals
compared) of the 309-module native closure against the live build found:

- **124 identical** after renaming, including the entire helper closure.
- About 180 modules with **cosmetic structure changes only**. These come from
  the minifier inlining `r.d` value maps and dropping `"use strict"`. Their
  string literals are unchanged except in 9 modules. Of those, 74284 drops the
  `webview` origin and adds `recaptchaEnterprise`; 40745 adds one viewing-
  authority enum value; the others are similarly small.
- **8 modules gone.** Among the direct roots, only **91966 → 17453** is
  affected; it has the same `sD` export. The rest are React/bunshi internals
  that were renumbered.
- All other root module IDs and every export name Tachiai uses (`kt`, `FH`,
  `T`, `rM`, `V8`, `bq`, `B9`, `b2`, `tw`, `Y1`, `rC`, `c`, `w`, `L`, `OW`,
  `Z`, `N`, `xl`, `sD`, `pG`, `dK`) are unchanged. The current closure resolves
  completely inside the four corresponding current chunks.

A pin refresh would therefore need four new URL/hash/size identities plus one
module-ID change in `native-bootstrap.js`. That holds for this rebuild only;
module IDs are not a stable contract.

### Refresh procedure

A refresh is a reviewed pull request. The module mapping step uses
`scripts/abema-bundle-refresh.py`, which never executes provider code and never
edits the manifest or code.

1. **Download and verify.** Save the currently pinned bundles in one directory,
   under their public file names or their manifest `name`; the tool refuses
   any file whose size or SHA-256 differs from the manifest. Save every new
   bundle, including unchanged ones, in a second, otherwise empty directory
   under its public file name from `https://abema.tv/assets/compat/`. Each
   role is recognised by the label in its file name (`framework`, `9328`,
   `8204.bundle`, …). The one role whose label changed, normally the
   renumbered application chunk, takes the one file left over; any other
   leftover is refused.
2. **Map the modules.** Run
   `scripts/abema-bundle-refresh.py --old <pinned> --new <downloaded> --propose <new file>`.
   For every module ID and export the manifest lists, it reports one of:
   - `unchanged`: the same ID still defines every used export and has a
     similar shape;
   - `MOVED old -> new`: exactly one module defines the used exports and is
     clearly closest in shape;
   - `MISSING EXPORT`: the closest module no longer defines a used export;
   - `AMBIGUOUS`: more than one module is about as close, so it refuses to
     choose;
   - `NOT FOUND`: nothing has a similar shape.

   Only when every module is unchanged or moved does it write the proposal: a
   new file with the new URLs, chunk IDs, sizes, hashes, `appVersion` (from the
   application chunk's `APP_VERSION`) and module IDs. Any other result is a
   failure to investigate by hand.
3. **Update and regenerate.** Review the proposal and copy it to
   `providers/abema/bundles.json`. Edit each moved ID in the consumers by hand;
   `scripts/abema-bundle-manifest.py --check` lists any consumer that still
   loads an ID the manifest no longer has. Then run
   `scripts/abema-bundle-manifest.py --write` and confirm `--check` passes.
4. **Web suites.** Prepare the new verified files as the public runtime and run
   `npm run test:abema:app` and `npm run test:provider:frame` with
   `TACHIAI_ABEMA_PUBLIC_RUNTIME` set (see `apps/web/README.md`).
5. **Android.** Run the Android unit tests and a `tachiai-dev` emulator check
   of channel, replay and catalog startup with the new bundles.
6. **Open the pull request** with the mapping report and the verification
   results. Record any findings on this page.

How the tool matches modules: it reads each chunk's registration object with a
small JavaScript tokenizer. Exported names come from the `require.d(exports, …)`
getter maps or, in CommonJS modules, from assignments to `exports`; a CommonJS
module also supplies `default`. The shape comparison uses each factory's token
sequence with minified local names and required module IDs normalized away,
the export names, and the normalized shapes of the modules it requires. A
match must have a lead of 0.15 in similarity over every other candidate with
the used exports.

Run against the `v26.1001.1` → `v26.1119.1` pair, it reproduces the earlier
manual check: `91966` → `17453` (`sD`), with every other listed module and
export unchanged. In a stress check that renumbered every module in the new
build, it still matched all listed modules uniquely and correctly.

### Pin refresh — 2026-11-20

The live build had moved again by 2026-11-20 (`v26.1119.1`, `APP_SHA`
`9947bd5f`). The application chunk was now `7e1d1d3889f47778.9627.js` and the
runtime mapped 8204 to `836465d169ab61b6.8204.bundle.js`. Framework and 9328 were
unchanged from 2026-11-19. Tachiai now pins those four chunks. The previous
pins still resolved, so this is a planned move, not a repair.

The closure was re-checked statically against this build in the same way
(Acorn parse, no provider code executed). The roots and exports were taken from
`native-bootstrap.js` and `metadata-runtime.js`.

- Every module ID and export the bootstraps use exists in the new chunks.
  The only exception is again `91966`, now `17453` with the same `sD` export.
- The license-helper closure (14405 plus crypto-js 27594, 37 modules) is
  identical to the previous pins after identifier renaming.
- The only new unresolved reference, `34269`, is the renumbered `20054`. Both
  are required by module 23980 and defined outside the four chunks, so nothing
  new is unresolved.
- The bootstrap's mirrored application version moved from `v26.1001.1` to
  `v26.1119.1`, matching the pinned build's own media-token and client-info
  value.

The web diagnostics in `apps/web/scripts` moved in step. Their safety test
requires the diagnostic pins to be the reviewed Android assets. The same static
check covered the guest, source, episode-source and region helpers: every
module ID and export they use exists in the new chunks. Their mirrored
application version moved to `v26.1119.1` too. No web diagnostic was run
against the provider.

#### Emulator observation — 2026-11-20

The setup was:

- `tachiai-dev`, an Android 16 x86_64 emulator with WebView 133.0.6943.137;
- the ABEMA route through a WireGuard Tokyo exit;
- the saved ABEMA account (account mode) for playback.

Emulator results do not establish physical-device DRM or decode behaviour.

| Case | Result |
| --- | --- |
| Live News channel, first start after install | `cache=DOWNLOADED_VERIFIED support=DOWNLOADED_VERIFIED legacy=DOWNLOADED_VERIFIED utilities=DOWNLOADED_VERIFIED`, `helper=READY` (272 modules, last 78307), keys loaded, video frames advancing |
| Series catalog operation (大相撲 collection episodes) | Guest catalog runtime listed episodes |
| Schedule and channel-program catalog operations | Listed broadcast slots |
| Replay (11月場所 13日目 highlight) | `cache=CACHE_HIT …` on every later start, `helper=READY`, keys loaded, video frame |
| Broadcast slot | Not established |
| Modern channel context | Not run |

On the broadcast slots:

- Four News and anime slots were refused by the provider's own slot flags, at
  `SLOT_FREE` (two) or `SLOT_WINDOW` (two). No bundle module runs before those
  checks.
- One of them was also refused at `SLOT_WINDOW` by the build with the previous
  pins, so the refusals are not a regression.

Within one viewer process, transient route failures also occurred (media
token `FETCH_REJECTED_BEFORE_HTTP`, account acquire failure). They cleared
after the app restarted, and they are independent of the bundles.

### Pin refresh — 2026-12-19

ABEMA's web app moved from `v26.1126.0` to `v26.1210.0`, and all six pinned
files are new ([#1683](https://github.com/altendky/tachiai/issues/1683)). The
previous files still resolved on 2026-12-14, and the daily drift check still
reported `v26.1210.0` on 2026-12-19. The comparison executed no provider code.

- `scripts/abema-bundle-refresh.py` found all 33 listed modules: 19 keep their
  number and 14 moved. Module numbers elsewhere on this page are those of the
  build each section names. The moved ones are 87 → 69823, 14405 → 40557,
  17046 → 55902, 18278 → 55886, 29067 → 88099, 32025 → 16385, 43306 → 85682,
  45808 → 31496, 47994 → 40162, 58482 → 51695, 65364 → 53580, 73418 → 96482,
  75284 → 18876 and 89206 → 80126.
- Of the 455 modules they depend on, 18 differ in content. The license helper,
  the guest DTOs, the stream filter, the media URL builder and the playback
  resource format are identical after renaming.
- Stream selection can now take a preferred advertising mode. Tachiai passes
  none, so it selects as before.
- The debug opaque broker and `scripts/abema-helper-runtime.cjs` are not bound
  to the manifest and keep their own module IDs.
- On 2026-12-14, `npm run test:abema:app` and `npm run test:provider:frame`
  passed with the same new files, offline and with owned answers. No emulator
  or device has run them against ABEMA yet.

### Drift check

`scripts/abema-bundle-drift.py` compares ABEMA's live public bundles with the
pins. It runs locally whenever someone asks for it, including an agent asked
to check for drift, and daily in GitHub Actions through a route. It reads the
public `https://abema.tv/` page, the rspack runtime the page names
(`<hash>.app.js`) and the chunks the pins need. It sends no cookies or
credentials and uses a generic user agent. Every read has a timeout and a size
limit.

- **Entry chunks** are the page's `/assets/compat/<hash>.<label>.js` script
  tags.
- **Async chunks** come from the runtime's file map, which gives
  `<hash>.<name or id>.bundle.js`.
- **Roles** are matched by the label in the pinned file name, such as
  `framework`, `youboralib`, `abema-dashjs`, `9328` or `8204.bundle`.
- **The application chunk** is renumbered by most builds. It is matched as the
  one numeric entry chunk that holds the web build configuration
  (`APP_VERSION`). That value is also the live `appVersion`.
- **Verification:** each located file must start with a chunk registration. The
  check compares its chunk id, size and SHA-256 with the manifest.

The check never changes code, so a refresh is still a reviewed pull request.

#### Running it locally

```sh
uv run scripts/abema-bundle-drift.py
```

It prints the comparison and exits with the result:

| Exit | Result | Meaning |
| --- | --- | --- |
| 0 | `match` | Every pinned role and the web `appVersion` match. |
| 1 | `drift` | Something differs. The report lists the old and new file names, chunks, sizes and hashes, and the live identities of the changed roles. |
| 3 | `unreadable` | The page, runtime or a chunk has a shape the check does not recognise, so it compared nothing. It reports this instead of guessing. |
| 4 | none | A read or the route failed. Nothing is concluded. |
| 2 | none | Usage error, such as an unsupported route URL. |

When the page names no `<hash>.app.js`, the unreadable reason lists the page
title, the `/assets/compat/` labels it found and the directories of its other
scripts. This tells an error or variant page from a new layout. ABEMA serves
some networks, including GitHub-hosted runners, an error page titled
`エラー | ABEMA`. A residential connection gets the normal page. On an error
page, run the check again through a route.

#### Routes

Every request can go through one route instead of the system network. The
report names the route without its credentials, and errors never echo them.

- `--proxy http://host:port` uses an HTTP CONNECT proxy and
  `--proxy socks5h://host:port` a SOCKS5 proxy that resolves `abema.tv` itself.
  Either may carry percent-encoded `user:password@`. Put the URL in
  `ABEMA_BUNDLE_DRIFT_PROXY` instead of the command line to keep the
  credentials out of the process list and shell history. Plain `socks5://` is
  refused, since it would resolve names outside the route. The route can be any
  local proxy whose traffic leaves through Japan or a residential network, such
  as a VPN client's proxy-sharing feature or a Windscribe or other WireGuard
  tunnel behind a local proxy.
- `--wireguard-file path/to/route.conf` runs the repository's
  `route-sidecar`, the desktop app's route process, with a standard WireGuard
  configuration: one `[Interface]` and one `[Peer]`. It is a userspace
  WireGuard peer behind an authenticated loopback CONNECT proxy that admits
  only `abema.tv`. It needs no TUN device, root or default-route change. The
  shared model admits and parses the configuration (#1499) through
  `apps/web/scripts/route-transport.cjs`, which needs Node.js and the module
  `bash scripts/build-web-core.sh` builds. The parsed values and fresh proxy
  credentials reach the sidecar only over its stdin. Its stderr is discarded
  and the sidecar stops when the check ends.
  Build it once with
  `npm run build:sidecar --prefix apps/desktop`, which writes
  `apps/desktop/build/route-sidecar` (the default), or with
  `go build -trimpath -mod=readonly -o <directory>/ ./cmd/route-sidecar` in
  `apps/android/routebridge` and pass `--route-sidecar`.

Do not use the same WireGuard peer on another device at the same time: its
endpoint can roam between clients. Give the check a configuration of its own.

The desktop app's own ABEMA route cannot be borrowed by the check. Its
`route-dispatcher` and `route-sidecar` processes use fresh random credentials
held only by the app's main process, and saved routes stay encrypted in its
profile. `--wireguard-file` runs the same sidecar binary instead, so the
WireGuard configuration file imported into the app can be used directly.

#### Scheduled run

`.github/workflows/abema-bundle-drift.yml` runs the check daily and on manual
dispatch, through the WireGuard route in the repository secret
`ABEMA_ROUTE_WIREGUARD_CONF`. The secret holds the text of one WireGuard
configuration whose exit ABEMA accepts. Set it under **Settings → Secrets and
variables → Actions**. The workflow builds `route-sidecar` with the pinned Go
and writes the secret to a `0600` temporary file that the step removes. It
then runs the check with `--repo` and `--wireguard-file`. The configuration is
never printed or uploaded. Without the secret, in forks and in other
repositories, the job adds a notice and skips without reading ABEMA or
touching issues. The workflow has no pull request trigger, so no pull request
can reach the secret.

With `--repo`, a drift opens one issue labelled `agent` and `enhancement`, or
updates the open one, which it finds by a marker in the issue body. When the
pins match again, the open issue gets a short note. An unreadable result raises
a separate issue, "could not read the bundle map", labelled `agent` and `bug`.
Reported results exit 0. A failed read or route fails the run and changes no
issue. Without `--repo` the check never reads or writes GitHub.

The first local run, on 2026-11-30, found that the live build had moved to
`v26.1126.0`. All five web bundles had new names: the application chunk was
now `5031` and the other chunk ids were unchanged. Only the youboralib
`csai-support` pin still matched. The pins still resolved. Replaying the same
mapping over the pinned `v26.1119.1` bytes reported a match for every role.

## Speed-up opportunities

These are ranked by expected impact. All are proposals, none implemented.
Items marked *policy* change a deliberate boundary and need an explicit user
decision first.

1. **Instrument the remaining phases first.** Closed logcat markers already
   bracket the worker start, account lease and bundle reads
   (`startup=WORKER_BEGIN` … `startup=BUNDLES_READY`), and helper state changes
   are logged as the 100 ms poll observes them. Inside the WebView, `metadata()`
   reports only the current phase. Closed per-phase markers for guest login,
   media token, region, metadata, gateway, READY, license and first frame
   would show where the remaining startup time goes before anything is
   optimized.
2. **Run independent requests concurrently in the app-owned orchestration.**
   - The region page does not depend on the bearer token. On slot and
     modern-channel paths it can start immediately, in parallel with guest
     login and the media token. Measured TTFB was 1–2.3 s, so this is
     potentially the largest single saving.
   - The media token, program metadata and slot metadata need only the bearer
     token. They can run concurrently, saving one or two round trips.
   - Kotlin can read and hash the four cached chunks concurrently with the
     account-acquire IPC instead of afterwards, and can start creating the
     WebView/renderer before the bytes are ready. Implemented for
     saved-account playback by #603; see
     [Startup overlap](#startup-overlap-603-2026-11-21).
3. **Shorten the READY hand-off.** The fixed 100 ms `status()` polling adds
   0–100 ms per transition. A tighter poll keeps the existing no-bridge
   boundary; a JavaScript interface or message port would not.
4. **Reduce parse work.** Two options:
   - Serve only the reached factories. These are byte-identical slices of the
     verified chunk; offsets are fixed per pinned SHA-256, so an offset table
     can accompany each pin. Saves about two thirds of top-level compile.
   - Get V8 code-cache reuse. Intercepted `no-store` responses cannot use the
     WebView HTTP/code cache.
   Expected gain is tens to low hundreds of milliseconds. It is worthwhile only
   if instrumentation shows compile on the critical path.
5. *Policy:* **Share a guest identity across short-lived catalog operations.**
   Each catalog operation (Schedule, Series, Slot, Search) currently starts an
   isolated process and WebView, parses 2.33 MB and creates a fresh provider
   guest, all to mint one bearer token. Fresh-guest-per-operation is
   deliberate, so this is a scope decision, not a bug.

## Native implementation assessment

| Component | Size of logic | Native port feasibility | Boundary status |
| --- | --- | --- | --- |
| Endpoint constants, DTOs, enums | trivial | Straightforward | Current design keeps provider protocol in unchanged modules; porting is a design change, not a forbidden one |
| URL/query builders (`createMediaURL`, `getManifestQuery`, `LicenseURLBuilder`, legacy selector `tw`) | a few hundred lines | Straightforward; `tw` depends on UA/capability inputs | Same as above |
| Stream filter, comparator, playback-resource JSON | ≈ 40 KB with protobuf-JSON DTO | Moderate (DTO port) | Same as above |
| Region parse, device-type lookup, channel list | small | Already partly in owned JS | Same as above |
| Application-key secret (2833) | ≈ 1 KB plus a static secret | Technically trivial | *Policy:* copying a provider algorithm and embedding its secret; needs explicit user approval. No performance benefit (milliseconds in JS) |
| License helper (14405 + crypto-js) | 119 KB opaque | — | **Not permitted:** “copy helper algorithms” is prohibited. It must stay unchanged provider code |

A native rewrite does not remove the need for a JavaScript engine, because the
helper must stay unchanged provider code. The helper closure has no DOM
dependency, though, so a non-WebView isolate is a candidate host:
[`androidx.javascriptengine`](https://developer.android.com/develop/ui/views/layout/webapps/jsengine).
It offers out-of-process V8 without a WebView, `provideNamedData` for
ArrayBuffers, and promise returns. Whether its isolate exposes the globals the
helper or crypto-js might touch is undocumented and must be verified on device.
Feature support also depends on the installed WebView. The resulting
architecture would be:

- Kotlin does all networking, with the existing route, TLS and policy controls.
- An isolate runs only the unchanged helper closure; if the policy item above
  is approved, it could also run 2833.

This removes the WebView renderer and the 2.33 MB parse. It does **not** address
the network chain, which existing evidence says dominates.

### Widevine as a helper-free path (2026-11-21)

The provider's own code supports Widevine in two places:

- **On-demand.** `WebStreamFilter` → `getDrms` admits `widevine`;
  `WebManifestComparator` ranks it first; `createConfiguration` builds
  `{license}/widevine`.
- **Live channels.** The legacy channel selector (`21470.tw`) asks
  `detectDrmKeySystem` (module 1955). That function probes
  `requestMediaKeySystemAccess` for Widevine, PlayReady and Clear Key, in that
  order of preference. For a DRM-protected channel on the DASH path, it
  requests the playlist with `enc=wv` (`pr` for PlayReady). The license table
  (`78307.rC`) maps the key systems to `/widevine`, `/playready` and
  `/abematv-dash`. On a Widevine-capable browser, the provider's own web player
  therefore uses Widevine for protected live channels. Tachiai's WebView does
  not expose Widevine to that probe, so the same selector falls back to Clear
  Key.

[#573](https://github.com/altendky/tachiai/issues/573) checked what the
provider actually offers.

**On-demand offers.** An investigation-only build recorded, before any
filtering, a closed category for every stream the unchanged
`PlaybackResourceGateway` returned: technology, DRM name, raw-key flag and the
provider filter's verdict. No URL, token or identifier was recorded. Five free
items (an ABEMA original drama, a Korean drama, an anime, and two sumo replays)
all returned the same list:

| Stream | DRM | Provider filter |
| --- | --- | --- |
| DASH | custom | admits (Tachiai plays this) |
| HLS | custom | refuses |
| HLS, raw key | custom | refuses |

- The sumo replay was observed on the NVIDIA SHIELD (Android 11, WebView
  157.0.8103.50); the others on `tachiai-dev`. All used the Windscribe Tokyo
  route and the saved ABEMA account. Each played to a video frame.
- **No on-demand item offered Widevine, PlayReady or FairPlay.** The stream
  list is an unauthenticated GET per ARIN with no client or device parameters,
  so it does not vary by client.
- This explains the earlier Pixel WebView traces: Widevine capability probes
  were accepted, but only custom-DRM streams were on offer.
- Paid items could not be surveyed. A premium anime episode and a film
  stopped at the bootstrap's free/terms gates (`REPLAY_FREE`,
  `REPLAY_TERMS`), which come before the stream list.

**Live channels.**

- `playbackResources` refuses every channel ID tried ("Specified ARIN is not
  supported"), so channels have no stream list. They use the legacy selector
  above.
- Only 4 of the 62 public channels are DRM-protected: `disney`,
  `anime-special-3`, `anime-special-4` and `drama-3`. All are Japan-only.
  Tachiai refuses DRM channels today (`CHANNEL_DRM_REFUSED`) and plays only
  `enc=clear` channels.
- An experiment build changed only what the provider's selector would change
  with Widevine detected: it admitted those four channels, requested
  `enc=wv`, licensed `/widevine` with an opaque pass-through, and used a
  Widevine `MediaDrm` on the SHIELD. **All four stopped at
  `CHANNEL_UNAVAILABLE`**: the channel list says they are not open for viewing
  for this account at about 02:30 JST.
- The free `abema-anime` channel was also refused as not open at that hour,
  so this may be time of day rather than entitlement. It was not bypassed:
  that would play content the provider has not opened to the account.
- No Widevine license exchange happened, so acceptance, decoding, security
  level, HDCP limits and renewal remain unmeasured. The experiment build was
  discarded.

**Recommendation: park, with a defined retest.** On-demand content offers no
Widevine to this client. Protected live channels are the only Widevine path,
and they could not be opened. Retest the four DRM channels during a JST
daytime or event window, or with an account that can open them. If one opens,
run the same bounded experiment. Requesting another client's resources
remains out of scope.

### Startup comparison on the SHIELD (2026-11-21)

These are the existing `TachiaiCachedAbema` markers, Tokyo route, saved
account.

| Phase | Live News (WebView today) | Replay (WebView today) |
| --- | --- | --- |
| Account check and route setup | 7.1 s | 6.7 s |
| Bundles (cache hit) | 0.1 s | 0.1 s |
| WebView start → helper `WAITING_SESSION` | 3.5 s | 2.8 s |
| Media token → `WAITING_SOURCE` | 3.1 s | 2.8 s |
| Content/source → `READY` | 2.0 s | 3.4 s |
| Manifest + buffering → license request | 2.5 s | 3.4 s |
| License exchange | 4.0 s | 3.1 s |
| First video frame | 0.5 s | 0.35 s |
| **Total** | **23.0 s** | **22.8 s** |

How the three hosting options compare for live News:

| Option | Status | Start to first frame |
| --- | --- | --- |
| Existing WebView host | Measured | 23.0 s |
| Helper outside the WebView (isolate) | Projected, not run end to end | ≈ 21–22.5 s |
| Widevine for DRM channels | Not measurable; no DRM channel was open | Expected ≈ the same as today |

- **Isolate projection.** The 3.5 s WebView step becomes about 1.2 s with a
  cold sandbox or about 0.35 s with a warm one (measured below). The other
  phases are network round trips and stay the same if Kotlin or the isolate
  performs them.
- **Widevine expectation.** It still needs the guest/account, token and
  channel steps. Its license exchange is still a network round trip, and
  only the helper processing (milliseconds) disappears.
- **Other observations.**
  - The single largest phase on both paths is the account check and route
    setup, about 7 s before any provider work begins. That is a bigger target
    than the WebView.
  - The live license exchange took 4.0 s, against 3.1 s for the replay.

### Startup overlap (#603, 2026-11-21)

For saved-account playback, Kotlin now prepares the bundles and loads the
bootstrap page while the account check runs. The bootstrap loads its
modules, reports `WAITING_ACCOUNT` and waits. The account result, or
`GUEST`, reaches that run's host once through `account()` on its existing
owned object. Diagnostic channel modes still pass the account at start. New
markers: `startup=HOST_BEGIN`, `startup=HOST_READY`,
`startup=ACCOUNT_OFFERED` and `startup=ACCOUNT_DELIVERED`.

A continuous slot's page is the exception (#1816): its content security
policy names ABEMA's modern channel context only with the account, and a
page's policy is fixed when it opens. Its bundles still prepare beside the
account check, but the page opens only once the account or `GUEST` is
decided, marked `startup=PAGE_AWAITS_ACCOUNT` when the host was ready first.
Before this, the host was ready first (as measured below), so an account's
airing slot opened with the guest policy.

Measured on the SHIELD in one session, alternating builds, each a cold app
start, timed from the feed's `PREPARING` event:

| Start | Build | Account acquired | Account → helper `READY` | First frame |
| --- | --- | --- | --- | --- |
| Live News | `main` (5 runs) | 5.8–6.3 s | 6.1–9.2 s (typically ≈ 6.5 s) | 16.7–22.0 s, median ≈ 18.1 s |
| Live News | overlap (4 runs) | 6.4–7.1 s | 4.9–5.0 s | 17.2–18.2 s, median ≈ 17.5 s |
| Sumo highlight episode | `main` (3 runs) | 5.7–6.1 s | 7.0–8.3 s | 18.7–20.5 s, median ≈ 20.0 s |
| Sumo highlight episode | overlap (4 runs) | 6.3–6.5 s | 6.1–6.3 s | 18.7–19.5 s, median ≈ 19.2 s |

- The host is ready 0.8–1.8 s after the feed starts (3.4 s once), well
  before the account. About 1.2–1.5 s of host start no longer follows the
  account.
- The account step itself became about 0.5 s slower while the host started
  beside it. The likely cause is contention on the SHIELD (the WebView
  renderer starts at the same time); this is not measured directly.
- The net first-frame saving is therefore about 0.5–1 s, less than the
  3–4 s projected in #603.
- The earlier comparison above (23.0 s and 22.8 s) is from a different time
  of day; `main` measured 16.7–22.0 s in this session.

### Isolate host feasibility (2026-11-21)

The opt-in `AbemaHelperIsolateDeviceTest`
(`-e tachiaiAbemaHelperIsolate true`, optional `-e tachiaiAbemaIsolateHoldMs`)
hosts the unchanged, SHA-pinned application chunk in an
`androidx.javascriptengine` isolate and initializes only the helper closure,
exactly as `AbemaCachedHelperActivity` does in a WebView.

- It needs no identity, account, route, challenge or license response.
- The helper is called once, with synthetic bytes only, to see which error
  class it raises.
- Only closed categories and timings are logged, under `TachiaiAbemaIsolate`.

| | tachiai-dev emulator | SHIELD |
| --- | --- | --- |
| Device | Android 16, x86_64 | Android 11, arm64, WebView 157.0.8103.50 |
| `JavaScriptSandbox.isSupported()` | yes | yes |
| Features | all seven checked¹ | all seven checked¹ |
| Sandbox connect (cold) | 34 ms | 837 ms |
| Isolate create | 2 ms | 5 ms |
| Chunk transfer + evaluate | 131 + 32 ms | 210 + 104 ms |
| Helper init | 9 ms | 32 ms |
| Closure | 37 modules, callable | 37 modules, callable |
| Synthetic call | plain `Error` | plain `Error` |
| Sandbox process PSS | ≈36 MB | ≈68 MB |

¹ Isolate termination, promise return, provide/consume ArrayBuffer, WASM
compilation, max heap size, evaluate without transaction limit, console
messaging.

- The synthetic call raised a plain `Error`, not a `ReferenceError` or
  `TypeError`. That suggests the helper refused the fake input rather than
  missing a browser global, but only a real exchange can prove it.
- **WebView comparison, same SHIELD, same chunk and closure.**
  `AbemaCachedHelperActivity` took about 1.34 s from bundle ready to
  `INTERFACE_READY`. Its processes used about 366 MB PSS: 268 MB in the helper
  process and 98 MB in the renderer.
- **Isolate comparison.** The isolate took about 1.18 s cold, of which 0.84 s
  is starting the sandbox process, or about 0.35 s once the sandbox runs. It
  used about 68 MB.
- **Not done: one real opaque exchange in the isolate.** Kotlin would perform
  the guest, token, gateway and license requests, then hand the license
  response to the isolate helper in the same session. That needs a new owned
  request pipeline and a review of the opaque-exchange boundary for this host.
  It is the next experiment if this path is pursued.

**Recommendation: pursue, as a scoped follow-up.** The helper initializes in an
isolate on both devices, faster from cold and with about a fifth of the
memory. The remaining blocker is design work: owned Kotlin networking for the
non-helper steps, plus a real exchange to confirm the helper output.

### Isolate helper exchange (#598 stage 1, 2026-11-21)

The first real opaque exchange through the isolate now works, as an opt-in
for development builds:

```sh
adb shell run-as net.fstab.tachiai touch no_backup/abema-isolate-helper
```

Removing the file restores the WebView helper. Ordinary builds ignore it.

- **What moves.** The page still performs every request. With the switch on,
  `begin()` posts the challenge as before. It then returns the opaque license
  response and the helper's identity argument instead of running the helper.
  Kotlin hands both to an `androidx.javascriptengine` isolate, which holds the
  same pinned application chunk and runs the unchanged helper once. The same
  owned Clear Key normalization then runs in the isolate, and the JWK goes to
  the same fresh CDM.
- **Isolate boundary.** The owned scripts are `abema/isolate-setup.js`,
  `isolate-loader.js` and `isolate-exchange.js`.
  - Setup removes the sandbox's `android` host object, and refuses to continue
    if it cannot.
  - Provider code gets plain data in and returns plain data. It gets no fetch,
    callbacks, timers or host objects.
  - The exchange uses no web APIs (no `atob` or `TextDecoder`). A helper that
    needed a missing global would report `HELPER_REFERENCE_ERROR`; none was
    needed.
- **Closed markers** (`TachiaiCachedAbema`): `isolate=CONNECTED`, `READY`,
  `EXCHANGED` and `FAILED` with a stage and category.

Results:

| | tachiai-dev emulator | SHIELD |
| --- | --- | --- |
| Live News | plays, keys load, video advances | plays, keys load, video advances |
| Sumo highlight episode (replay) | plays and advances | plays and advances |
| Sandbox connect | 67 ms | 210–326 ms |
| Isolate ready (connect + chunk + helper init) | 323–382 ms | 0.82–0.92 s |
| Helper exchange in the isolate | 10–14 ms | 31–57 ms |
| Sandbox process PSS during playback | — | ≈77–95 MB |

- **Start time is unchanged at this stage.** In the same session, with the
  same build and only the switch changed, first frame was within network
  variance:
  - WebView helper: 19.3 s and 28.2 s;
  - isolate helper: 20.2 s, 29.0 s and 30.1 s.

  The route was slow that evening, with media token, source and license
  round trips of 3–5 s each.
- **The isolate's own cost is the helper exchange,** 31–57 ms on the SHIELD.
  The license step (request to keys) took 3.0–5.0 s with the WebView helper
  and 3.4–5.5 s with the isolate.
- **Memory is not reduced yet.** The WebView page and renderer still run for
  the requests, so the sandbox process adds about 80–95 MB. The saving
  depends on stage 2 removing the WebView.
- Slot playback through the isolate has not been run on a device.

Next (stage 2): Kotlin performs the remaining requests, and the isolate
supplies only the pure provider computations, so playback no longer needs
the WebView.

### Native port inventory (2026-11-21)

The table under "Native implementation assessment" above still holds. Porting
the endpoint constants, URL/query builders, stream filter/comparator and
playback-resource DTOs is technically straightforward. The costs:

- **Maintenance.** Each pin refresh would become protocol tracking: module IDs
  move every build, and DTO or field changes would need review, instead of
  re-pinning unchanged code.
- **Design.** It reverses the current "unchanged provider code" design and
  needs an explicit decision.
- **Guest app-key derivation (2833)** stays out of scope without explicit
  approval.

**Recommendation: park.** It adds maintenance without removing the JavaScript
engine, which the unchanged helper still needs.

## Reproduction

The analysis scripts parse chunks with Acorn and never execute provider code.
They cover module-graph extraction, closure computation, per-module
pretty-printing, alpha-normalized cross-build diff, free-global listing and
compile-only timing. They were kept outside the repository in a session scratch
directory. No provider code or derived module source is stored in this
repository. The one committed tool, `scripts/abema-bundle-refresh.py` (see
[Refresh procedure](#refresh-procedure)), reads registrations, module IDs,
export names and normalized token shapes only. Its tests use small synthetic
chunks.
