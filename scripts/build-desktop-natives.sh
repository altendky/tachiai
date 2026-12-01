#!/usr/bin/env bash
# Builds the desktop route sidecar with OpenVPN and OpenConnect
# (route-sidecar-native) and the shared libraries it loads, for one desktop
# target, from the same pinned sources as the Android build.
#
#   scripts/build-desktop-natives.sh linux-x86_64
#
# Linux builds run in a pinned manylinux_2_28 container (AlmaLinux 8, glibc
# 2.28), so the result runs on glibc 2.28 and newer. Go comes from this
# repository's toolchain on the host, mounted read-only.
#
# Output, in apps/desktop/build/native/<target>/:
#   route-sidecar-native       finds its libraries beside it ($ORIGIN)
#   lib*.so.*                  OpenConnect and its GnuTLS chain, LGPL and
#                              replaceable; OpenVPN3, OpenSSL, fmt and LZ4
#                              are linked statically into the sidecar
#   licenses/                  license texts and RELINKING.md
# and apps/desktop/build/native/tachiai-<target>-native-source.tar.xz, the
# corresponding source and recipes for the LGPL libraries.
set -euo pipefail
trap 'echo "build-desktop-natives.sh: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
task_target="${1:?Pass a target: linux-x86_64}"
task_image='quay.io/pypa/manylinux_2_28_x86_64@sha256:d086f64cddcace250ef0f0073583c51b8298159303290a730c9f59bd91edfd2c'
case "$task_target" in
  linux-x86_64) ;;
  *) echo "Unsupported target: $task_target" >&2; exit 2 ;;
esac

task_work="$task_root/apps/desktop/build/native-work/$task_target"
task_out="$task_root/apps/desktop/build/native/$task_target"

if [[ "${2:-}" != --inside ]]; then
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

# Inside the container from here on.
export PATH="/opt/go/bin:$PATH"
task_jobs="${TACHIAI_NATIVE_JOBS:-4}"
task_fixture="$task_root/apps/android/openconnect-fixture"
task_bridge="$task_root/apps/android/routebridge"
task_downloads="$task_work/downloads"
task_sources="$task_work/sources"
task_oc="$task_work/openconnect-prefix"
task_ovpn="$task_work/openvpn-prefix"
mkdir -p "$task_downloads" "$task_sources"
test "$(ldd --version | head -n 1 | awk '{print $NF}')" = 2.28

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
  printf '%s\n' "$task_image" "$(go version)" "$(gcc --version | head -n 1)"
  rpm -q perl-IPC-Cmd perl-Time-Piece perl-Digest-SHA
  cd "$task_root"
  sha256sum scripts/build-desktop-natives.sh apps/android/openconnect-fixture/sources.tsv \
    apps/android/openconnect-fixture/patches/*.patch apps/android/openconnect-fixture/adapter.[ch] \
    apps/android/openconnect-fixture/memory_file.[ch] apps/android/routebridge/native/sources.tsv \
    apps/android/routebridge/native/CMakeLists.txt apps/android/routebridge/native/adapter.cpp \
    apps/android/routebridge/native/adapter.h
)"

# Libtool records its install directory as a runpath. These libraries must
# have none: the sidecar's $ORIGIN rpath then applies to their dependencies
# too, so they load from beside it rather than from the system.
task_no_runpath() {
  sed -i -e 's/^hardcode_libdir_flag_spec=.*/hardcode_libdir_flag_spec=""/' \
    -e 's/^hardcode_into_libs=.*/hardcode_into_libs=no/' libtool
}

