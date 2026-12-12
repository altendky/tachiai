# Apple seed

A minimal SwiftUI application for iPhone/iPad (`Tachiai-iOS`) and Apple TV
(`Tachiai-tvOS`), sharing `Sources/`. It links the shared Rust core and shows
values computed by its core and model libraries. It has no product screens,
providers or playback; its single screen is a build and loading check, not the
common Tachiai UX.

## Building on a Mac

Build the Rust library and its Swift bindings first; Xcode does not run Cargo:

```sh
mise run core-apple   # or: bash scripts/build-core-apple.sh [rust-target ...]
```

This writes `build/core/apple/TachiaiCoreFFI.xcframework`,
`build/core/apple/licenses/` and `build/core/bindings/swift/`, which
`Tachiai.xcodeproj` references. Rebuild them
together after any core change; UniFFI checks that the library and bindings
match. Then open `Tachiai.xcodeproj` and run a scheme on a Simulator.

Each app bundles the notices of the Rust dependencies its slices link, the
standard library's and Tachiai's own licenses as `tachiai-core-licenses/`, the
path the Android app ships them under. No screen presents them yet.

The project file is maintained by hand. XcodeGen generated it once; it is not a
build dependency.

## Continuous integration

The `apple-device` job in `.github/workflows/ci.yml` builds the Simulator and
device slices of its platform, runs the UI tests on an iPhone or Apple TV
Simulator in dark mode and compiles an unsigned device build, checking that
the app bundles the notices unchanged. Nothing is
signed or installed on hardware.

The iPhone job also uploads that build as an unsigned `.ipa`
(`tachiai-ios-unsigned-<commit>`, kept 7 days) for sideloading (#1538). On
Linux x86_64, mise provides Impactor's `plumesign`, which re-signs it with
your Apple ID and installs it on an iPhone connected over USB, trusted and in
Developer Mode:

```sh
plumesign account login --username <apple-id>   # once; you enter the password
gh run download <run-id> --name tachiai-ios-unsigned-<commit>
plumesign sign --package Tachiai-iOS-unsigned.ipa --apple-id --register-and-install
```

The login is saved under `~/.config/PlumeImpactor/`, so later builds install
without it until Apple's session expires. A free Apple ID's install expires
after 7 days; re-signing a newer build starts another 7.

### Screenshots and launching (#1551)

On iOS 17 and later, developer services such as screenshots go through a
tunnel. mise also provides go-ios (`ios`), which mounts the developer disk
image and runs that tunnel in userspace, without root. Keep the phone unlocked
while mounting and starting the tunnel; Auto-Lock "Never" helps while it is
attached.

Apple's image-signing server (`gs.apple.com`) chains to Apple Root CA, which
the usual Linux trust store lacks. Add it for the mount command only, after
checking its SHA-256 fingerprint is
`B0:B1:73:0E:CB:C7:FF:45:05:14:2C:49:F1:29:5E:6E:DA:6B:CA:ED:7E:2C:68:C5:BE:91:B5:A1:10:01:F0:24`:

```sh
curl -fsS -o apple-root.cer https://www.apple.com/appleca/AppleIncRootCertificate.cer
openssl x509 -inform DER -in apple-root.cer -noout -fingerprint -sha256
openssl x509 -inform DER -in apple-root.cer | cat /etc/ssl/certs/ca-certificates.crt - > ca-with-apple-root.pem
SSL_CERT_FILE=ca-with-apple-root.pem ios image auto --basedir=<image-cache-dir>  # once per boot
ios tunnel start --userspace --pair-record-path=<pair-dir>  # keep running
ios screenshot --output=screen.png
ios apps                     # the signed bundle ID gains a team suffix
ios launch <bundle-id>
```
