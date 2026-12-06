# Native library replacement and rebuild materials

Tachiai does not re-host the sources. `SOURCES.md`, which the APK carries
beside its notices, lists each pinned upstream archive where its project
publishes it, with its SHA-256, and names the commit of Tachiai's public
repository that the build came from. That commit holds the exact Android
application/Go/native sources, patches, build recipes and notices;
`native-build/` beside them records each ABI's native build inputs and library
hashes. No signing key, provider grant or exported private configuration is
part of either. The application remains under its existing MIT/Apache terms. The
OpenConnect library uses LGPL 2.1; selected GnuTLS/Nettle/GMP components require
the LGPL 3 path described in the retained licenses and source notices.

The eight libraries are dynamically linked, separately packaged ordinary `.so`
files with stable SONAMEs. The adapter uses OpenConnect's public library ABI;
the application/Go JNI code does not include upstream private native objects.
The supplied source and recipes permit rebuilding and replacing the covered
libraries and relinking the JNI/application. The application license does not
restrict reverse engineering to debug modifications to these libraries.

## Rebuild from the exact source

Check out Tachiai's repository at the commit `SOURCES.md` names. Use the exact build-tool versions in `mise.toml`/`mise.lock` and the Android
SDK/NDK versions declared by the provided scripts/Gradle sources. The native
helpers require a Linux C build environment with make, autoconf, automake,
gettext, libtool, pkg-config, cmake, ninja, perl, curl, tar, patch and uv.

Set ANDROID_HOME to the SDK and ANDROID_NDK_ROOT to its NDK 30.0.16248370.
The native builders download the six OpenConnect archives into
`apps/android/routebridge/build/openconnect-native/downloads` and the five
OpenVPN archives into `apps/android/routebridge/build/openvpn-native/downloads`
(or use copies already there) and verify their pinned hashes before use; their
ordinary cache locations are inside the source tree and never modify the
system SDK or library installations.

Install the targets and components declared in `rust-toolchain.toml`. Run
`bash scripts/build-android-core.sh` to build the shared core for both Android
ABIs and generate its Kotlin bindings. Its native host library is also built
for the Android JVM tests. The repository holds the Cargo workspace, locked
dependencies, binding generator and core source; Cargo obtains dependency
sources using the versions and checksums in `Cargo.lock`.

Run `bash scripts/build-android-routebridge.sh`. It builds both complete ABI
closures, normalizes library SONAMEs by relinking generated recipes, verifies
the exact eight-library dependency set/16 KiB alignment, and creates the JNI
AAR with its embedded notices and `SOURCES.md`. Source/patch/recipe
fingerprints govern cache reuse; external-library hashes are also incorporated
into cgo's inputs so a changed native library forces JNI relinking.

For a modified covered library, retain its public ABI and required policy entry
points. Modify the included sources/patches and native recipe as needed, rebuild
the corresponding library and rerun the binding/application steps. Updating a
pin requires an explicit new verified source hash. There is no binary patching,
signature whitelist for native libraries, remote authorization service or
provider secret required to load a rebuilt library. Every distributed modified
binary needs its own matching notices/source/relink materials.

The Android project builds with its provided Gradle wrapper. The repository's
normal debug-build checks require the shared debug certificate. That private
key is deliberately absent. A recipient building a personally modified copy
can use their own Android debug certificate by updating the provided debug
signing configuration and `VerifyDebugKeystore` expected fingerprint in
`apps/android/app/build.gradle.kts` to their certificate. This does not require
the original signing key. Build `:app:assembleDebug` and verify its certificate
with the SDK apksigner before installing on a recipient-owned test device.

Android requires the same signer for an in-place update. A differently signed
copy can be installed after uninstalling the original package on that test
device; uninstalling removes that package's saved data. The recipient controls
that choice. No bootloader unlocking, platform signature, additional installer
authorization key or application server permission is required for an ordinary
debug sideload. These instructions do not authorize an agent to replace the
project's shared key or reset the persistent development device.

## Retained per-build evidence

The APK's `native-build/ABI` directories contain NDK properties, the ABI,
relative native input checksums, their fingerprint and the eight final library
checksums. Exact covered source archives include their per-file notices and
bundled GnuTLS libtasn1/unistring sources. The complete native-build recipes
retain generated sources, object files and link logs in the selected local
cache; they are reproducible from that commit and the pinned archives. No proprietary/native object
is required to regenerate or relink the provided application.