# --- OpenConnect and its GnuTLS chain (shared, LGPL) -----------------------
if [[ "$(cat "$task_oc/inputs.txt" 2>/dev/null)" != "$task_inputs" ]]; then
  rm -rf "$task_oc" "$task_sources/openconnect"
  mkdir -p "$task_oc" "$task_sources/openconnect"
  while IFS=$'\t' read -r task_name _url _sha; do
    tar -xf "$task_downloads/$task_name" -C "$task_sources/openconnect"
  done < "$task_fixture/sources.tsv"
  (
    # The libraries carry no runpath, so the linker follows their own
    # dependencies through -rpath-link (link time only; nothing is embedded).
    export CFLAGS='-O2 -g -fPIC' CPPFLAGS="-I$task_oc/include" LDFLAGS="-L$task_oc/lib -Wl,-rpath-link,$task_oc/lib"
    export PKG_CONFIG_LIBDIR="$task_oc/lib/pkgconfig" PKG_CONFIG_PATH=''
    build() { make -j "$task_jobs" > build.log 2>&1; make install > install.log 2>&1; }
    cd "$task_sources/openconnect/gmp-6.3.0"
    ./configure --prefix="$task_oc" --disable-assembly --disable-cxx --disable-static --enable-shared --with-pic > configure.log 2>&1
    task_no_runpath; build
    cd ../nettle-3.10.2
    ./configure --prefix="$task_oc" --libdir="$task_oc/lib" --disable-assembler --disable-fat --disable-openssl \
      --disable-documentation --disable-static --with-include-path="$task_oc/include" --with-lib-path="$task_oc/lib" > configure.log 2>&1
    build
    cd ../gnutls-3.8.13
    ./configure --prefix="$task_oc" --disable-static --enable-shared --disable-doc --disable-tools \
      --disable-tests --disable-cxx --disable-nls --disable-libdane --disable-hardware-acceleration \
      --disable-padlock --enable-threads=posix --with-included-libtasn1 --with-included-unistring \
      --without-p11-kit --without-tpm --without-tpm2 --without-idn --without-zlib --without-brotli \
      --without-zstd --with-system-priority-file= --with-default-trust-store-file= \
      --with-default-trust-store-dir= > configure.log 2>&1
    task_no_runpath; build
    cd ../libxml2-2.15.4
    ./configure --prefix="$task_oc" --disable-static --enable-shared --without-python --without-iconv \
      --without-icu --without-zlib --without-http --without-modules > configure.log 2>&1
    task_no_runpath; build
    cd ../zlib-1.3.2
    ./configure --prefix="$task_oc" --shared > configure.log 2>&1
    build
    cd ../openconnect-9.21
    for task_patch in "$task_fixture"/patches/*.patch; do patch --batch --fuzz=0 -p1 -i "$task_patch"; done > patch.log
    CPPFLAGS="-DTACHIAI_CERTIFICATE_ONLY -I$task_oc/include" ./configure --prefix="$task_oc" \
      --disable-nls --disable-flask-tests --disable-vhost-net --disable-static --enable-shared \
      --without-lz4 --without-libproxy --without-stoken --without-libpcsclite --without-libpskc \
      --without-gssapi --with-gnutls --without-openssl --with-gnutls-tss2=no --with-external-browser=no \
      --with-vpnc-script=/unavailable/tachiai-no-scripts \
      --with-default-gnutls-priority='NORMAL:-VERS-ALL:+VERS-TLS1.3:+VERS-TLS1.2:%COMPAT' > configure.log 2>&1
    task_no_runpath
    make -j "$task_jobs" libopenconnect.la > build.log 2>&1
    make install-libLTLIBRARIES install-includeHEADERS > install.log 2>&1
    gcc -std=c11 -Wall -Wextra -Werror -Wpedantic -fPIC -shared -O2 -g \
      -I "$task_oc/include" -I "$task_fixture" "$task_fixture/adapter.c" "$task_fixture/memory_file.c" \
      -L "$task_oc/lib" -Wl,-rpath-link,"$task_oc/lib" -lopenconnect -lgnutls -pthread -Wl,--no-undefined \
      -Wl,-soname,libtachiai_openconnect.so -o "$task_oc/lib/libtachiai_openconnect.so"
  )
  printf '%s\n' "$task_inputs" > "$task_oc/inputs.txt"
fi

# --- OpenVPN3 and its static dependencies -----------------------------------
if [[ "$(cat "$task_ovpn/inputs.txt" 2>/dev/null)" != "$task_inputs" ]]; then
  rm -rf "$task_ovpn" "$task_sources/openvpn"
  mkdir -p "$task_ovpn" "$task_sources/openvpn"
  for task_name in openvpn3 asio openssl fmt lz4; do
    mkdir -p "$task_sources/openvpn/$task_name"
    tar -xzf "$task_downloads/$task_name.tar.gz" --strip-components=1 -C "$task_sources/openvpn/$task_name"
  done
  (
    cd "$task_sources/openvpn"
    mkdir -p openssl-build && cd openssl-build
    perl ../openssl/Configure linux-x86_64 -fPIC no-shared no-tests no-apps no-legacy no-engine no-dso \
      no-module no-autoload-config --prefix="$task_ovpn" --libdir=lib > configure.log 2>&1
    make -j "$task_jobs" > build.log 2>&1
    make install_sw > install.log 2>&1
  )
  task_cmake=(-G 'Unix Makefiles' -DCMAKE_BUILD_TYPE=Release -DCMAKE_POSITION_INDEPENDENT_CODE=ON
    -DCMAKE_INSTALL_PREFIX="$task_ovpn" -DCMAKE_INSTALL_LIBDIR=lib)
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
  export CGO_ENABLED=1
  export CGO_CFLAGS="-I$task_oc/include"
  # $ORIGIN as DT_RPATH, not DT_RUNPATH: it then also finds the libraries'
  # own dependencies beside the sidecar.
  export CGO_LDFLAGS="-L$task_oc/lib -L$task_ovpn/lib -Wl,-rpath-link,$task_oc/lib -Wl,-rpath,\$ORIGIN -Wl,--disable-new-dtags"
  go build -trimpath -ldflags='-s -w' -tags=openvpn_validation,openconnect_validation,tachiai_desktop \
    -o "$task_out/route-sidecar-native" ./cmd/route-sidecar
)
# The shared libraries under the names the dynamic linker asks for.
for task_soname in $(readelf -d "$task_out/route-sidecar-native" "$task_oc/lib/"lib*.so* 2>/dev/null |
  sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort -u); do
  if [[ -e "$task_oc/lib/$task_soname" ]]; then
    cp -L "$task_oc/lib/$task_soname" "$task_out/"
    strip --strip-debug "$task_out/$task_soname"
  fi
done

# --- Checks -----------------------------------------------------------------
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
  END { exit bad }'
test "$("$task_out/route-sidecar-native" --kinds)" = '{"kinds":["http-connect","openconnect","openvpn","socks5","wireguard"]}'
python3 "$task_root/scripts/tests/desktop-native-sidecar-smoke.py" "$task_out/route-sidecar-native"
# TACHIAI_NATIVE_TESTS=1: the native-tagged route engine tests, against these
# libraries. OpenConnect runs against an in-process gateway; the OpenVPN
# fixture tests need fixtures this script does not create and skip.
if [[ "${TACHIAI_NATIVE_TESTS:-}" == 1 ]]; then
  (
    cd "$task_bridge"
    export CGO_ENABLED=1 CGO_CFLAGS="-I$task_oc/include" CGO_LDFLAGS="-L$task_oc/lib -L$task_ovpn/lib -Wl,-rpath-link,$task_oc/lib"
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
  cp --parents scripts/build-desktop-natives.sh apps/android/openconnect-fixture/sources.tsv \
    apps/android/openconnect-fixture/patches/*.patch apps/android/openconnect-fixture/adapter.[ch] \
    apps/android/openconnect-fixture/memory_file.[ch] apps/android/openconnect-fixture/fetch-sources.sh \
    apps/android/routebridge/native/sources.tsv apps/android/routebridge/native/CMakeLists.txt \
    apps/android/routebridge/native/adapter.cpp apps/android/routebridge/native/adapter.h \
    apps/desktop/NATIVE-RELINKING.md "$task_companion/recipes/"
)
printf '%s\n' "$task_inputs" > "$task_companion/build-inputs.txt"
(cd "$task_out" && sha256sum route-sidecar-native lib*.so*) > "$task_companion/artifacts.sha256"
tar -C "$task_work/companion" -cJf "$task_root/apps/desktop/build/native/tachiai-$task_target-native-source.tar.xz" \
  "tachiai-$task_target-native-source"
printf 'Desktop natives for %s: %s\n' "$task_target" "$task_out"
