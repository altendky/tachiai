# Builds for checking on a device

Full CI runs on every push to a pull request and in the merge queue: every
Linux, Windows and macOS job, with the Simulator, emulator and browser tests.
When a change only needs a build to try on a device, the **Build** workflow
([`.github/workflows/build.yml`](../../../.github/workflows/build.yml)) builds
just the chosen targets and skips the tests
([#1757](https://github.com/altendky/tachiai/issues/1757)). Use it when a
target cannot be built locally (the iPhone or Apple TV app on Linux) or no
local build is set up for it. Its `iphone-tests` target runs CI's iPhone tests
on their own ([#1806](https://github.com/altendky/tachiai/issues/1806)), for
iterating on Swift, which cannot be built or tested on Linux; see
[testing iPhone changes](#testing-iphone-changes). Its `ipad-tests` target runs
the same tests on an iPad Simulator, which CI does not
([#1956](https://github.com/altendky/tachiai/issues/1956)). Its `tv` target
builds the unsigned Apple TV build
([#2061](https://github.com/altendky/tachiai/issues/2061)), and its `tv-tests`
target runs CI's Apple TV tests on their own
([#2039](https://github.com/altendky/tachiai/issues/2039)).

An on-demand build or test run is for checking a change before full CI only.
It does not affect merging: full CI and the merge queue still decide what
merges.

## Targets and artifacts

| Target | What it builds | Artifact | Contents | Kept |
| --- | --- | --- | --- | --- |
| `iphone` | The unsigned iPhone device build | `tachiai-ios-unsigned-<commit>` | `Tachiai-iOS-unsigned.ipa` | 7 days |
| `iphone-tests` | CI's **Apple / Device tests (phone)** job: the Simulator build, the unit and UI tests on an iPhone Simulator, and the unsigned iPhone device build | `tachiai-ios-unsigned-<commit>`; on failure also `apple-device-test-output-phone-<commit>` | `Tachiai-iOS-unsigned.ipa`; the tests' `.xcresult` bundle | 7 days |
| `ipad-tests` | The same Simulator build and unit and UI tests on an iPad Simulator (iPad Pro 11-inch), and the unsigned device build, which it does not upload | `apple-device-test-output-ipad-<commit>`, whether the tests pass or fail | The tests' `.xcresult` bundle, with the UI tests' screenshots | 7 days |
| `tv` | The unsigned Apple TV device build | `tachiai-tvos-unsigned-<commit>` | `Tachiai-tvOS-unsigned.ipa` | 7 days |
| `tv-tests` | CI's **Apple / Device tests (tv)** job: the Apple TV Simulator build, the unit and UI tests on an Apple TV Simulator (Apple TV 4K, 3rd generation, at 1080p), and the unsigned Apple TV device build | `tachiai-tvos-unsigned-<commit>`; on failure also `apple-device-test-output-tv-<commit>` | `Tachiai-tvOS-unsigned.ipa`; the tests' `.xcresult` bundle | 7 days |
| `android` | The debug app for phones and TVs, signed with the shared development certificate and checked against it | `tachiai-prerelease-<commit>` | `tachiai.apk` | 30 days |

`<commit>` is the full hash of the commit the run built: the branch's head when
the run was requested. The artifacts are named and built as CI's own: the build
steps are composite actions under [`.github/actions/`](../../../.github/actions/)
that CI's jobs also use, so the two cannot drift. Each target builds only its
prerequisites; the iPhone build, for example, builds the core's device slice
but not its Simulator slice. Apart from `iphone-tests`, `ipad-tests` and `tv-tests`, no test jobs run,
though the build scripts' own checks do (the route library script also runs
its Go tests). `iphone-tests` uses the same build and test actions as CI's
iPhone test job; it uploads the unsigned iPhone build before the tests start,
so naming `iphone` with it adds nothing. `ipad-tests` leaves that upload to
`iphone` or `iphone-tests`, so that the two do not upload the same artifact.
Likewise `tv-tests` uploads the unsigned Apple TV build before its tests
start, so naming `tv` with it adds nothing. The runs restore
the build caches CI saves on `main` and do not save them.

The Apple TV build is an unsigned build to re-sign locally; re-signing and
installing on Apple TV are not verified, and it has not run on hardware.
Desktop (Linux, macOS and Windows) and web targets are not offered yet; they
can follow the same pattern when needed.

The iPhone build is re-signed and installed with your own Apple ID as described
in [the Apple app's README](../../../apps/apple/README.md#continuous-integration).
The APK carries the shared development certificate, so it updates an installed
debug or pre-release build in place.

## Running it

GitHub offers `workflow_dispatch` only for workflows on the default branch, so
Build can be run once it is on `main`. A run uses the workflow and actions from
the branch it builds.

Name one or more targets, separated by spaces or commas:

```sh
gh workflow run build.yml --ref <branch> -f targets=iphone
gh workflow run build.yml --ref <branch> -f targets=android
gh workflow run build.yml --ref <branch> -f targets=iphone-tests
gh workflow run build.yml --ref <branch> -f targets=ipad-tests
gh workflow run build.yml --ref <branch> -f targets=tv
gh workflow run build.yml --ref <branch> -f targets='iphone android'
```

Find the run, wait for it and download the artifact by name:

```sh
gh run list --workflow build.yml --branch <branch> --json databaseId,headSha,status,conclusion
gh run watch <run-id>
gh run download <run-id> --name tachiai-ios-unsigned-<commit>
gh run download <run-id> --name tachiai-tvos-unsigned-<commit>
gh run download <run-id> --name tachiai-prerelease-<commit>
gh run download <run-id> --name apple-device-test-output-phone-<commit>
gh run download <run-id> --name apple-device-test-output-ipad-<commit>
```

## Working pattern

1. **No pull request yet:** iterate on the work branch. Push it and run Build
   on it, check the artifact on the device, and repeat. Open the pull request
   once the device check passes, so full CI runs once for a verified change.
2. **Pull request already open:** do not push unverified work to its branch;
   every push runs full CI. Instead:
   - push the same commits to a scratch branch `try/<pull-request-branch>`
     (`git push origin HEAD:refs/heads/try/<pull-request-branch>`), run Build
     on it and check the artifact on the device, repeating as needed. If the
     commits are rewritten, delete the remote scratch branch and push it again
     rather than force-pushing;
   - push the verified commits, unchanged, to the pull request's branch, so
     full CI runs once on exactly what was checked;
   - delete the scratch branch on the remote
     (`git push origin --delete try/<pull-request-branch>`).

A push to a branch without a pull request runs no CI, so scratch branches cost
only the builds requested on them. Never open a pull request from a `try/`
branch.

## Testing iPhone changes

Swift cannot be built or tested on the Linux development machine. Rather than
pushing each attempt to a pull request and waiting for full CI, whose
unrelated jobs can fail and need reruns, run only CI's iPhone tests:

```sh
gh workflow run build.yml --ref <branch> -f targets=iphone-tests
```

Iterate with it on the work branch, or on `try/<pull-request-branch>` once a
pull request is open, as in the working pattern above. When it is green, push
the commits to the pull request, unchanged, so full CI runs once on what was
tested. A failed run uploads the tests' result bundle
(`apple-device-test-output-phone-<commit>`); open it in Xcode or read it with
`xcrun xcresulttool`. The run tests the iPhone only, not Apple TV or the other
platforms, so it does not replace full CI.

To check a change on iPad, which CI does not test, run `ipad-tests` the same
way, alone or beside `iphone-tests`. Its result bundle is uploaded whether the
tests pass or fail, so that the UI tests' screenshots of the iPad can be read.

## ONNX Runtime for Apple TV

The shared text recognizer links a static ONNX Runtime
([shared Rust core](shared-rust-core.md#shared-text-recognizer)). Neither
Microsoft nor pyke publishes one for tvOS, so the manual **ONNX Runtime for
tvOS** workflow
([`.github/workflows/onnxruntime-tvos.yml`](../../../.github/workflows/onnxruntime-tvos.yml))
builds it from source ([#2052](https://github.com/altendky/tachiai/issues/2052)).
It is not a device-check build: its output is pinned once and then reused,
like the iOS archives.

For each slice, `aarch64-apple-tvos` and `aarch64-apple-tvos-sim`, a macOS
runner runs
[`scripts/build-onnxruntime-apple.sh`](../../../scripts/build-onnxruntime-apple.sh):

- **Sources.** Full clones of ONNX Runtime at `v1.31.0` (commit `402979ac`,
  checked) and of pyke's
  [ort-artifacts](https://github.com/pykeio/ort-artifacts) at `21aba54b`, the
  recipe commit whose run built the pinned iOS archives (their attestations
  name it).
- **The recipe.** pyke's patches, and its CMake project that bundles every
  static library ONNX Runtime links into one `libonnxruntime.a`, with pyke's
  iOS options: Release, Ninja, the Core ML provider, KleidiAI, no unit tests
  and a client package build, with CMake 3.31.6 as pyke uses on macOS. tvOS
  replaces iOS through ONNX Runtime's tvOS toolchain file, the `appletvos` or
  `appletvsimulator` SDK and the app's tvOS deployment target, 17.0.
- **Checks.** Every object must be for the slice's platform and tvOS 17.0,
  and the library must define `OrtGetApiBase`.
- **Packaging.**
  [`scripts/package-onnxruntime.py`](../../../scripts/package-onnxruntime.py)
  writes `<target>.tar.lzma2` in the iOS archives' format (a tar holding only
  `libonnxruntime.a`, as a raw LZMA2 stream with a 64 MiB dictionary) and
  unpacks it with `scripts/fetch-onnxruntime.py`'s own reader to check it.

Each run uploads `onnxruntime-<target>-<commit>` (kept 30 days) with the
archive, ONNX Runtime's `LICENSE` and `ThirdPartyNotices.txt`, and
`build-info.txt` (the versions, Xcode and SDK). With `publish`, a last job,
the only one that can write, creates or updates the release
`onnxruntime-<version>-tvos-<build>`, such as `onnxruntime-1.31.0-tvos-1`, with
both archives, the two texts and `SHA256SUMS`. It is never marked latest, so
`releases/latest` keeps serving the app's pre-releases, and the pre-release
pruning leaves it alone.

Like Build, it can be run once it is on `main`:

```sh
gh workflow run onnxruntime-tvos.yml --ref main
gh workflow run onnxruntime-tvos.yml --ref main -f publish=true -f build=1
```

### Repinning

1. Run the workflow with `publish=true` and a build number no release has
   used. Running it again with the same number replaces the assets, and a
   rebuilt archive's SHA-256 differs, which breaks every pin of the old one.
2. In `packages/ocr/onnxruntime-binaries.json`, add or update the entry of
   each tvOS target, with its `url` the release asset,
   `https://github.com/altendky/tachiai/releases/download/<tag>/<target>.tar.lzma2`,
   and its `sha256` to the line in the release's `SHA256SUMS`.
3. For a new ONNX Runtime version, first update the version, commit and recipe
   commit in `scripts/build-onnxruntime-apple.sh` to match the iOS archives
   then pinned: the recipe commit is in their attestations
   (`gh api repos/pykeio/ort-artifacts/attestations/sha256:<sha256>`).
