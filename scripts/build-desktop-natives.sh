#!/usr/bin/env bash
# Builds the desktop route sidecar with OpenVPN and OpenConnect
# (route-sidecar-native) and the shared libraries it loads, for one desktop
# target, from the same pinned sources as the Android build.
#
#   scripts/build-desktop-natives.sh linux-x86_64|darwin-arm64|windows-x86_64
#
# linux-x86_64 builds in a pinned manylinux_2_28 container (AlmaLinux 8,
# glibc 2.28), so the result runs on glibc 2.28 and newer; Go comes from this
# repository's toolchain on the host, mounted read-only. darwin-arm64 builds
# on macOS itself with Apple's toolchain, for macOS 12 and newer.
# windows-x86_64 cross-builds on Linux with a pinned llvm-mingw toolchain; it
# cannot run what it builds, so it also builds the native Go test binaries
# for a Windows machine to run (apps/desktop/build/native-tests/).
#
# Output, in apps/desktop/build/native/<target>/:
#   route-sidecar-native       finds its libraries beside it ($ORIGIN on
#                              Linux, @executable_path on macOS)
#   lib*                       OpenConnect and its GnuTLS chain, LGPL and
#                              replaceable; OpenVPN3, OpenSSL, fmt and LZ4
#                              are linked statically into the sidecar
#   licenses/                  license texts and relinking notes
# and apps/desktop/build/native/tachiai-<target>-native-source.tar.xz, the
# corresponding source and recipes for the LGPL libraries.
set -Eeuo pipefail
# On failure, name the command and show the end of the newest build log, so a
# CI failure explains itself.
task_failed() {
  echo "build-desktop-natives.sh: failed at line $1: $2" >&2
  local log
  log="$(ls -t "${task_work:-/nonexistent}"/sources/*/*/*.log "${task_work:-/nonexistent}"/sources/*/*/*/*.log 2>/dev/null | head -n 1 || true)"
  if [[ -n "$log" ]]; then echo "--- last lines of $log" >&2; tail -n 40 "$log" >&2; fi
}
trap 'task_failed "$LINENO" "$BASH_COMMAND"' ERR

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
task_target="${1:?Pass a target: linux-x86_64, darwin-arm64 or windows-x86_64}"
task_image='quay.io/pypa/manylinux_2_28_x86_64@sha256:d086f64cddcace250ef0f0073583c51b8298159303290a730c9f59bd91edfd2c'
case "$task_target" in
  linux-x86_64) ;;
  darwin-arm64) [[ "$(uname -s)-$(uname -m)" == Darwin-arm64 ]] || { echo "darwin-arm64 builds on Apple silicon macOS" >&2; exit 2; } ;;
  windows-x86_64) [[ "$(uname -s)-$(uname -m)" == Linux-x86_64 ]] || { echo "windows-x86_64 cross-builds on x86_64 Linux" >&2; exit 2; } ;;
  *) echo "Unsupported target: $task_target" >&2; exit 2 ;;
esac

task_work="$task_root/apps/desktop/build/native-work/$task_target"
task_out="$task_root/apps/desktop/build/native/$task_target"

if [[ "$task_target" == linux-x86_64 && "${2:-}" != --inside ]]; then
  goroot="$(go env GOROOT)"
  gocache="$(go env GOCACHE)" gomodcache="$(go env GOMODCACHE)"
  mkdir -p "$task_work" "$gocache" "$gomodcache"
  # Root only to add the Perl modules OpenSSL's Configure needs, from the
  # image's own AlmaLinux repositories; the build then runs as the caller.
  exec docker run --rm \
    --volume "$task_root:/src" --volume "$goroot:/opt/go:ro" \
    --volume "$gocache:/cache/go-build" --volume "$gomodcache:/cache/go-mod" \
    --env HOME=/tmp --env GOCACHE=/cache/go-build --env GOMODCACHE=/cache/go-mod \
    --env GOFLAGS=-mod=readonly --env GOTOOLCHAIN=local \
    --env TACHIAI_NATIVE_JOBS="${TACHIAI_NATIVE_JOBS:-4}" --env TACHIAI_NATIVE_TESTS="${TACHIAI_NATIVE_TESTS:-}" \
    --workdir /src "$task_image" bash -c 'dnf install --assumeyes --quiet perl-IPC-Cmd perl-Time-Piece perl-Digest-SHA > /dev/null &&
      exec setpriv --reuid="$0" --regid="$1" --clear-groups bash scripts/build-desktop-natives.sh "$2" --inside' \
    "$(id -u)" "$(id -g)" "$task_target"
