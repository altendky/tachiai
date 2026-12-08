# Core route ownership engine

This is the design for phase 3's **route ownership** engine in
[#991](https://github.com/altendky/tachiai/issues/991): one pure, synchronous
Rust state machine that decides which configured route each provider operation
uses, and that Android, desktop and the plain web build drive through their
bindings. It covers the startup walk, admission and fail-closed bindings,
playback holds, automatic route recovery
([#271](https://github.com/altendky/tachiai/issues/271)) and the routing
granularity flag. It supersedes the hand-written hold in
[PR #980](https://github.com/altendky/tachiai/pull/980) and finishes the route
parts of [#971](https://github.com/altendky/tachiai/issues/971) and
[#970](https://github.com/altendky/tachiai/issues/970).

The engine is implemented in the core, and the web and desktop apps run it
([route engine on web and desktop](implementation-differences.md#route-engine-on-web-and-desktop));
Android's adapter is in progress. The rules are Android's, ported exactly, as
principle 8 of #991 requires, except where the
[decisions of 2026-12-03](#decisions-2026-12-03) change them: configuration
changes during playback, desktop's walk, grouping of shared routes and route
kinds a build cannot run. Moving logic into the core changes no approval rule: a
visible difference still needs the user's approval
([common UX](../../../AGENTS.md#common-ux-across-implementations)).

## Citations

Line numbers refer to `035883f5ef7673bfb33792052a780d23b3e27875` (`main` when
this was written), and to PR #980's head `e9c5284d64c62a4c9fb2aba09bf7fc705b2330cd`
for that PR. Paths are abbreviated:

| Prefix | Path |
| --- | --- |
| `net/` | `apps/android/app/src/main/kotlin/net/fstab/tachiai/platform/network/` |
| `pres/` | `apps/android/app/src/main/kotlin/net/fstab/tachiai/presentation/` |
| `act/` | `apps/android/app/src/main/kotlin/net/fstab/tachiai/feature/presentation/` |
| `desk/` | `apps/desktop/src/` |
| `web/` | `apps/web/src/` |

## Scope

The engine owns decisions and their data:

- the pool of configured routes for each provider instance, its proofs and the
  physical route identities;
- the startup walk over that pool and its classification of attempt results;
- route bindings for account, catalog and playback operations, and their
  fail-closed refusal when the pool changes;
- playback holds on selected routes and when they are released;
- configuration changes during playback;
- the shared-route constraint for services whose transport is process- or
  app-wide (Android's ABEMA WebView proxy, desktop's per-provider dispatcher);
- automatic route recovery during playback: trigger, group, walk, exhaustion,
  Retry and the recovery pass;
- structured notices and status values for those decisions.

Effects stay native ([principle 1](https://github.com/altendky/tachiai/issues/991)):
route processes and sessions, leases and Binder, cleanup receipts and
quarantine, store reads and their caches, provider requests, players, WebView or
Chromium proxies, timers and UI. The engine never sees a profile's private
configuration, a credential, a provider response or a URL.

The neighbouring **feed failures** engine (also #991 phase 3) owns the automatic
feed retry burst (`pres/FeedAutoRecoveryState.kt`), waiting and ended feeds. This
engine consumes its decision as an input and asks it for a route-switched first
attempt; see [feed recovery input](#feed-recovery-input).

## Current implementations

### Android

| Concern | Implementation |
| --- | --- |
| Pool, proofs, identities | `net/ProviderRoutePool.kt:75-126`: a double-read capture, then candidate proofs and physical route identities. `resolve` (57-66) never picks a later candidate without its exact proof. |
| Startup walk | `net/ProviderRouteStartup.kt:288-359` (`runReadOnly`), one scope per instance and screen, 45 s deadline (`net/AndroidProviderRouteStartup.kt:19`). |
| Holds for sign-in | `holdFirstForMutation` and `holdForMutation` (`net/ProviderRouteStartup.kt:259-286`). |
| Attempts | ABEMA account profile and email checks (`provider/abema/AbemaViewerStartup.kt:31-98`); Twitch validation (`provider/twitch/catalog/TwitchCatalogStartup.kt:51-103`). |
| Bindings | `net/ProviderRouteAdmission.kt:12-44`, used by the ABEMA account and catalog and the Twitch catalog connection. |
| Store re-reads | `net/ProviderRouteOwnerReads.kt` (revision verdicts, 30 s maximum age at line 32). |
| Viewer plan | `net/ProviderInstanceRoutePlan.kt:17-68`: one pool per distinct instance, revalidation after account readiness, ABEMA compatibility (66). |
| Playback sessions | `act/PrototypeActivity.kt:853-960`: a per-run `RouteSessionRegistry` shared by configuration key; released at 2306-2307 and 2963-2973. |
| Route recovery | `pres/FeedRouteRecovery.kt` (policy) and `act/PrototypeActivity.kt:2415-2741` (orchestration). |
| Transport | `net/RouteSession.kt`, `net/RouteEngineOwner.kt`, `net/RouteLease.kt`, `net/RouteLeaseService.kt`. |

### Desktop

`desk/route-manager.ts` runs one route per provider for the whole app
([UX-014](ux-variations.md)). The renderer reports each provider's assignment,
`'system'`, a saved route id or `'conflict'`, from the instances' **first**
routes (`web/app-route-desktop.ts:71-81`). Main starts that route's sidecar and
points the dispatcher's table at it (`desk/route-manager.ts:179-211`); "ready"
means the sidecar started, not that a provider answered. A dead sidecar fails
its provider closed until the next `assign` or `ready` (214-220, 256-271). A
deleted route fails closed (241-252). Readiness waits up to 45 s
(`READY_WAIT_MS`, 11). There is no walk, no retryable classification and no
automatic route recovery.

PR #980 adds playback holds: `hold`/`release` keyed by an owner string, at most
16 holds (`HOLD_LIMIT`), `postponed` and `moving`. While a provider is held, an
assignment change or a deletion waits; `ready` for the new route waits without
a time limit; the held route keeps carrying traffic. The renderer releases a
provider when all of that provider's feeds abort, and the whole session when
the viewer ends (`web/app-playback.ts` in PR #980).

### Plain web

The browser build has only System network. `web/app-playback.ts:87-90` accepts a
source only when its first route is `'system'` or, on desktop, a saved route the
build runs. `web/app-accounts.ts:106,124-126,152-155` hands out Twitch and ABEMA
accounts only on System network in the browser.

## Engine model

### Placement

A `routes` module in `packages/core` (`tachiai-core`), exported through
`core-ffi` (UniFFI) for Android and through `core-web` (serde plain objects) for
the web page and, as a Node build of the same wasm, for Electron main. Proofs
need SHA-256 (see [proofs](#r1-pool-proofs-and-identities)); the module adds
the `sha2` crate. That dependency is accepted: #991 phase 1 retires the core's
dependency-free rule ([D7](#d7-placement)).

### Inputs

```rust
pub enum Service { Abema, Twitch }

pub enum RouteChoice { System, Saved { route_id: String } }

/// What the platform knows about one configured route. `config` is an opaque,
/// ephemeral digest of the route's transport configuration
/// (`routeConfigurationKey`, `net/RouteProtocol.kt:83`); never the configuration.
pub enum RouteConfig { System, Key(String), Missing }

pub struct ConfiguredRoute {
    pub choice: RouteChoice,
    pub config: RouteConfig,
    /// False when this build cannot run the route's kind (desktop UX-016,
    /// every saved route on the plain web). Skipped like a missing profile (D4).
    pub runnable: bool,
    /// The user's display name; never part of a proof.
    pub name: String,
}

pub struct InstanceRoutes {
    pub instance_id: String,
    pub service: Service,
    pub routes: Vec<ConfiguredRoute>, // at most MAX_PROVIDER_ROUTES = 8
}

pub struct Settings { pub instances: Vec<InstanceRoutes> } // registry order

/// A native owner read: a fresh snapshot, "unchanged since the last snapshot
/// for this key" (Android's revision verdict), a failed read or a cancelled one.
pub enum OwnerRead { Snapshot(Settings), Unchanged, Failed, Cancelled }
```

Store reads, their double-read reconciliation (`net/ProviderRoutePool.kt:75-107`)
and revision caching (`net/ProviderRouteOwnerReads.kt`) stay native. An
inconsistent double read is reported as `OwnerRead::Failed`.

### Capabilities

```rust
pub enum Granularity { PerInstance, PerService }

pub struct ServiceRouting {
    pub granularity: Granularity,
    /// Instances of this service in one viewer must resolve to one identical
    /// route configuration (Android's process-wide ABEMA WebView proxy).
    pub shared_effective_route: bool,
}

pub struct RoutingCapabilities {
    pub abema: ServiceRouting,
    pub twitch: ServiceRouting,
}
```

| Platform | ABEMA | Twitch | Approval basis |
| --- | --- | --- | --- |
| Android | `PerInstance`, shared | `PerInstance` | Current Android behavior (`net/ProviderInstanceRoutePlan.kt:57-68`). |
| Desktop | `PerService` | `PerService` | [UX-014](ux-variations.md); see [UX-014 and the walk](#ux-014-and-the-walk). |
| Plain web | `PerInstance` | `PerInstance` | Every saved route is `runnable: false` and skipped ([D4](#d4-route-kinds-a-build-cannot-run)), so only a configured System route is ever selected. |

These are the only platform switches (#991 principle 6). The engine never
branches on a platform name.

### State

- **Settings**: the last `Settings` and, per instance, its pool.
- **Scopes**: one startup selection each (Android's `ProviderRouteStartup`),
  keyed by a caller-chosen `ScopeId`: instance, captured pool, deadline, skip
  set, phase, progress, selected candidate, `admitted`, `exhausted`, sticky
  stop.
- **Bindings**: pinned candidate proof (or none until the first read) and the
  first refusal (Android's `ProviderRouteAdmission`).
- **Service selections** (`PerService` only): one selected candidate per
  service for the whole app, its scope and an epoch.
- **Runs**: one playback run each: feeds (`FeedId`, instance, service), owner
  per instance, holds, route notices, the recovery pass, the active switch, the
  queue of pending switches and exhausted records.
- **Transports**: per route configuration key, the set of holders (runs,
  service selections, switches in progress).
- **Wake**: the earliest pending deadline.

### Events

```rust
pub enum RouteEvent {
    // Configuration
    SettingsObserved { read: OwnerRead },
    ProfileDeleted { route_id: String }, // same as a snapshot with that config Missing

    // Startup scopes
    ScopeOpened { scope: ScopeId, instance_id: String, purpose: ScopePurpose,
                  deadline_ms: Option<u64>, skip: Vec<RouteIdentity> },
    ScopeWalk { scope: ScopeId, mode: WalkMode }, // ReadOnly | HoldFirst | HoldExact(proof)
    ScopeGate { scope: ScopeId, read: OwnerRead },
    AttemptResult { scope: ScopeId, attempt: AttemptId, result: AttemptOutcome, read: OwnerRead },
    ScopeCancelled { scope: ScopeId },
    ScopeCleanupUnconfirmed { scope: ScopeId, cause: CleanupCause },
    ScopeClosed { scope: ScopeId },

    // Bindings
    BindingOpened { binding: BindingId, instance_id: String, expected: Option<Proof> },
    BindingChecked { binding: BindingId, read: OwnerRead, remain_active: bool },
    BindingClosed { binding: BindingId },

    // Playback
    PlaybackStarted { run: RunId, feeds: Vec<FeedSlot>, scopes: Vec<(String, ScopeId)>, read: OwnerRead },
    FeedReady { run: RunId, feed: FeedId },
    FeedFailed { run: RunId, feed: FeedId, failure: FeedFailureInput },
    FeedHealthy { run: RunId, feed: FeedId, sustained: bool },
    FeedStopped { run: RunId, feed: FeedId, recovery_action: bool, waiting: bool },
    UserRetry { run: RunId, feed: FeedId },
    StreamRemoved { run: RunId, feed: FeedId }, // the feed's stream left its instance's list
    PlaybackStopped { run: RunId },

    // Completions of effects
    FeedsRetired { run: RunId, switch: SwitchId, confirmed: bool },
    RouteStopped { route: RouteKey, confirmed: bool },
    RouteStarted { route: RouteKey, ok: bool },
    ScopeCleanupAdmission { instance_id: String, admission: CleanupAdmission },
    SharedRouteApplied { run: RunId, switch: Option<SwitchId>, ok: bool },

    Tick,
}

pub enum AttemptOutcome {
    Admitted,
    Rejected { reason: StartupRejection, transport: Option<TransportEvidence> },
    RequiresMutation,
}
```

Every `handle` call also carries `now_ms`, a monotonic millisecond clock. The
adapter supplies a reason and evidence for a rejection, never a `retryable`
flag: the engine computes retryability ([R3](#r3-retryable-classification)) so
that platforms cannot drift.

### Effects

```rust
pub enum RouteEffect {
    Progress { scope: ScopeId, progress: StartupProgress },
    TryRoute { scope: ScopeId, attempt: AttemptId, instance_id: String,
               candidate: CandidateRef, deadline_ms: Option<u64> },
    CancelAttempts { scope: ScopeId },              // signal leases; never waits
    ScopeResult { scope: ScopeId, result: ScopeOutcome },
    RefuseBinding { binding: BindingId, reason: RouteRefusal },
    StartRoute { route: RouteKey },                 // first holder appeared
    StopRoute { route: RouteKey },                  // last holder released
    ApplySharedRoute { run: RunId, switch: Option<SwitchId>, route: RouteKey, deadline_ms: u64 },
    RetireFeeds { run: RunId, switch: SwitchId, feeds: Vec<FeedId>, deadline_ms: u64 },
    RetireScopes { instance_ids: Vec<String> },
    AwaitScopeCleanup { instance_id: String, deadline_ms: u64 },
    ReadSettings { for_switch: SwitchId },
    RetryFeeds { run: RunId, feeds: Vec<FeedId>, kind: RetryKind }, // RouteSwitched | Manual
    FailFeeds { run: RunId, feeds: Vec<FeedId>, failure: RouteFeedFailure },
    StopViewer { run: RunId, reason: ViewerStop },  // cleanup unconfirmed, routes incompatible
    Notice { run: RunId, notice: RouteNotice },
    Diagnostic { line: RouteDiagnostic },           // closed values and ordinals only
    ScheduleWake { at_ms: u64 },
}

pub enum RouteNotice {
    Trying { from: Option<RouteName>, trying: Option<RouteName> },
    RouteChanged { route: RouteName },                           // R12
    RouteRemoved { route: RouteName, trying: RouteName },        // R12
    NowUsing { route: RouteName },
    Exhausted { routes: Vec<RouteName>, system_configured: bool },
}

pub enum RouteFeedFailure {
    Switching,
    RoutesExhausted { routes: Vec<RouteName>, system_configured: bool },
    RouteFailed { route: Option<RouteName> },
    StartupRefused { rejection: StartupRejection, route: Option<RouteName> },
    ProviderRemoved,                                             // R12, no recovery action
    StreamRemoved,                                               // R12, no recovery action
}
```

`RouteName` is `System` or the user's display name. English text comes from the
shared string catalog (#991 phase 4); the engine returns only these values.

### Queries

```rust
pub enum RouteQuery {
    Instance { scope: ScopeId },                  // the scope's selected candidate
    Service { service: Service },                 // PerService dispatchers
    Binding { binding: BindingId },
    Feed { run: RunId, feed: FeedId },            // status line and pane
}

pub enum RouteAnswer {
    Use { candidate: CandidateRef, route: RouteKey },
    Direct,                                       // System network
    Wait { reason: WaitReason },                  // Trying, Starting
    Refuse { reason: RouteRefusal },
}
```

Queries are read-only. A platform calls them at the points where it checks a
route today; for example, desktop rebuilds its dispatcher table from
`route_for(Service)` after every `handle`, and Android's account and catalog
gates call `route_for(Binding)` after each `BindingChecked`.

### Time

The engine never reads a clock. Deadlines are absolute `now_ms` values. After
each `handle`, the engine emits `ScheduleWake` with its earliest pending
deadline (or nothing); the adapter delivers `Tick` at or after that time. Late
ticks are harmless: every deadline compares against the `now_ms` it receives.
A `now_ms` lower than the previous one is treated as Android's
`FeedAutoRecoveryState` treats it (`pres/FeedAutoRecoveryState.kt:63-68`): the
pending recovery work for that run is retired, never extended.

## Rules

### R1. Pool, proofs and identities

Ported from `net/ProviderRoutePool.kt:11-126`, byte for byte, because Kotlin
code that is not yet migrated keeps comparing proofs with the engine's:

- `choice_identity` = `"SYSTEM|"` or `"SAVED_CONNECTION|<route_id>"` (16).
- `configuration` = `"SYSTEM"`, the configuration key, or `"MISSING"` for a
  saved route whose profile is absent (95-97, 115).
- `prefix` = `"<instance_id>|ABEMA"` or `"<instance_id>|TWITCH"` (113).
- Pool proof = lowercase hex SHA-256 of
  `"provider-route-pool-v1|" + prefix + "|" + join(";", choice_identity + "|" + configuration)` (114-116).
- Candidate proof = SHA-256 of
  `"provider-route-candidate-v1|" + pool_proof + "|" + choice_identity + "|" + configuration` (122).
- Route identity = SHA-256 of
  `"provider-route-cleanup-v1|" + prefix + "|" + configuration` (123). It
  survives reordering, edits elsewhere in the pool and aliases (two saved routes
  with one configuration), but differs per instance.
- A candidate is **available** when it is System or its profile exists (121).
  The engine adds `runnable` to availability, so a route of a kind the build
  cannot run is skipped like a missing profile
  ([D4](#d4-route-kinds-a-build-cannot-run)); Android always passes `true`.
- Display names are not in any proof (`ProviderRoutePoolTest.displayNamesDoNotRevokeOwnership…`).
- `resolve(None)` is the first candidate, failing `ChoiceRequired` on an empty
  pool; `resolve(Some(proof))` is the exact candidate or `OwnerMismatch`; an
  unavailable result fails `ProfileMissing` (57-66).

**Group key** = the service and the configuration, without the instance
([D3](#d3-group-shared-routes)). Recovery groups ([R8](#r8-group-and-eligibility)),
recovery passes and the multi-instance walk ([R9](#r9-recovery-pass-and-walk-order))
compare group keys, so feeds of different instances on the same saved route, or
on System network, switch together. A switch's skip set for an instance is that
instance's identities whose group key is in the pass. Proofs and identities keep
the instance, unchanged, for cleanup and for parity with Kotlin.

`RouteKey` (the transport sharing key) is the configuration (`"SYSTEM"` or the
key), not the identity: Android's registry shares one session per
configuration key across instances (`act/PrototypeActivity.kt:2521-2523,2606-2614`).

### R2. Startup walk

Ported from `net/ProviderRouteStartup.kt:288-359`.

1. On `ScopeWalk { ReadOnly }`, the candidate list is the pool deduplicated by
   route identity in configured order (296). Without a selection, candidates
   whose identity is in the scope's skip set are removed (297); `skipped` records
   whether any were (299). With a selection, the list is only the selected
   candidate (298).
2. The walk starts with `last = ChoiceRequired` (300).
3. For each candidate, after a passing gate:
   - an unavailable candidate sets `last = ConfigurationUnavailable` and is
     passed over without progress (303);
   - otherwise the engine emits `Progress { Trying, ordinal, count, name }`,
     where `ordinal` is the candidate's 1-based position in the **full** pool and
     `count` is the full pool size (305, 121), then `TryRoute` with the scope
     deadline, or with no deadline once a route is selected (309).
4. `AttemptResult`:
   - `Admitted`: the scope selects the candidate, sets `admitted`, emits
     `Progress { Selected }` and `ScopeResult::Ready` (331-336).
   - `RequiresMutation`: the scope selects the candidate without admitting it,
     emits `Progress { HeldForMutation }` and `ScopeResult::HeldForMutation`
     (337-342). A later candidate can be held this way.
   - `Rejected`: `last` = the rejection. With a selection, or when it is not
     retryable ([R3](#r3-retryable-classification)), the scope stops with it
     (343-346). Otherwise the walk continues.
5. If the walk ends without a stop, the scope is **exhausted** when candidates
   remained and `last` is retryable, or when no candidates remained because of
   the skip set (349-353). It then stops with `last`.
6. A thrown attempt is the adapter's to map: Android maps any exception to
   `Transport` with the exception's evidence (316-319).
7. `attempted route` for failure text = the candidate at `ordinal - 1`, or the
   first configured candidate when none was tried (23-24).

Gates: before each candidate, after `Trying` and after each attempt, Android
re-checks the scope (`current()`, 202-218). The engine requires a `ScopeGate`
read at those points; the adapter sends its owner read with `AttemptResult` and
with a `ScopeGate` before the engine emits the next `TryRoute`. A gate stops the
scope with `Revoked` when the read's pool differs from the captured pool or the
read fails (214), and with `Deadline` when no route is selected and
`now_ms >= deadline` (209). A cancelled read is not evidence of a change.

Stops are sticky. The first stop wins, except that `CleanupUnconfirmed` always
replaces it (153-165). A deadline never stops a scope that has a selection
(155). Every stop emits `CancelAttempts` (164). Phases map from the stop:
`Cancelled`, `Expired` (`Deadline`), `Revoked`, `CleanupUnconfirmed`, otherwise
`Failed` (140-146). `exhausted` is reported with the terminal progress.

Holds without a provider read (`WalkMode::HoldFirst` and `HoldExact`) follow
259-286: `HoldFirst` holds the selected candidate or, failing that, the first
configured candidate even if unavailable; an empty pool stops with
`ChoiceRequired`. `HoldExact(proof)` revokes when a different candidate is
already selected, stops with `ConfigurationUnavailable` when the candidate's
profile is missing and with `Revoked` for any other resolve failure.

Scope deadline: Android sets 45 s from scope creation
(`net/AndroidProviderRouteStartup.kt:19`). Before a startup for an instance,
the adapter must also pass `ProviderStartupScopeCleanup.awaitReady` with its own
45 s limit (`act/PrototypeActivity.kt:674`); that gate stays native.

### R3. Retryable classification

Ported from `net/ProviderRouteStartup.kt:26-30` and
`net/ProviderTransportFailure.kt:33-46`:

```rust
pub struct TransportEvidence {
    pub failure: TransportFailure,  // Dns | Connect | Timeout | Tls | Cancelled | Unknown
    pub phase: TransportPhase,      // Unknown | Dns | Connect | Tls | Request | Response
    pub local_cancellation: bool,
    pub age_ms: Option<u64>,        // for feed failures; None for attempt results
}

fn retryable_availability(e: &TransportEvidence) -> bool {
    !e.local_cancellation && match e.failure {
        Dns | Connect => true,
        Timeout => matches!(e.phase, Dns | Connect),
        _ => false,
    }
}

fn retryable(r: &Rejection) -> bool {
    r.reason == ConfigurationUnavailable
        || r.reason == Transport && r.transport.as_ref().is_some_and(retryable_availability)
}
```

Every other reason (`ChoiceRequired`, `Authentication`, `Entitlement`, `Drm`,
`Tls`, `Region`, `Http`, `RateLimited`, `Malformed`, `Unknown`, `Cancelled`,
`Deadline`, `Revoked`, `CleanupUnconfirmed`) is terminal. Diagnostic exception
kinds never take part (`ProviderTransportFailureTest.diagnosticDetailsNeverChange…`).

### R4. Bindings: pin and fail closed

Ported from `net/ProviderRouteAdmission.kt:12-44`. A binding is an account,
catalog or playback operation's claim on one candidate of one instance.

- `BindingOpened { expected }` pins `expected` when given. Without it, the first
  successful read pins the pool's first candidate (`resolve(None)`), never a
  later one (`ProviderRouteAdmissionTest.aStandaloneBindingPinsFirstCandidate…`).
- `BindingChecked { read, remain_active }`:
  - a read whose pool no longer resolves the pinned proof refuses with
    `PoolChanged`;
  - a failed read refuses with `ReadFailed`; a cancelled read refuses nothing;
  - a resolved proof different from the pin refuses with `OwnerChanged`;
  - `remain_active == false` makes the answer `Refuse` for this check without
    recording a refusal (foreground pause, 26-30).
- An `expected` proof that is not 64 lowercase hex digits is an error when the
  binding opens (`net/ProviderRouteAdmission.kt:16,47`). Android's
  `InvalidProof` refusal for a malformed observed proof (38) cannot occur once
  the engine computes observed proofs itself; the variant stays for
  diagnostics parity.
- The first refusal is recorded and never cleared, even if the old configuration
  returns (`…CannotReselectAfterAnObservedPoolEdit`). `RefuseBinding` is
  emitted once.

Because candidate proofs include the pool proof, any change to an instance's
ordered routes or to a referenced profile's configuration refuses every binding
on that instance; a display-name edit does not. This is the fail-closed rule
that web and desktop lack today (#991 "Known drift").

`route_for(Binding)` answers `Use` with the pinned candidate, or `Refuse`.

### R5. Shared-route constraint

Ported from `net/ProviderInstanceRoutePlan.kt:57-68` for services with
`shared_effective_route`. After every scope of a viewer has a result, the
distinct instances of that service must all have a selected candidate, and all
their configurations (`"SYSTEM"` or the key) must be equal. One instance is
always compatible. Otherwise the whole Watch stops with
`StopViewer { AbemaRoutesIncompatible }` and every scope is retired
(`act/PrototypeActivity.kt:713-718`). The check repeats when the run starts
(`act/PrototypeActivity.kt:864-873`).

`PerService` subsumes this rule: there is only one selection per service.

### R6. Playback runs and holds

Ported from `act/PrototypeActivity.kt:652-960` and 2963-2973.

- `PlaybackStarted` takes each instance's scope result. Each is revalidated
  against the run's owner read: the captured candidate must still resolve in a
  pool with the captured pool proof (`net/ProviderInstanceRoutePlan.kt:43-55`).
  An instance that fails revalidation, or whose scope can no longer continue,
  fails its feeds: `StartupRefused` when the scope stopped with a rejection,
  else `RouteFailed` with its attempted route (`act/PrototypeActivity.kt:931-936`).
  A scope that stopped after starting makes the viewer stop
  (`ViewerStop::ProviderConnectionStopped`, 900-911).
- The run then **holds** each selected candidate. The run is a holder of each
  distinct `RouteKey`; the first holder of a key emits `StartRoute`. With
  `shared_effective_route`, the engine emits `ApplySharedRoute` before that
  service's feeds start (3 s, 938-961); a failure fails those feeds with
  `RouteFailed`.
- While held, a route is stopped only by a switch. Only automatic route
  recovery, including a configuration change ([R12](#r12-configuration-change-during-playback)),
  moves a run's feeds ([prototype UX](prototype-ux.md#automatic-route-recovery)).
- Owner-bound operations of a held run (ABEMA media requests, Twitch
  preparation and account checks) follow the run's owner: R12 re-pins them when
  the playing route is unchanged and moves them with the switch when it is not.
  This replaces Android's refusal after any pool change
  (`provider/abema/AbemaEpisodePlaybackOwnership.kt:27-40`). Nothing goes
  direct.
- `PerService`: a run holds the service selection as it holds an owner, and the
  selection follows R12. PR #980's deferral (`postponed`, and readiness for the
  new route waiting without a time limit) is not kept.
- Release: a run releases all its holds when every selected feed has failed or
  stopped, none has a recovery action, none is waiting, and no switch is active
  or pending (`act/PrototypeActivity.kt:2306-2307`), or on `PlaybackStopped`.
  Releasing the last holder of a key emits `StopRoute`. Android's whole-run
  release is kept ([D8](#d8-hold-release)). A released run's feeds name no
  route, as Android's viewer stops the run there (#1308).

### R7. Automatic route recovery: trigger

Ported from `pres/FeedRouteRecovery.kt:9-33` and `act/PrototypeActivity.kt:2267-2270,2303`.
A feed failure starts a switch only when all of these hold:

- the feed-failure decision is **exhausted** ([feed recovery input](#feed-recovery-input));
- the feed is not waiting, it can still be retried, and the viewer is not
  disposing;
- the instance's pool has more than one candidate, counting aliases and
  unavailable candidates (`configuredRouteCount`, 2415-2418);
- the failure is a route transport failure:
  - no HTTP status;
  - reason `NetworkFailed`, `PreparationFailed` or `PreparationTimeout` with no
    player failure, or `PlayerFailed` with a player failure of
    `IoUnspecified`, `IoConnectionFailed` or `IoConnectionTimeout` (Media3
    2000, 2001, 2002);
  - transport evidence aged 0 to 5000 ms whose `retryable_availability` holds;
- the failed feed's cleanup was confirmed and the run is active (2303).

A paused or held viewer never gets an exhausted decision: the feed engine
receives `allowRecovery = false` there (2249).

### R8. Group and eligibility

Ported from `pres/FeedRouteRecovery.kt:36-45` and `act/PrototypeActivity.kt:2424-2448`.

- The group is every feed of the same service on the same group key
  ([R1](#r1-pool-proofs-and-identities)) as the failed feed, whichever instance
  it belongs to ([D3](#d3-group-shared-routes)). On `PerService`, it is every
  feed of the service. On Android, ABEMA instances share one effective route
  ([R5](#r5-shared-route-constraint)), so every ABEMA feed of a run is in one
  group and their routes and status lines move together. Android today groups
  by instance (findings 1 and 2); this visible change is approved.
- Of those, a feed moves when it is the failed feed, is already queued for a
  switch, or is neither waiting nor failed except by an automatic retry that is
  pending or in progress. Other failed feeds keep their own failure and action;
  their later Retry uses the group's new route.
- The switch's instances are the failed feed's instance first, then the other
  moving feeds' instances, distinct.
- Only one switch runs at a time per run. A failure that wants a switch while
  one runs is queued (FIFO, no duplicates) and shows `Trying { from, None }`.
  When the active switch finishes, the first queued feed starts its own switch
  if it is still failed and retryable (2484-2492).

### R9. Recovery pass and walk order

Ported from `pres/FeedRouteRecovery.kt:47-71` and `act/PrototypeActivity.kt:2547-2618`.

- A recovery pass is kept per run and service. An automatic switch adds the
  failed route identity to the pass and uses the whole pass as its skip set.
- The switch's startup walk is [R2](#r2-startup-walk) from the top of the
  configured order with that skip set, on a fresh scope with a fresh deadline.
- With several instances, the walk skips any of the first instance's route
  identities that another instance does not configure; each later instance is
  then limited to the route the first one chose (2556-2559, 2571-2572).
  Android never reaches this today because its groups hold one instance
  ([finding 1](#android-findings)); with group keys it applies.
- A minute of sustained playback on any of the run's feeds of that service
  (`FeedHealthy { sustained: true }`) ends the pass (2737-2740). A later failure
  then walks from the top, skipping only its own failed route.
- `UserRetry` on an exhausted feed clears the pass and starts a manual switch
  with an empty skip set and no `from` (2451-2461).
- `PlaybackStopped` clears every pass (2907-2909).

### R10. Switch sequence

Ported from `act/PrototypeActivity.kt:2463-2709`. Each step is an effect, and the
next step waits for its completion event.

| Step | Effect | Native work | Completion | Failure |
| --- | --- | --- | --- | --- |
| 1 | `FailFeeds { Switching }` for playing members, `RetireFeeds` (deadline 20 s, 2447) | Feed engine `cancel()`; retire, confirm cleanup | `FeedsRetired` | Not confirmed by the deadline: `StopViewer { CleanupUnconfirmed }` (2499-2502) |
| 2 | `StopRoute` for the group's keys that no other feed of the run holds; `RetireScopes` | Close sessions, retire startup scopes (2515-2537) | `RouteStopped` each | Unconfirmed: `StopViewer { CleanupUnconfirmed }` (2630-2634) |
| 3 | `ReadSettings` | Owner read | `SettingsObserved` | Pool proof differs from the previous owner's: `Stopped(Revoked)` (2550-2554) |
| 4 | `AwaitScopeCleanup` per instance (45 s) | `ProviderStartupScopeCleanup.awaitReady` | `ScopeCleanupAdmission` | Unconfirmed: `StopViewer`; otherwise `Stopped(Cancelled)` (2573-2578) |
| 5 | Walk per instance ([R2](#r2-startup-walk)) with its skip set | Attempts | `AttemptResult` | First instance exhausted: `Exhausted`; any other stop: `Stopped(reason, attempted route)` (2597-2603) |
| 6 | `StartRoute` for new keys not already held | Create or share sessions | `RouteStarted` | `Stopped(Unknown)` (2615-2617) |
| 7 | `ApplySharedRoute` when the service has a shared route (3 s) | ABEMA proxy install | `SharedRouteApplied` | `Stopped(Unknown, new route)` (2648-2669) |
| 8 | `RetryFeeds { RouteSwitched }` or `{ Manual }`; `Notice::Trying { from, to }` per feed | Feed engine `routeSwitched` then retry; explicit retry for manual | — | A feed that cannot start fails with `RouteFailed { new route }` (2673-2688) |

Outcomes:

- **Ready**: the run's owners become the new candidates. Each moved feed keeps
  a pending `NowUsing` until it is ready.
- **Exhausted**: each moved feed fails with `RoutesExhausted`, naming the first
  instance's configured routes in order, distinct, with `system_configured`
  when System is among them (`pres/PrototypeFeedFailure.kt:166-186`). The run
  keeps an exhausted record so `UserRetry` can retry from the top.
- **Stopped**: each moved feed fails with `StartupRefused { rejection, route }`,
  or `RouteFailed { route }` when the reason is route-shaped
  (`pres/PrototypeFeedFailure.kt:193-220`). The mapping from rejection to the
  feed's reason belongs to the feed-failure engine.

Closed diagnostics stay as today: `routeSwitch from=<ordinal|NONE> to=<ordinal>
slots=<A,B> reason=<feed reason|RETRY>` and the exhausted or stopped variants
(2646-2647, 2693-2695). The engine emits them as `Diagnostic` values with
ordinals only, never names.

### R11. Notices and status

Ported from `pres/FeedRouteRecovery.kt:73-98`, `act/PrototypeActivity.kt:2711-2741`
and `net/AndroidProviderRouteStartup.kt:32-43`.

- Pane, during a switch: `Trying { from, trying }`, updated with each `Trying`
  progress of the first instance's walk (2579-2583).
- Notice: once a moved feed is ready, `NowUsing { route }`, once per route name
  per refresh (2730-2736).
- Status line per feed (`route_for(Feed)`): `trying X…` while trying or until a
  moved feed is ready, `switching…` before a route is named, the route's name,
  `none working` after exhaustion, else nothing.
- Startup progress for provider pages: `Waiting for route`, `Trying n of m · X`,
  `Closing route n`, `Using X`, `Using X · sign-in`, `Connection cancelled`,
  `Connection timed out`, `Routes changed · retry`,
  `Connection cleanup unconfirmed`, `All configured routes failed` (exhausted)
  or `Connection stopped`.

### R12. Configuration change during playback

User decisions of 2026-12-03 ([D1](#d1-configuration-change-during-playback)).
They replace Android's refusal of owner-bound playback operations after a pool
change ([finding 4](#android-findings)) and PR #980's hold until the feeds stop.
PR #980's hold is interim desktop behavior, replaced when desktop adopts the
engine.

```rust
pub enum ConfigurationChange { RouteEdited, RouteRemoved, ProviderRemoved, StreamRemoved }
```

On each `SettingsObserved` snapshot while a run is active, the engine compares
each of the run's owners (instance, choice and configuration of its current
route) with the new settings, and classifies the result:

| Change | Detected when | Result | Pane text (approved) | Diagnostic reason |
| --- | --- | --- | --- | --- |
| None | The instance's new pool still has a candidate with the same choice and configuration: other routes added, removed or reordered, a rename, or any other provider edit | The owner is re-pinned to that candidate; owner-bound operations continue; nothing happens to the feeds | — | — |
| `RouteEdited` | The playing route's id is still in the list, with a different configuration | Switch: try the edited route first, then walk | "The route {name} changed. Reconnecting…" | `ROUTE_EDITED` |
| `RouteRemoved` | The route was taken off the instance's list, or its profile was deleted | Switch: walk the current routes from the top | "The route {name} was removed. Trying {next}…" | `ROUTE_REMOVED` |
| `ProviderRemoved` | The instance is no longer in the registry | Fail its feeds with `ProviderRemoved`, no recovery action | "This provider was removed." | `PROVIDER_REMOVED` |
| `StreamRemoved` | The platform reports `StreamRemoved` for a feed (the engine's settings carry no stream lists) | Fail that feed with `StreamRemoved`, no recovery action | "This stream was removed." | `STREAM_REMOVED` |

The wording is the user's (2026-12-03, "Use these"). `{name}` is the playing
route's display name from the previous snapshot, and `{next}` the route being
tried.

A `RouteEdited` or `RouteRemoved` switch is for the group on that route
([R8](#r8-group-and-eligibility)) and runs as [R10](#r10-switch-sequence):

- R7's conditions do not apply: it needs no exhausted feed-failure decision, no
  transport evidence and no second configured route, and it spends no retry
  burst. The moved feeds' first attempt is `RouteSwitched` (R10 step 8).
- **Walk order.** `RouteEdited` tries the edited candidate first, then walks
  from the top of the new list as [R9](#r9-recovery-pass-and-walk-order) does,
  skipping it and the pass's failed routes. `RouteRemoved` walks from the top of
  the new list, skipping the pass's failed routes; a deleted profile still
  listed is unavailable and passed over. Only configured routes are walked:
  System network is tried only when the list contains it, and nothing falls
  back to it.
- The changed route is not added to the recovery pass, since its old
  configuration no longer exists. An edited route that is tried and fails is
  added like any failed route.
- **Notices.** While the edited route is tried, the pane shows
  `RouteChanged { route }`; if it fails, the walk continues with R11's
  `Trying { from, trying }` ("Tokyo 1 isn't responding. Trying Tokyo 2…").
  A `RouteRemoved` switch shows `RouteRemoved { route, trying }`, with `trying`
  updated as the walk tries each route. Once a moved feed is ready,
  `NowUsing`; the status line follows R11.
- Exhaustion, Retry, the attempt budget and every limit are R10's, also with a
  single configured route: when no route works, the existing
  `RoutesExhausted` message applies ("No configured route is working (…)").
  An empty list is exhausted at once.
- Diagnostic: `routeSwitch from=NONE to=<ordinal> slots=<A,B>
  reason=ROUTE_EDITED` or `reason=ROUTE_REMOVED`.

`ProviderRemoved` and `StreamRemoved` are terminal: the feed fails with the
text above and offers no Retry or other recovery action, its feed engine
starts no automatic recovery, and the run releases the feed as R6 does. They
join the feed-failure reason list (Android's `PrototypeFailureReason`) as
`PROVIDER_REMOVED` and `STREAM_REMOVED`, alongside `REPLAY_ENDED` and the other
reasons without an action. A provider edit that changes only its account keeps
today's sign-in failure messages; it is not a configuration change here.

Further rules:

- A paused or held viewer starts no switch, as in R7; it records the change and
  switches when it resumes. `ProviderRemoved` and `StreamRemoved` apply at once.
- A change that revokes an active switch's walk ([R2](#r2-startup-walk) gate)
  no longer stops the feeds with `Revoked` (R10 steps 3 and 5): the switch is
  classified again against the new settings and restarts its walk on the new
  list.
- `PerService`: the comparison uses the service selection, and the walk is
  limited to routes every setup of the service configures. When a change leaves
  the setups disagreeing, it is treated as `RouteRemoved` for that service:
  if every setup still configures the playing route, nothing happens;
  otherwise the switch walks among the routes every setup configures, and
  exhausts when there are none. UX-014's refusal while first routes disagree
  applies to the next walk that starts with no run holding the selection. With
  no run holding it, an invalidated selection is dropped and the next consumer
  walks again.

Account and catalog bindings keep [R4](#r4-bindings-pin-and-fail-closed): any
change to their instance's pool refuses them, and the next operation opens a
new binding on the current pool. This is consistent with D1: those operations
are not playing feeds, they re-resolve on their next use, and re-pinning them
silently could let a long account check finish on a list the user has since
changed. Only a run's owner-bound playback operations follow the run's owner.
On Android these include a playing ABEMA feed's account lease, held by the
main process for the viewer's process: it follows its route with
`route_pool_repin` (the same choice and configuration in the instance's new
routes, the rule `None` above uses), while account and catalog operations
sharing its validated proof are refused for good by the change.

The run's held transport stays up until the switch stops it (R10 step 2), so an
edited route's old tunnel closes before its new configuration starts, as a
route sharing its tunnel identity requires.

### Constants

| Constant | Value | Source |
| --- | --- | --- |
| Routes per instance | 8 | `pres/ProviderSetup.kt:3` |
| Startup walk deadline | 45 000 ms from scope creation | `net/AndroidProviderRouteStartup.kt:19` |
| Previous scope cleanup wait | 45 000 ms | `act/PrototypeActivity.kt:674,2573` |
| Route transport evidence recency | 0–5 000 ms | `pres/FeedRouteRecovery.kt:9` |
| Feed retry burst | 1 000, 3 000, 10 000 ms | `pres/FeedAutoRecoveryState.kt:24` |
| Rolling automatic attempts | 6 per 600 000 ms | `pres/FeedAutoRecoveryState.kt:28-29` |
| Sustained playback | 60 000 ms | `pres/FeedAutoRecoveryState.kt:26,279` |
| Switch feed-cleanup deadline | 20 000 ms | `act/PrototypeActivity.kt:2447,2459` |
| Shared route (ABEMA proxy) apply | 3 000 ms | `act/PrototypeActivity.kt:961,2668` |
| Owner verdict age (native) | 30 000 ms | `net/ProviderRouteOwnerReads.kt:32` |
| Engine idle retirement (native) | 5 000 ms | `net/RouteEngineOwner.kt:54` |
| Lease IPC, job lease (native) | 5 000 ms, 90 000 ms | `net/RouteLease.kt:19,21` |

Desktop's `READY_WAIT_MS` (45 s), `DISPATCHER_RESTARTS` (3) and #980's
`HOLD_LIMIT` (16) are native process limits; under the engine, readiness of a
route waits for its walk and its scope deadline instead.

### Feed recovery input

`FeedFailed` carries the feed engine's view, normalized
([principle 4](https://github.com/altendky/tachiai/issues/991)):

```rust
pub struct FeedFailureInput {
    pub reason: FeedFailureReason,           // closed, shared with the feed engine
    pub http_status: Option<u16>,
    pub player: Option<PlayerFailureCategory>, // IoUnspecified | IoConnectionFailed
                                               // | IoConnectionTimeout | Other
    pub transport: Option<TransportEvidence>,  // with age_ms
    pub decision: AutoRecoveryDecision,        // Skipped | Scheduled | Exhausted
    pub waiting: bool,
    pub retryable: bool,                       // Android's canRetryFeed && !disposing
}
```

Android maps Media3 codes 2000, 2001 and 2002 to the three IO categories and
any other code to `Other`. The web maps Shaka's network errors the same way;
those mappings are adapter code with their own vectors. Until the feed engine
exists, Android passes `FeedAutoRecoveryState.failed`'s result; afterwards the
two engines exchange these values directly. `RetryFeeds { RouteSwitched }`
corresponds to `FeedAutoRecoveryState.routeSwitched` (285-294): a first attempt
that spends no burst or rolling budget.

## UX-014 and the walk

UX-014 as approved on 2026-11-30 took each provider's one route "from its
setups' first routes", because Chromium applies one proxy configuration per
session. On 2026-12-03 the user decided that desktop walks like Android
([D2](#d2-ux-014-desktop-walks-like-android)), and UX-014's scope in the
[UX variation register](ux-variations.md) is amended. `PerService` keeps what
that reason requires, one route per provider for the whole app and refusal while
setups disagree, and takes the common startup walk and automatic route recovery
(#271, approved "for all implementations" on 2026-11-26):

- agreement: every instance of the service with at least one route has the same
  first route, as UX-014 requires; otherwise `route_for(Service)` is
  `Refuse { Conflict }`;
- walk order: the first instance's routes, in registry order, limited to routes
  every instance configures (Android's multi-instance switch rule, 2556-2559),
  starting from their shared first route;
- one service selection, held by playback as in [R6](#r6-playback-runs-and-holds)
  and following configuration changes as in
  [R12](#r12-configuration-change-during-playback).

## Platform differences and how the engine resolves them

| Area | Android | Desktop | Plain web | With the engine |
| --- | --- | --- | --- | --- |
| Startup choice | Walk over the pool with a provider read (R2) | First route only (`web/app-route-desktop.ts:71-81`) | System only | Walk everywhere (desktop: D2); unrunnable kinds skipped (D4), so web reaches System only when configured |
| Admission | Provider read admits, or a sign-in need holds | Sidecar started (`desk/route-manager.ts:198-209`) | — | Provider read on every platform |
| Retryable | R3 | None | None | R3 in the engine |
| Granularity | Per instance, ABEMA shared | Per service (UX-014) | — | Capability flag |
| Disagreeing instances | ABEMA: stop the Watch (R5) | Provider refused (`'conflict'`) | — | R5 / `PerService` agreement |
| Binding on route-list change | Fail closed (R4) | Accounts re-created when `routes` JSON changes (`web/app-accounts.ts:71,84,139`) | System only | R4 everywhere |
| Settings change while playing | Transport held; owner-bound operations fail closed | PR #980: change deferred, held route keeps carrying | — | R12 (D1): unchanged route keeps playing; route edited or removed switches; provider or stream removed stops the feed |
| Hold release | Whole run, when no feed can recover | Per provider when its feeds abort (PR #980) | — | R6, whole run (D8) |
| Route deleted | Pool changes; bindings refused | Fails closed at `refresh` (`desk/route-manager.ts:241-252`) | — | Bindings R4; playback R12 |
| Recovery group | Per instance (identity includes it) | — | — | Service and configuration (D3) |
| Automatic route recovery | R7–R10 | None (#971) | None | R7–R10 |
| Notices | Trying / Now using / exhausted / route failed | None | None | `RouteNotice`, shared catalog |
| Transport evidence | Typed (`net/ProviderTransportFailure.kt`) | None ("desktop has no such evidence", [ledger](implementation-differences.md#desktop-application)) | Shaka only | Adapter mapping, settled with vectors during desktop work (D6) |

## What stays native

### Android

- `RouteSession` and its purpose-specific factories, `RouteEngineOwner`,
  `RouteLease`, `RouteLeaseService` and the Go `routebridge`: transports, Binder
  leases, conflict identities, idle retirement, job-bound engines.
- `ProviderRouteStartup`'s lease receipts, `CancelAttempts` signalling,
  cleanup confirmation and late-lease handling (103-255), and
  `ProviderStartupScopeCleanup` quarantine and restart notices.
- `ProviderRouteOwnerReads` and the double-read pool capture: they produce the
  `OwnerRead` events.
- Feed retirement and cleanup proof (`CachedViewerCleanupCoordinator`), the
  ABEMA WebView proxy install, provider attempts, and the debug route fault
  trigger.

**Adapter.** One engine per process, wrapped by a Kotlin facade holding a
single lock only while `handle` or a query runs; effects execute after the lock
is released. The existing threads stay:

- A startup walk runs on the provider worker that runs it today. The facade
  loops: `handle(ScopeWalk)`, run each `TryRoute` attempt inline, then
  `handle(AttemptResult)`, until `ScopeResult`. The deadline alarm uses the
  existing `provider-startup-deadline` executor to deliver `Tick`, whose
  `CancelAttempts` signals the leases without waiting.
- Binding checks run on the calling worker: read natively, `handle(BindingChecked)`,
  then `route_for(Binding)`.
- The viewer's switch state moves from `PrototypeActivity` fields into the
  engine. Its effects run on the main thread as now, hopping to
  `routeSwitchWorker` for closes and walks and posting completions back.
- Other processes (cached player, approval) have their own engine; the stores
  stay the shared truth, read before each decision.

`ProviderStartupProgress`, `ProviderStartupResult`, `ProviderEffectiveRoute`
and the feed-failure types remain as Kotlin wrappers at first, so callers and
tests do not change.

### Desktop

- `RouteProcess`, the route dispatcher and sidecars, `setProxy`,
  `closeAllConnections`, attached sessions, the 407 credential answer, the
  saved-route store and `safeStorage`.
- `blocks(url)` and `carries`, now derived from `route_for(Service)`.
- IPC validation and window-scoped release on navigation, renderer loss and
  destroy (PR #980's `route-ipc.ts`), now delivering `PlaybackStopped`.

**Adapter.** Electron main loads the core's Node wasm build. Every `handle`
runs inside `RouteManager`'s existing serial queue; effects run in order;
asynchronous completions (`RouteStarted`, `RouteStopped`) are queued back as
events. The renderer sends settings as full ordered route lists per instance
(replacing `assign`'s first-route summary), playback events and feed failures.
Provider attempts run where the provider code lives, in the renderer: main
forwards `TryRoute` to the window that opened the scope and receives a
validated `AttemptResult`. Configuration keys are derived in main from the
saved profile, as Android derives them. `ScheduleWake` maps to `setTimeout`
that queues `Tick`.

### Plain web

No transports: `StartRoute` and `StopRoute` never occur because saved routes
are skipped and only a configured System route is ever selected. The page runs the engine through `core-web` on its single
thread. It replaces the `routes[0] === 'system'` checks in
`web/app-accounts.ts` and `web/app-playback.ts` with bindings and scope
results.

## Conformance vectors

Vectors live under `packages/core/tests/vectors/routes/` as JSON: capabilities,
then steps of `{ now_ms, event }` with the exact expected effects in order and
optional query expectations. The Rust tests run them directly; Kotlin and
TypeScript run them through the bindings (#991 phase 1 harness). Proof
digests in vectors are computed by today's Kotlin code, so the port must
reproduce them.

| Suite | Derived from | Cases |
| --- | --- | --- |
| `pool` | `ProviderRoutePoolTest` | All 7 tests: System needs no profile; exact-proof alternatives; proofs change on reorder, deletion and profile edit; identity survives pool edits and aliases but not instance or configuration; names do not revoke; double-read failures (as `OwnerRead::Failed`); mismatched instances. |
| `startup` | `ProviderRouteStartupTest` | Walk and classification: `orderedAvailabilityFailure…`, `canonicalAliasesDoNotRepeat…`, `localMissingProfilesCanSkipOnly…`, `onlyClassifiedAvailability…`, `providerRejectionsRemainTerminal…`, `exhaustionIsBounded…`, `exhaustionIsDistinct…`, `theMaximumPoolAttempts…`, `deadlineSignalsRegisteredWork…`, `anObservedConfigurationChange…`, `configurationLossDuringResponseCleanup…`, `successfulOwner…NeverChangesRoute`, `localAuthorizationHoldsFirst…`, `aMatchedHandoffCanHold…`, `aLaterCandidatesAuthorizationNeed…`, `aPlaybackSwitchWalksFromTheTop…`, `aPlaybackSwitchContinuesOnly…`, `aPassWithNoWorkingRoute…`, `aStoppedStartupNamesTheRoute…`. Lease, receipt and concurrency tests stay Kotlin. |
| `transport` | `ProviderTransportFailureTest` | `explicitAvailabilityIsDistinct…`, `onlyProvenPreTlsTimeout…`, `diagnosticDetailsNeverChange…`. |
| `binding` | `ProviderRouteAdmissionTest` | All 9 tests, with cancellation expressed as `OwnerRead::Cancelled` and concurrency cases as event orders. |
| `plan` | `ProviderInstanceRoutePlanTest` | ABEMA compatibility by chosen configuration, duplicate feeds sharing a candidate, revalidation keeping a fallback winner, pool edits and profile loss failing revalidation, failed ABEMA startup beside a healthy Twitch winner. |
| `recovery` | `FeedRouteRecoveryTest` and `FeedAutoRecoveryStateTest` | Trigger classification, burst then switch, switched attempt budget, sustained pass end, grouping, walk skips, later failure walking from the top. New cases for `act/PrototypeActivity.kt:2415-2709`, which has no unit tests: eligibility filter, queueing, pool change giving `Revoked`, cleanup deadline, exhausted record and manual Retry, shared-route apply failure. A Twitch catalog failure during preparation (`twitch_catalog_feed_failure_reason`): only a temporary failure with route availability evidence is a network failure. |
| `messages` | `RouteFailureMessageTest`, `FeedRouteRecoveryTest` status and pane tests, `providerStartupStatus` | Structured values only; the text is checked by the string catalog's own tests. |
| `holds` | PR #980's `route-manager.test.mjs` and `routes.spec.ts` | Only the current route can be held; two owners; release. The cases where PR #980 defers a change or a deletion until release now expect R12 instead. |
| `config-change` | New (R12) | Unchanged route keeps playing after other routes are added, removed or reordered, after a rename and after other provider edits; `RouteEdited` tries the edited route first, then walks from the top; `RouteRemoved` (list removal and profile deletion) walks from the first route; `ProviderRemoved` and `StreamRemoved` stop feeds without an action; notices and diagnostic reasons; System only when configured; single route and empty list; a change during a switch restarts it; a paused viewer switches on resume; account and catalog bindings refused and re-resolved; `PerService` selection and disagreeing setups. |
| `chromium-transport` | New (D6) | Desktop adapter mapping from Chromium network errors and dispatcher refusals to `TransportEvidence`. |

Kotlin tests that stay native and keep running unchanged:
`RouteEngineOwnerTest`, `RouteLeaseTest`, `RouteSessionTest`,
`ProviderRouteOwnerReadsTest`, `ProviderStartupScopeCleanupTest`, and the
lease, receipt and threading cases of `ProviderRouteStartupTest`.

## Migration plan

1. **Prerequisites** from #991 phase 1: generated Kotlin and TypeScript types,
   the Node wasm build for Electron main and the vector harness.
2. **Engine and vectors.** Implement the module and every suite above. Port
   pure functions first: proofs, retryability, route transport failure,
   grouping, walk order.
3. **Android, behavior identical.** Replace Kotlin bodies behind their existing
   signatures, in this order, running the unchanged Kotlin tests at each step:
   pool proofs and `retryable`; `FeedRouteRecovery.kt`; the decision loop inside
   `ProviderRouteStartup.runReadOnly` (receipts stay); `ProviderRouteAdmission`;
   `ProviderInstanceRoutePlan`; finally the switch orchestration in
   `PrototypeActivity`. Check each step on `tachiai-dev` with the debug route
   fault trigger ([prototype UX](prototype-ux.md#debug-route-fault-trigger))
   and the `routeSwitch` diagnostics. Then, as separate changes that alter
   visible behavior with approval, group keys (D3) and R12 (D1).
4. **Desktop** (D1, D2, D5, D6). Replace
   `RouteManager`'s assignment and hold logic, including PR #980's `holds`,
   `postponed`, `moving` and its `hold`/`release` IPC, with engine events;
   keep its process, table and session code. Add renderer attempts, Chromium
   transport evidence (D6) and the shared pane, notice and status text. Update
   [implementation differences](implementation-differences.md#desktop-application).
5. **Plain web.** Run the engine with every saved route `runnable: false`;
   replace the first-route checks; no transports.
6. **Docs.** Update [shared Rust core](shared-rust-core.md) and the ledger.
   UX-014's register entry is already amended (D2).

## Android findings

Behaviors that were surprising or ambiguous while reading the code. The engine
reproduces each one exactly, except that the decisions of 2026-12-03 change
findings 1, 2 and 8 (D3) and 4 (D1), and finding 9 is kept deliberately (D8).

1. **Route identity is per instance.** The identity hashes the instance id
   (`net/ProviderRoutePool.kt:113,123`), so two instances never share one.
   The prototype UX says "When several instances of that provider share the
   route, the walk considers only routes each of them configures", but the
   group (`pres/FeedRouteRecovery.kt:40-45`) never contains two instances, and
   the intersection at `act/PrototypeActivity.kt:2556-2559` never runs.
2. **ABEMA's shared proxy is checked only at startup.** When one of two ABEMA
   instances on the same configuration switches, the process-wide WebView proxy
   moves for both (2648-2669), while the other instance's recorded route and
   status line keep the old route. Its own later failure walks separately.
3. **Two ABEMA instances and one failed startup stop the whole Watch.**
   Compatibility needs every ABEMA instance to have a route
   (`net/ProviderInstanceRoutePlan.kt:61-66`), so a failed ABEMA startup also
   discards a healthy Twitch feed when two ABEMA instances are selected. With
   one ABEMA instance the failure stays per feed (`act/PrototypeActivity.kt:723-728`).
4. **A route-list change during playback is not a clean hold.** The transport
   stays, but ABEMA media requests check the owner per request and refuse for
   good after the change (`provider/abema/AbemaEpisodePlaybackOwnership.kt:27-40`);
   Twitch keeps playing until its next preparation; a switch stops with
   `Revoked`, whose feed text is "The route X could not be prepared." rather
   than a routes-changed message.
5. **Aliases and missing profiles count as alternatives.** The switch trigger
   counts every candidate (2415-2418). With one physical route saved twice, a
   switch starts and is exhausted at once, naming both entries.
6. **ABEMA without a saved account never walks at startup.** The attempt
   returns `RequiresMutation` before any provider read
   (`provider/abema/AbemaViewerStartup.kt:48-51`), so the first available route
   is held unvalidated. Only automatic route recovery moves it later.
7. **A pool of only missing profiles is "exhausted".** Each unavailable
   candidate leaves `ConfigurationUnavailable`, which is retryable, so status
   reads "All configured routes failed" (`net/ProviderRouteStartup.kt:349-353`).
8. **The recovery pass is per service, identities per instance.** Skip sets
   gather other instances' identities, which is harmless but means one
   instance's sustained playback ends another instance's pass.
9. **Holds release with the whole run.** A failed feed that still offers Retry
   keeps every route of the run, both providers', until it is resolved.

## Decisions (2026-12-03)

D1 to D4 are the user's decisions; D5 to D8 are technical.

### D1. Configuration change during playback

The user asked: "Can we consider it a normal route failure so to speak, albeit
a new config change failure, and then do fallback behavior except if it was an
edit just try that modified route first?" A configuration change that
invalidates a playing feed's route enters automatic route recovery under #271's
rules: the walk covers the provider's current configured routes, skips failed
ones, never falls back to System network unless it is configured, and keeps the
same limits. The user then refined it into distinct kinds and approved their
wording ("Use these"):

- **Route edited** (the profile in use changed): try the edited route first,
  then walk. "The route {name} changed. Reconnecting…"
- **Route removed** (profile deleted, or taken off the provider's list): walk
  the provider's current routes. "The route {name} was removed. Trying
  {next}…"; if none works, the existing "No configured route is working (…)".
- **Provider edited:** nothing happens to the feed unless its route changed,
  which is then one of the cases above. Account changes keep today's sign-in
  failure messages.
- **Provider removed:** the feed stops with "This provider was removed." and no
  recovery action.
- **Stream removed** from the provider: the feed stops with "This stream was
  removed." and no recovery action.

A route that is unchanged and still configured keeps playing. Account and
catalog bindings keep failing closed on any pool change and re-resolve on their
next use. The rule is [R12](#r12-configuration-change-during-playback). It
replaces Android's fail-closed media operations (finding 4) and PR #980's hold
until the feeds stop, which remains interim desktop behavior until desktop
adopts the engine. On desktop, a change that leaves a provider's setups
disagreeing is treated as a removed route for that service (technical
decision within this framework; see R12).

### D2. UX-014: desktop walks like Android

The user answered "Walk like Android" to whether desktop should try later
routes. Desktop keeps one route per provider for the whole app but runs the
startup walk and automatic route recovery as Android does
([UX-014 and the walk](#ux-014-and-the-walk)). UX-014's scope in the
[UX variation register](ux-variations.md) is amended with this approval.

### D3. Group shared routes

The user decided "Group shared routes". Grouping uses a group key that ignores
the instance ([R1](#r1-pool-proofs-and-identities)): feeds on the same saved
route switch together as the
[prototype UX](prototype-ux.md#automatic-route-recovery) describes, and
Android's ABEMA instances, which share one effective route, switch together so
their status stays accurate ([R8](#r8-group-and-eligibility)). This changes
Android's visible behavior (findings 1, 2 and 8), with approval.

### D4. Route kinds a build cannot run

The user decided "Skip it". On desktop (UX-016) and the plain web, a route of a
kind the build cannot run is skipped like a missing profile, and the walk
continues. System network is used only when it is configured; there is never an
automatic fallback to it.

### D5. Desktop re-walk at Watch

Accepted as a consequence of D2. Each new viewer walks from the top, so the
app-wide route can move back to an earlier configured route; account and
catalog bindings tied to the old route fail closed ([R4](#r4-bindings-pin-and-fail-closed))
and re-resolve on their next use. A viewer opened while another run holds the
service selection uses that selection instead of walking, so it never moves a
playing route.

### D6. Chromium transport evidence

Desktop's mapping from Chromium network errors to `TransportEvidence` is
`chromium_transport_evidence`, pinned by the `chromium-transport` vector suite.
Chromium connects to the local dispatcher, so upstream failures surface as the
dispatcher's CONNECT answer rather than as Chromium's own errors. Settled
during the desktop adapter's work, with the Electron routing fixture:

- The dispatcher's refusal of a route that is starting or failed (503), and a
  route's refusal of a tunnel to a provider host (502 through the dispatcher),
  both reach Chromium as `ERR_TUNNEL_CONNECTION_FAILED`: `Connect`, retryable.
- Main's own refusal of a provider whose route failed (its request guard
  cancels the request, which Chromium reports as blocked by the client) is
  recorded by main as `ROUTE_REFUSED`, the same `Connect` evidence; the
  dispatcher needs no separate report.
- A startup attempt reads the route's sidecar's CONNECT answer directly
  (main asks it for a tunnel to a provider host): an established tunnel
  admits the route, any other answer or a closed connection is `Connect`,
  and no answer within the attempt's limit is a `Timeout` in `Connect`.

The table, from the candidates:

| Evidence ([R3](#r3-retryable-classification)) | Candidate `net::` errors |
| --- | --- |
| `Dns` | `ERR_NAME_NOT_RESOLVED`, `ERR_NAME_RESOLUTION_FAILED`, `ERR_DNS_SERVER_FAILED` |
| `Timeout`, phase `Dns` | `ERR_DNS_TIMED_OUT` |
| `Connect` | `ERR_CONNECTION_REFUSED`, `ERR_CONNECTION_FAILED`, `ERR_ADDRESS_UNREACHABLE`, `ERR_INTERNET_DISCONNECTED`, `ERR_PROXY_CONNECTION_FAILED`, `ERR_TUNNEL_CONNECTION_FAILED`, `ERR_SOCKS_CONNECTION_FAILED`, `ERR_SOCKS_CONNECTION_HOST_UNREACHABLE`; the dispatcher's refusal of a failed route |
| `Timeout`, phase `Connect` | `ERR_CONNECTION_TIMED_OUT` |
| `Tls` (terminal) | `ERR_SSL_PROTOCOL_ERROR`, `ERR_SSL_VERSION_OR_CIPHER_MISMATCH`, `ERR_CERT_*`; a timeout during the TLS handshake |
| `Timeout`, phase `Unknown` (terminal) | `ERR_TIMED_OUT` |
| `Unknown` (terminal) | `ERR_CONNECTION_RESET`, `ERR_CONNECTION_CLOSED`, `ERR_EMPTY_RESPONSE`, `ERR_NETWORK_CHANGED` |
| `Cancelled`, local cancellation | `ERR_ABORTED` |

### D7. Placement

The `routes` module lives in `tachiai-core` and adds `sha2`. The core's
dependency-free rule is being retired by #991 phase 1, so no separate crate or
feature gate is needed.

### D8. Hold release

With D1, a hold no longer defers a settings change; it only keeps a transport
open. Android's whole-run release (finding 9) is kept, and PR #980's
per-provider release goes with its hold.
