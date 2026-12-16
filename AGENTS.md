# Agent context

Start with [the project documentation](docs/src/project/index.md).

## Current project state

Tachiai's [source picker, provider settings and native viewer](docs/src/project/prototype-ux.md)
are the primary Android application in ordinary debug and release builds.
Historical experiments remain developer-only; the local `inspect` variant keeps
its separate inspection exception. Existing `Prototype` class/file names may
remain compatibility identities, not a requirement to exclude product features
from release. Distinguish implemented behavior, bounded device observations and
proposals; promotion does not establish provider support or production readiness.

The first concrete pairing is ABEMA's Grand Sumo coverage with the
`midnightsumo` Twitch channel, but the product model must remain a generic
multi-stream presentation capable of live and replay sources.

## Common UX across implementations

Treat Tachiai as one product with a common UX across phone, tablet, TV and future
Apple/web implementations. Keep equivalent capabilities, navigation, labels,
defaults, controls and state transitions consistent. Shared responsive rules may
adapt to screen size and input within the approved common design; a
platform-specific UX rule is an exception,
not permission to redesign the product for that platform.

Implementations form device families: phone and tablet (Android, iPhone/iPad),
TV (Android TV, Apple TV) and desktop (Windows, macOS, Linux and the web app on
a computer). Within a family the UX must match. Between families, input and
screen differ (touch, remote, mouse and keyboard), so a difference can be
justified more readily, but each one still needs the approval below (user
decision, 2026-11-29).

Before introducing or changing a user-visible difference between implementations,
discuss the exact deviation, affected implementations, reason and tradeoffs
directly with the user and wait for their explicit approval. Platform convention,
API limitations, implementation convenience, a generic request to support a
platform, generic issue/PR approval or passing tests do not establish that approval.
Reuse approval already given for the same scoped design; do not ask again for
ordinary implementation steps that stay within it.

Read the [UX variation register](docs/src/project/ux-variations.md) when working
across implementations. Update it only when a concrete exception or its approval
record changes, recording the specific scope and approval evidence. Existing
differences without such evidence stay explicitly
unconfirmed; recording them or merging the register does not approve them.
Keep proposals in their issue/PR discussion until the user approves the deviation.
Do not introduce or extend an unconfirmed exception without that discussion.

Behind-the-scenes mechanisms may differ where systems require it without a
separate UX approval, provided they preserve the common user-facing design.
Record implemented differences in the
[implementation difference ledger](docs/src/project/implementation-differences.md).
If a technical constraint changes the visible flow, behavior or available
controls, its UX consequence still requires explicit approval. Keep speculative
platform research separate from both factual registers.

## Default development device

Use the persistent `tachiai-dev` Android emulator for routine local deployment,
UI inspection, debugging and playback experiments. Follow the
[development-device guide](docs/src/project/android-development.md); explicitly
target and verify its AVD identity rather than selecting whichever ADB device is
attached. Preserve its saved authorization, routes and app data. Do not run
destructive/resetting tests on this persistent device.

An explicit user request to deploy to, inspect or debug their phone overrides
the emulator default for that task. Verify the physical device identity and
availability before operating on it. The emulator default does not prohibit
requested phone work or require another device-choice approval for that same
task.

If the emulator is unavailable or a check needs physical-device fidelity,
diagnose/report the limitation and ask before using the phone unless the user
has already requested or authorized phone use for the current task. Never
silently fall back to an attached phone. Emulator observations do not establish
physical-device DRM, decoding, audio or performance behavior.

## Builds for checking on a device

When a target cannot be built locally (the iPhone app on Linux) or no local
build is set up, build it on demand with the **Build** workflow
(`gh workflow run build.yml --ref <branch> -f targets=<targets>`) instead of
pushing to a pull request to get CI's artifacts. Before a pull request exists,
iterate on the work branch. Once one is open, try changes on a scratch
`try/<pull-request-branch>` branch, push only device-verified commits to the
pull request, then delete the scratch branch. An on-demand build does not
replace CI. Details, targets and artifact names:
[builds for checking on a device](docs/src/project/on-demand-builds.md).

## Architecture boundaries