fi

# On the build system (the container for Linux) from here on.
task_jobs="${TACHIAI_NATIVE_JOBS:-4}"
task_fixture="$task_root/apps/android/openconnect-fixture"
task_bridge="$task_root/apps/android/routebridge"
task_downloads="$task_work/downloads"
task_sources="$task_work/sources"
task_oc="$task_work/openconnect-prefix"
task_ovpn="$task_work/openvpn-prefix"
task_tests="$task_root/apps/desktop/build/native-tests/$task_target"
mkdir -p "$task_downloads" "$task_sources"
export GOFLAGS=-mod=readonly GOTOOLCHAIN=local
# Cross builds only (Windows): configure's --host, and the binary suffix.
task_host=() task_exe='' task_threads=posix
task_openssl_args=()
task_patch_tool=patch

case "$task_target" in
  linux-x86_64)
    export PATH="/opt/go/bin:$PATH"
    test "$(ldd --version | head -n 1 | awk '{print $NF}')" = 2.28
    task_lib=so task_openssl_args=(linux-x86_64)
    # The libraries carry no runpath, so the linker follows their own
    # dependencies through -rpath-link (link time only; nothing is embedded).
    task_link_libs="-Wl,-rpath-link,$task_oc/lib"
    # $ORIGIN as DT_RPATH, not DT_RUNPATH: it then also finds the libraries'
    # own dependencies beside the sidecar.
    task_sidecar_rpath='-Wl,-rpath,$ORIGIN -Wl,--disable-new-dtags'
    task_toolchain="$task_image"$'\n'"$(cc --version | head -n 1)"$'\n'"$(rpm -q perl-IPC-Cmd perl-Time-Piece perl-Digest-SHA)"
    ;;
  darwin-arm64)
    export MACOSX_DEPLOYMENT_TARGET=12.0
    # The patches need GNU patch, as Android's build uses; macOS's own BSD
    # patch cannot place their minimal-context hunks (Homebrew: gpatch).
    task_patch_tool=gpatch
    task_lib=dylib task_openssl_args=(darwin64-arm64-cc) task_link_libs=''
    task_sidecar_rpath='-Wl,-rpath,@executable_path'
    task_toolchain="macOS $MACOSX_DEPLOYMENT_TARGET"$'\n'"$(cc --version | head -n 1)"$'\n'"$(xcrun --show-sdk-version)"
    # The scripts use GNU sha256sum's --check --status. macOS's own
    # sha256sum (BSD) lacks them, so shasum stands in, first on the PATH.
    mkdir -p "$task_work/bin"
    printf '#!/bin/sh\nexec shasum -a 256 "$@"\n' > "$task_work/bin/sha256sum"
    chmod +x "$task_work/bin/sha256sum"
    export PATH="$task_work/bin:$PATH"
    ;;
  windows-x86_64)
    task_mingw=llvm-mingw-20261104-ucrt-ubuntu-22.04-x86_64
    task_mingw_sha=919380403de87dca3c581c2053230cd298af5e891286628ba0613b7fed370926
    if [[ ! -x "$task_work/$task_mingw/bin/x86_64-w64-mingw32-gcc" ]]; then
      curl --disable --fail --location --proto '=https' --tlsv1.2 --silent --show-error \
        "https://github.com/mstorsjo/llvm-mingw/releases/download/20261104/$task_mingw.tar.xz" --output "$task_work/$task_mingw.tar.xz"
      printf '%s  %s\n' "$task_mingw_sha" "$task_work/$task_mingw.tar.xz" | sha256sum --check --status
      tar -xJf "$task_work/$task_mingw.tar.xz" -C "$task_work"
      rm "${task_work:?}/${task_mingw:?}.tar.xz"
    fi
    export PATH="$task_work/$task_mingw/bin:$PATH"
    task_triple=x86_64-w64-mingw32
    export CC=$task_triple-gcc CXX=$task_triple-g++ AR=$task_triple-ar RANLIB=$task_triple-ranlib
    export STRIP=$task_triple-strip WINDRES=$task_triple-windres
    task_host=(--host=$task_triple) task_exe=.exe task_threads=win32 task_lib=dll
    task_openssl_args=(mingw64 --cross-compile-prefix=$task_triple-)
    task_link_libs='' task_sidecar_rpath=''
    task_toolchain="$task_mingw $task_mingw_sha"$'\n'"$($CC --version | head -n 1)"
    ;;
