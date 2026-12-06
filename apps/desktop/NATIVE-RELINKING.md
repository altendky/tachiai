# Desktop native libraries: replacing and rebuilding

Desktop builds that run OpenVPN and OpenConnect routes ship a second route
process, `route-sidecar-native`, beside the pure-Go `route-sidecar`.

- **Linked statically into the sidecar:** OpenVPN3 (MPL-2.0), OpenSSL
  (Apache-2.0), fmt (MIT) and LZ4 (BSD).
- **Shared libraries beside it:** OpenConnect (LGPL 2.1) and its dependencies
  GnuTLS, Nettle and GMP (LGPL 3 or GPL 2 options, used under the LGPL path;
  see the licenses here), libxml2 (MIT) and zlib (zlib). The OpenConnect
  adapter, `libtachiai_openconnect`, uses only OpenConnect's public library
  API.

The application itself remains under its own MIT/Apache terms. Its license
does not restrict modifying these libraries or the reverse engineering needed
to debug such modifications.

## Where they are

The installed app keeps them in its resources folder, beside
`route-sidecar-native`:

- **Linux AppImage:** inside the image's `resources/` directory. Extract it
  with `--appimage-extract`, replace the files in `squashfs-root/resources/`,
  and run `squashfs-root/AppRun`.
- **macOS:** `Tachiai.app/Contents/Resources/`. Replace the `.dylib`, then sign
  it ad hoc (`codesign --force --sign - <file>`), since Apple silicon runs only
  signed code. The app is signed ad hoc without the hardened runtime, so it
  loads a library with a different signature.
- **Windows:** the install folder, beside `route-sidecar-native.exe`. Windows
  loads a DLL from the executable's own folder first, so a replacement with
  the same file name is used.

Each library is an ordinary shared library with a stable name (a SONAME on
Linux, an `@rpath` install name on macOS). The sidecar finds them beside
itself (`$ORIGIN`, `@executable_path`), so a replacement with the same name
and a compatible ABI is used in place of the shipped one.

## Rebuilding

Tachiai does not re-host the sources. `THIRD-PARTY-NOTICES.md` lists each
pinned upstream archive, where its project publishes it, and its SHA-256.
Tachiai's patches, adapters and build recipe are in its public repository at the commit this package was built from.
`BUILD-INPUTS.txt` records the recipe's exact inputs, including the build
container's digest and the Go and compiler versions, and `ARTIFACTS.sha256`
the SHA-256 of each shipped native file.

To rebuild, check out this repository at that commit and run:

```sh
scripts/build-desktop-natives.sh <target>
```

The script downloads each pinned archive into
`apps/desktop/build/native-work/<target>/downloads/` (or uses one already
there) and verifies its SHA-256 before use.

Linux builds run in the pinned `manylinux_2_28` container and need Docker;
macOS builds run on Apple silicon with Xcode's command-line tools, CMake and
GNU patch. Windows builds cross-compile on x86_64 Linux; the script downloads
and verifies the pinned llvm-mingw toolchain it uses.