Prefer provider-supported playback. Historical web comparisons keep the
provider's original media element, DRM session, advertisements and login flow
intact.

Protected (DRM) media stays on the device and within playback. Tachiai must not
record, save, export, share, rebroadcast or re-encode protected video or audio
for keeping or distribution, and must not extract keys or decrypted media for
use outside playback. Transient on-device processing during playback is
allowed: in-memory buffering (such as the live rewind buffer), seeking and
time-shifting, audio mixing and overlays, and on-the-fly analysis such as
on-screen text recognition and translation, provided frames, audio and text
derived from them are not persisted, logged or sent off the device (user
decision, 2026-11-23). On 2026-11-26 the user accepted one exception: ML Kit's
on-device translator writes recognized text and its translations to the
device's logcat ([#751](https://github.com/altendky/tachiai/issues/751)).
Tachiai's own code still must not log, persist or send frame-derived text.
Historical user-approved debug native experiments are documented in
[native-access evidence](docs/src/project/native-access-experiments.md) and
[security boundaries](docs/src/project/security-and-privacy.md). On 2026-10-10
the user separately approved general ABEMA and Twitch access, including
undocumented endpoints where a needed operation has no documented API, and
replacement of experiments after actual configured selections work. Follow the
[current integration scope](docs/src/project/security-and-privacy.md#general-provider-integration-approval--2026-10-10)
and updated issue bodies; absence of API documentation or the old fixed-sample
permission limits must not become another approval gate. The cached ABEMA path
uses verified runtime-only public bundles, fresh guest/source setup and one
opaque initial exchange with a fresh native CDM; it does not load the full
provider page. Do not copy helper algorithms, extract keys, reuse responses or
add unverified renewal. General access still requires verified source/session
binding and provider entitlement; it does not authorize these shortcuts.

Provider-specific DOM, source, authentication and licensing knowledge belongs
behind narrow adapters. Generic presentation, layout, audio mixing and alignment
must not depend directly on ABEMA or Twitch selectors or private protocols.
Capabilities are optional; requested offsets are not proof of synchronization.
Review the explicit [media-origin approvals](docs/src/project/media-origin-approvals.md)
before broadening cached prototype network policy; a review journal never
grants access.

Never collect provider passwords. Use provider-controlled login pages or
verified account-linking/device-authorization flows and protected local grant
storage. Do not inject scripts on login pages,
expose native JavaScript bridges to provider content, transfer session cookies
between devices, bypass TLS errors, or log URLs that may contain tokens.

When asking the user to activate a provider, include the activation code in the
URL whenever the provider supports it, preferably using its supplied complete
verification URL. Otherwise provide the code beside the activation link.

Tachiai permits user-controlled screenshots in ordinary and inspection builds.
On 2026-11-10 the user explicitly requested removal of app-imposed screenshot
blocking for sharing bugs. Do not add window-level capture blocking; Android/DRM
may independently protect media surfaces. This does not authorize automatic
collection or retention of credentials, secrets or protected media.

The user-approved, local-only `inspect` build is an explicit exception to
UI hierarchy and DevTools restrictions, including provider login and
account pages. Agents may observe these surfaces and use local debugging tools
for DOM inspection and interaction without asking for another inspection approval.
Provider credential entry remains user-controlled; do not collect passwords or
automatically log or retain secrets. This does not authorize app-injected login
scripts, native JavaScript bridges, TLS bypasses, route/account-validation changes
or protected-media extraction. Ordinary builds retain those inspection protections. Follow
the [inspection build guide](docs/src/project/android-development.md#local-inspection-build)
and [scope](docs/src/project/security-and-privacy.md#local-inspection-build-approval--2026-10-15).

Treat Android phone/tablet and Android TV as the first implementation target.
Treat iPhone/iPad, Windows, macOS, and Linux as later platform investigations,
not as capabilities inherited automatically from Android WebView.

Record device, OS, browser-engine, region, account state, content type, and
observed behavior for every playback experiment. Update
[decisions](docs/src/project/decisions.md) only when evidence settles a choice;
keep unresolved findings in [open questions](docs/src/project/open-questions.md).