esac

# --- Pinned sources ---------------------------------------------------------
"$task_fixture/fetch-sources.sh" "$task_downloads"
while IFS=$'\t' read -r task_name task_repository task_commit task_hash; do
  task_archive="$task_downloads/$task_name.tar.gz"
  if [[ ! -f "$task_archive" ]]; then
    curl --disable --fail --location --proto '=https' --tlsv1.2 --silent --show-error \
      "https://codeload.github.com/$task_repository/tar.gz/$task_commit" --output "$task_archive.part"
    mv "$task_archive.part" "$task_archive"
  fi
  printf '%s  %s\n' "$task_hash" "$task_archive" | sha256sum --check --status
done < "$task_bridge/native/sources.tsv"

# Every recipe input; a change rebuilds everything that depends on it.
task_inputs="$(
  printf '%s\n' "$task_target" "$task_toolchain" "$(go version)"
  cd "$task_root"
  sha256sum scripts/build-desktop-natives.sh apps/android/openconnect-fixture/sources.tsv \
    apps/android/routebridge/native/openvpn3-desktop.patch apps/android/routebridge/native/packet_pipe.[ch] \
    apps/android/openconnect-fixture/patches/*.patch apps/android/openconnect-fixture/adapter.[ch] \
    apps/android/openconnect-fixture/memory_file.[ch] apps/android/routebridge/native/sources.tsv \
    apps/android/routebridge/native/CMakeLists.txt apps/android/routebridge/native/adapter.cpp \
    apps/android/routebridge/native/adapter.h
)"

# Libtool records its install directory as a runpath. These libraries must
# have none: the sidecar's $ORIGIN rpath then applies to their dependencies
# too, so they load from beside it rather than from the system. (macOS
# install names are rewritten after the build instead.)
task_no_runpath() {
  sed -i.orig -e 's/^hardcode_libdir_flag_spec=.*/hardcode_libdir_flag_spec=""/' \
    -e 's/^hardcode_into_libs=.*/hardcode_into_libs=no/' libtool
  rm -f libtool.orig
}

# macOS: every library is named @rpath/<file>, so it loads from beside the
# sidecar (whose rpath is @executable_path), and is signed again ad hoc.
task_rpath_names() {
  local library dependency
  for library in "$task_oc/lib/"*.dylib; do
    [[ -L "$library" ]] && continue
    install_name_tool -id "@rpath/$(basename "$(otool -D "$library" | tail -n 1)")" "$library"
    for dependency in $(otool -L "$library" | awk 'NR > 1 { print $1 }' | grep "^$task_oc/lib/" || true); do
      install_name_tool -change "$dependency" "@rpath/${dependency##*/}" "$library"
    done
    codesign --force --sign - "$library"
  done
}

# --- OpenConnect and its GnuTLS chain (shared, LGPL) -----------------------
if [[ "$(cat "$task_oc/inputs.txt" 2>/dev/null || true)" != "$task_inputs" ]]; then
  rm -rf "$task_oc" "$task_sources/openconnect"
  mkdir -p "$task_oc" "$task_sources/openconnect"
  while IFS=$'\t' read -r task_name _url _sha; do
    tar -xf "$task_downloads/$task_name" -C "$task_sources/openconnect"
  done < "$task_fixture/sources.tsv"
  (
    export CFLAGS='-O2 -g -fPIC' CPPFLAGS="-I$task_oc/include" LDFLAGS="-L$task_oc/lib $task_link_libs"
    export PKG_CONFIG_LIBDIR="$task_oc/lib/pkgconfig" PKG_CONFIG_PATH=''
    build() { make -j "$task_jobs" > build.log 2>&1; make install > install.log 2>&1; }
    cd "$task_sources/openconnect/gmp-6.3.0"
    ./configure ${task_host[@]+"${task_host[@]}"} --prefix="$task_oc" --disable-assembly --disable-cxx --disable-static --enable-shared --with-pic > configure.log 2>&1
    task_no_runpath; build
    # llvm-mingw's libtool names GMP's import library libgmp.lib; nettle and
    # GnuTLS link -lgmp, which looks for libgmp.dll.a.
    if [[ -f "$task_oc/lib/libgmp.lib" ]]; then cp "$task_oc/lib/libgmp.lib" "$task_oc/lib/libgmp.dll.a"; fi
    # It also installs its DLL under lib/ (where libgmp.lib links to it),
    # not bin/ with the others.
    if [[ -f "$task_oc/lib/libgmp-10.dll" ]]; then mkdir -p "$task_oc/bin" && cp "$task_oc/lib/libgmp-10.dll" "$task_oc/bin/"; fi
    cd ../nettle-3.10.2
    ./configure ${task_host[@]+"${task_host[@]}"} --prefix="$task_oc" --libdir="$task_oc/lib" --disable-assembler --disable-fat --disable-openssl \
      --disable-documentation --disable-static --with-include-path="$task_oc/include" --with-lib-path="$task_oc/lib" > configure.log 2>&1
    build
    cd ../gnutls-3.8.13
    ./configure ${task_host[@]+"${task_host[@]}"} --prefix="$task_oc" --disable-static --enable-shared --disable-doc --disable-tools \
      --disable-tests --disable-cxx --disable-nls --disable-libdane --disable-hardware-acceleration \
      --disable-padlock --enable-threads=$task_threads --with-included-libtasn1 --with-included-unistring \
      --without-p11-kit --without-tpm --without-tpm2 --without-idn --without-zlib --without-brotli \
      --without-zstd --with-system-priority-file= --with-default-trust-store-file= \
      --with-default-trust-store-dir= > configure.log 2>&1
    task_no_runpath; build
    cd ../libxml2-2.15.4
    ./configure ${task_host[@]+"${task_host[@]}"} --prefix="$task_oc" --disable-static --enable-shared --without-python --without-iconv \
      --without-icu --without-zlib --without-http --without-modules > configure.log 2>&1
    task_no_runpath; build
    cd ../zlib-1.3.2
    if [[ "$task_target" == windows-x86_64 ]]; then
      make -f win32/Makefile.gcc PREFIX=$task_triple- SHARED_MODE=1 BINARY_PATH="$task_oc/bin" \
        INCLUDE_PATH="$task_oc/include" LIBRARY_PATH="$task_oc/lib" install > build.log 2>&1
    else
      ./configure --prefix="$task_oc" --shared > configure.log 2>&1
      build
    fi
    cd ../openconnect-9.21
    for task_patch in "$task_fixture"/patches/*.patch; do "$task_patch_tool" --batch --fuzz=0 -p1 -i "$task_patch"; done > patch.log
    CPPFLAGS="-DTACHIAI_CERTIFICATE_ONLY -I$task_oc/include" ./configure ${task_host[@]+"${task_host[@]}"} --prefix="$task_oc" \
      --disable-nls --disable-flask-tests --disable-vhost-net --disable-static --enable-shared \
      --without-lz4 --without-libproxy --without-stoken --without-libpcsclite --without-libpskc \
      --without-gssapi --with-gnutls --without-openssl --with-gnutls-tss2=no --with-external-browser=no \
      --with-vpnc-script=/unavailable/tachiai-no-scripts \
      --with-default-gnutls-priority='NORMAL:-VERS-ALL:+VERS-TLS1.3:+VERS-TLS1.2:%COMPAT' > configure.log 2>&1
    task_no_runpath
    make -j "$task_jobs" libopenconnect.la > build.log 2>&1
    make install-libLTLIBRARIES install-includeHEADERS > install.log 2>&1
    task_adapter=("${CC:-cc}" -std=c11 -Wall -Wextra -Werror -Wpedantic -fPIC -O2 -g
      -I "$task_oc/include" -I "$task_fixture" "$task_fixture/adapter.c" "$task_fixture/memory_file.c"
      -L "$task_oc/lib" -lopenconnect -lgnutls -pthread)
    case "$task_target" in
      linux-x86_64)
        "${task_adapter[@]}" -shared $task_link_libs -Wl,--no-undefined -Wl,-soname,libtachiai_openconnect.so \
          -o "$task_oc/lib/libtachiai_openconnect.so" ;;
      darwin-arm64)
        task_rpath_names
        "${task_adapter[@]}" -dynamiclib -Wl,-undefined,error -install_name @rpath/libtachiai_openconnect.dylib \
          -o "$task_oc/lib/libtachiai_openconnect.dylib"
        codesign --force --sign - "$task_oc/lib/libtachiai_openconnect.dylib" ;;
      windows-x86_64)
        # Its own pthreads statically, so it needs no winpthread DLL.
        "${task_adapter[@]}" -I "$task_bridge/native" "$task_bridge/native/packet_pipe.c" -shared \
          -Wl,--out-implib,"$task_oc/lib/libtachiai_openconnect.dll.a" -lws2_32 -lbcrypt -ladvapi32 \
          -Wl,-Bstatic -lwinpthread -Wl,-Bdynamic -o "$task_oc/bin/libtachiai_openconnect.dll" ;;
    esac
  )
  printf '%s\n' "$task_inputs" > "$task_oc/inputs.txt"
fi

# --- OpenVPN3 and its static dependencies -----------------------------------
if [[ "$(cat "$task_ovpn/inputs.txt" 2>/dev/null || true)" != "$task_inputs" ]]; then
  rm -rf "$task_ovpn" "$task_sources/openvpn"
  mkdir -p "$task_ovpn" "$task_sources/openvpn"
  for task_name in openvpn3 asio openssl fmt lz4; do
    mkdir -p "$task_sources/openvpn/$task_name"
    tar -xzf "$task_downloads/$task_name.tar.gz" --strip-components=1 -C "$task_sources/openvpn/$task_name"
  done
  # Desktop: no gateway hardware address reported (all), and on Windows packets
  # over a pipe handle.
  "$task_patch_tool" --batch --fuzz=0 -p1 -d "$task_sources/openvpn/openvpn3" -i "$task_bridge/native/openvpn3-desktop.patch" > /dev/null
  (
    cd "$task_sources/openvpn"
    mkdir -p openssl-build && cd openssl-build
    env -u CC -u CXX -u AR -u RANLIB perl ../openssl/Configure "${task_openssl_args[@]}" -fPIC no-shared no-tests no-apps no-legacy no-engine no-dso \
      no-module no-autoload-config --prefix="$task_ovpn" --libdir=lib > configure.log 2>&1
    make -j "$task_jobs" > build.log 2>&1
    make install_sw > install.log 2>&1
  )
  task_cmake=(-G 'Unix Makefiles' -DCMAKE_BUILD_TYPE=Release -DCMAKE_POSITION_INDEPENDENT_CODE=ON
    -DCMAKE_INSTALL_PREFIX="$task_ovpn" -DCMAKE_INSTALL_LIBDIR=lib)
  if [[ "$task_target" == windows-x86_64 ]]; then
    task_cmake+=(-DCMAKE_SYSTEM_NAME=Windows -DCMAKE_C_COMPILER="$CC" -DCMAKE_CXX_COMPILER="$CXX" -DCMAKE_RC_COMPILER="$WINDRES")
  fi
  cmake -S "$task_sources/openvpn/fmt" -B "$task_sources/openvpn/fmt-build" "${task_cmake[@]}" \
    -DFMT_TEST=OFF -DFMT_DOC=OFF -DFMT_INSTALL=ON -DBUILD_SHARED_LIBS=OFF > /dev/null
  cmake --build "$task_sources/openvpn/fmt-build" --parallel "$task_jobs" > /dev/null
  cmake --install "$task_sources/openvpn/fmt-build" > /dev/null
  cmake -S "$task_sources/openvpn/lz4/build/cmake" -B "$task_sources/openvpn/lz4-build" "${task_cmake[@]}" \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -DLZ4_BUILD_CLI=OFF -DBUILD_SHARED_LIBS=OFF -DBUILD_STATIC_LIBS=ON \
    -DLZ4_POSITION_INDEPENDENT_LIB=ON > /dev/null
  cmake --build "$task_sources/openvpn/lz4-build" --parallel "$task_jobs" > /dev/null
  cmake --install "$task_sources/openvpn/lz4-build" > /dev/null
  cmake -S "$task_bridge/native" -B "$task_sources/openvpn/adapter-build" "${task_cmake[@]}" \
    -DOPENVPN3_SOURCE_DIR="$task_sources/openvpn/openvpn3" -DASIO_SOURCE_DIR="$task_sources/openvpn/asio" \
    -DTACHIAI_OPENVPN_DEPENDENCY_PREFIX="$task_ovpn" -DTACHIAI_OPENVPN_TESTS=OFF > /dev/null
  cmake --build "$task_sources/openvpn/adapter-build" --parallel "$task_jobs" > /dev/null
  cp "$task_sources/openvpn/adapter-build/libtachiai_openvpn.a" "$task_ovpn/lib/"
  printf '%s\n' "$task_inputs" > "$task_ovpn/inputs.txt"
fi

# --- The sidecar ------------------------------------------------------------
rm -rf "$task_out"
mkdir -p "$task_out/licenses"
(
  cd "$task_bridge"
  export CGO_ENABLED=1 CGO_CFLAGS="-I$task_oc/include"
  export CGO_LDFLAGS="-L$task_oc/lib -L$task_ovpn/lib $task_link_libs $task_sidecar_rpath"
  if [[ "$task_target" == windows-x86_64 ]]; then export GOOS=windows GOARCH=amd64; fi
  go build -trimpath -ldflags='-s -w' -tags=openvpn_validation,openconnect_validation,tachiai_desktop \
    -o "$task_out/route-sidecar-native$task_exe" ./cmd/route-sidecar
  if [[ "$task_target" == windows-x86_64 ]]; then
    # The native route engine tests, for a Windows machine to run.
    rm -rf "${task_tests:?}"
    mkdir -p "$task_tests"
    go test -c -trimpath -tags=openvpn_validation,openconnect_validation,tachiai_desktop -o "$task_tests/routebridge.test.exe" .
    go test -c -trimpath -tags=openvpn_validation,openconnect_validation,tachiai_desktop -o "$task_tests/route-sidecar.test.exe" ./cmd/route-sidecar
  fi
)
# The shared libraries under the names the dynamic linker asks for.
case "$task_target" in
  linux-x86_64)
    for task_name in $(readelf -d "$task_out/route-sidecar-native" "$task_oc/lib/"lib*.so* 2>/dev/null |
      sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort -u); do
      if [[ -e "$task_oc/lib/$task_name" ]]; then
        cp -L "$task_oc/lib/$task_name" "$task_out/"
        strip --strip-debug "$task_out/$task_name"
      fi
    done ;;
  darwin-arm64)
    for task_name in $(otool -L "$task_out/route-sidecar-native" "$task_oc/lib/"*.dylib |
      awk '$1 ~ /^@rpath\// { sub(/^@rpath\//, "", $1); print $1 }' | sort -u); do
      cp -L "$task_oc/lib/$task_name" "$task_out/"
      strip -S "$task_out/$task_name"
      codesign --force --sign - "$task_out/$task_name"
    done ;;
  windows-x86_64)
    # Every DLL it imports that this build made, transitively, beside it.
    task_pending=("$task_out/route-sidecar-native.exe")
    while [[ ${#task_pending[@]} -gt 0 ]]; do
      task_binary="${task_pending[0]}" task_pending=("${task_pending[@]:1}")
      for task_name in $(llvm-objdump -p "$task_binary" | sed -n 's/^ *DLL Name: //p'); do
        if [[ -f "$task_oc/bin/$task_name" && ! -e "$task_out/$task_name" ]]; then
          cp "$task_oc/bin/$task_name" "$task_out/"
          $STRIP --strip-debug "$task_out/$task_name"
          task_pending+=("$task_out/$task_name")
        fi
      done
    done
    cp "$task_out/"*.dll "$task_tests/" ;;
esac

# --- Checks -----------------------------------------------------------------
case "$task_target" in
  linux-x86_64)
    readelf -d "$task_out/route-sidecar-native" | grep -q 'Library rpath: \[\$ORIGIN\]'
    for task_library in "$task_out"/lib*.so*; do
      if readelf -d "$task_library" | grep -Eq '\((RPATH|RUNPATH)\)'; then
        echo "Unexpected runpath in $task_library" >&2; exit 1
      fi
    done
    # Every library resolves beside the sidecar, and nothing else outside glibc.
    ldd "$task_out/route-sidecar-native" | awk -v dir="$task_out" '
      / => / { if (index($3, dir "/") != 1 && $1 !~ /^(libc|libm|libpthread|libdl|librt|libresolv|libgcc_s|libstdc\+\+|ld-linux-x86-64)\.so/) { print "Unexpected library: " $0; bad = 1 } }
      /not found/ { print "Missing library: " $0; bad = 1 }
      END { exit bad }' ;;
  darwin-arm64)
    otool -l "$task_out/route-sidecar-native" | grep -A2 LC_RPATH | grep -q 'path @executable_path '
    # Everything is either beside the sidecar (@rpath) or part of macOS, and
    # no library carries an rpath of its own.
    for task_binary in "$task_out/route-sidecar-native" "$task_out"/*.dylib; do
      otool -L "$task_binary" | awk -v self="$task_binary" 'NR > 1 && $1 !~ /^(@rpath\/|\/usr\/lib\/|\/System\/Library\/)/ { print "Unexpected library in " self ": " $1; bad = 1 } END { exit bad }'
      [[ "$task_binary" == */route-sidecar-native ]] || ! otool -l "$task_binary" | grep -q LC_RPATH
      codesign --verify "$task_binary"
    done ;;
  windows-x86_64)
    # Beside it, or part of Windows; no toolchain runtime DLL.
    for task_binary in "$task_out/route-sidecar-native.exe" "$task_out"/*.dll; do
      for task_name in $(llvm-objdump -p "$task_binary" | sed -n 's/^ *DLL Name: //p'); do
        [[ -e "$task_out/$task_name" ]] && continue
        case "${task_name,,}" in
          kernel32.dll|advapi32.dll|ws2_32.dll|bcrypt.dll|crypt32.dll|iphlpapi.dll|user32.dll|ole32.dll|rpcrt4.dll|shell32.dll|ntdll.dll|secur32.dll|ncrypt.dll|winmm.dll|api-ms-win-*|ucrtbase.dll) ;;
          *) echo "Unexpected DLL in $task_binary: $task_name" >&2; exit 1 ;;
        esac
      done
    done ;;
esac
if [[ "$task_target" != windows-x86_64 ]]; then
  test "$("$task_out/route-sidecar-native" --kinds)" = '{"kinds":["http-connect","openconnect","openvpn","socks5","wireguard"]}'
  python3 "$task_root/scripts/tests/desktop-native-sidecar-smoke.py" "$task_out/route-sidecar-native"
fi
# TACHIAI_NATIVE_TESTS=1: the native-tagged route engine tests, against these
# libraries. OpenConnect runs against an in-process gateway; the OpenVPN
# fixture tests need fixtures this script does not create and skip.
if [[ "${TACHIAI_NATIVE_TESTS:-}" == 1 && "$task_target" != windows-x86_64 ]]; then
  (
    cd "$task_bridge"
    export CGO_ENABLED=1 CGO_CFLAGS="-I$task_oc/include"
    export CGO_LDFLAGS="-L$task_oc/lib -L$task_ovpn/lib $task_link_libs -Wl,-rpath,$task_oc/lib"
    # The libraries carry no runpath; on Linux the loader finds their own
    # dependencies through LD_LIBRARY_PATH, which a test binary's runpath
    # would not cover.
    LD_LIBRARY_PATH="$task_oc/lib" go test -trimpath -tags=openvpn_validation,openconnect_validation,tachiai_desktop . ./cmd/route-sidecar
  )
fi

# --- Licenses and corresponding source -------------------------------------
# The same notices Android packages, without the NDK's, and the desktop
# relinking notes.
cp "$task_bridge/THIRD-PARTY-NOTICES.md" "$task_root/apps/desktop/NATIVE-RELINKING.md" "$task_out/licenses/"
for task_license in "$task_bridge/licenses/"*.txt; do
  [[ "${task_license##*/}" == NDK* ]] || cp "$task_license" "$task_out/licenses/"
done
mkdir -p "$task_out/licenses/openconnect"
cp "$task_fixture/COPYING.LGPL" "$task_out/licenses/openconnect/OPENCONNECT-LGPL-2.1.txt"
cp "$task_fixture/notices/"*.txt "$task_out/licenses/openconnect/"
task_companion="$task_work/companion/tachiai-$task_target-native-source"
rm -rf "$task_work/companion"
mkdir -p "$task_companion/downloads" "$task_companion/recipes"
cp "$task_downloads/"*.tar.* "$task_companion/downloads/"
(
  cd "$task_root"
  tar -cf - scripts/build-desktop-natives.sh apps/android/openconnect-fixture/sources.tsv \
    apps/android/openconnect-fixture/patches/*.patch apps/android/openconnect-fixture/adapter.[ch] \
    apps/android/openconnect-fixture/memory_file.[ch] apps/android/openconnect-fixture/fetch-sources.sh \
    apps/android/routebridge/native/sources.tsv apps/android/routebridge/native/CMakeLists.txt \
    apps/android/routebridge/native/adapter.cpp apps/android/routebridge/native/adapter.h \
    apps/android/routebridge/native/packet_pipe.c apps/android/routebridge/native/packet_pipe.h \
    apps/android/routebridge/native/openvpn3-desktop.patch \
    apps/desktop/NATIVE-RELINKING.md | tar -xf - -C "$task_companion/recipes"
)
printf '%s\n' "$task_inputs" > "$task_companion/build-inputs.txt"
(cd "$task_out" && sha256sum route-sidecar-native* $(ls | grep -E '\.(so|dylib|dll)' || true)) > "$task_companion/artifacts.sha256"
tar -C "$task_work/companion" -cJf "$task_root/apps/desktop/build/native/tachiai-$task_target-native-source.tar.xz" \
  "tachiai-$task_target-native-source"
printf 'Desktop natives for %s: %s\n' "$task_target" "$task_out"
