#!/usr/bin/env python3
"""Write the desktop native route components' notices (#879).

    desktop-native-notices.py <target> <output directory> <licenses directory> [<toolchain>]

scripts/build-desktop-natives.sh runs this after building
`route-sidecar-native` and gathering its shared libraries into the output
directory. It writes the licenses directory the desktop packages ship as
resources/native-licenses: THIRD-PARTY-NOTICES.md, generated from this build,
and the license texts it names.

- Go modules: those the sidecar's build information lists (`go version -m`),
  with the license files of exactly those module versions from the module
  cache, and the Go toolchain's own.
- C and C++ libraries: the pinned archives of apps/android/openconnect-fixture
  and apps/android/routebridge/native, with their reviewed license texts.
- Shared libraries: each file beside the sidecar, under the library it comes
  from.
- Windows: the llvm-mingw toolchain's runtime license files, from the
  toolchain directory given as the fourth argument.

It fails on a module, archive or library file it cannot attribute. Only the
Python standard library: it runs in the Linux build container too.
"""

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BRIDGE = ROOT / "apps/android/routebridge"
FIXTURE = ROOT / "apps/android/openconnect-fixture"
REPOSITORY = "https://github.com/altendky/tachiai"

# The sentence the desktop packaging replaces with the commit each package is
# built from (apps/desktop/packaging/desktop-notices.mjs). Keep both in step.
SOURCE_SENTENCE = (
    "Tachiai's patches, adapters and build recipe are in its public repository "
    "at the commit this package was built from."
)

# Go module path prefixes and their licenses, reviewed against the license
# files the build copies. A module outside these fails the build until its
# license is reviewed.
GO_MODULE_LICENSES = {
    "github.com/google/btree": "Apache-2.0",
    "golang.org/x/": "BSD-3-Clause",
    "golang.zx2c4.com/wintun": "MIT",
    "golang.zx2c4.com/wireguard": "MIT",
    "gvisor.dev/gvisor": "Apache-2.0 AND BSD-3-Clause",
}

# Pinned C and C++ sources: archive name prefix (sources.tsv), component,
# license, texts (under apps/android), and how the sidecar uses it.
STATIC = "linked statically into `route-sidecar-native`"
SHARED = "a shared library beside `route-sidecar-native`"
LIBRARIES = [
    ("openvpn3", "OpenVPN 3", "MPL-2.0", ["routebridge/licenses/OPENVPN3-MPL-2.0.txt"], STATIC,
     "Its root notice offers MPL-2.0; apps/android/routebridge/native/README.md documents the 2024 relicensing grant."),
    ("asio", "Asio (standalone)", "BSL-1.0", ["routebridge/licenses/ASIO-Boost-1.0.txt"], STATIC, ""),
    ("openssl", "OpenSSL", "Apache-2.0", ["routebridge/licenses/OPENSSL-Apache-2.0.txt"], STATIC, ""),
    ("fmt", "fmt", "MIT", ["routebridge/licenses/FMT-MIT.txt"], STATIC, ""),
    ("lz4", "LZ4 (library only, not its GPL tools)", "BSD-2-Clause", ["routebridge/licenses/LZ4-BSD-2-Clause.txt"], STATIC, ""),
    ("openconnect", "OpenConnect", "LGPL-2.1-only", ["openconnect-fixture/COPYING.LGPL"], SHARED,
     "Patched: apps/android/openconnect-fixture/patches, in the corresponding source."),
    ("gnutls", "GnuTLS, with its included libtasn1, libunistring, inih and crau", "LGPL-2.1-or-later",
     ["openconnect-fixture/COPYING.LGPL", "openconnect-fixture/notices/LGPL-3.0.txt", "openconnect-fixture/notices/GPL-3.0.txt",
      "openconnect-fixture/notices/inih.txt", "openconnect-fixture/notices/crau.txt"], SHARED,
     "Included libtasn1 is LGPL-2.1-or-later; libunistring is used under LGPL-3.0-or-later; inih is BSD-3-Clause; crau is MIT."),
    ("nettle", "Nettle (libnettle and libhogweed)", "LGPL-3.0-or-later OR GPL-2.0-or-later",
     ["openconnect-fixture/notices/LGPL-3.0.txt", "openconnect-fixture/notices/GPL-3.0.txt"], SHARED, "Used under LGPL-3.0-or-later."),
    ("gmp", "GMP", "LGPL-3.0-or-later OR GPL-2.0-or-later",
     ["openconnect-fixture/notices/LGPL-3.0.txt", "openconnect-fixture/notices/GPL-3.0.txt"], SHARED, "Used under LGPL-3.0-or-later."),
    ("libxml2", "libxml2", "MIT", ["openconnect-fixture/notices/libxml2.txt"], SHARED, ""),
    ("zlib", "zlib", "Zlib", ["openconnect-fixture/notices/zlib.txt"], SHARED, ""),
]

# Shipped library file names (Linux, macOS, Windows) and the archive each
# comes from; tachiai_openconnect is this repository's adapter.
LIBRARY_FILES = [
    (re.compile(r"^libtachiai_openconnect\.(so|dylib|dll)$"), None),
    (re.compile(r"^lib(openconnect)[-.]"), "openconnect"),
    (re.compile(r"^lib(gnutls)[-.]"), "gnutls"),
    (re.compile(r"^lib(nettle|hogweed)[-.]"), "nettle"),
    (re.compile(r"^lib(gmp)[-.]"), "gmp"),
    (re.compile(r"^lib(xml2)[-.]"), "libxml2"),
    (re.compile(r"^(libz\.|zlib1\.dll$)"), "zlib"),
]
LIBRARY_SUFFIX = re.compile(r"\.(so(\.\d+)*|dylib|dll)$")


def fail(message: str) -> None:
    print(f"desktop-native-notices.py: {message}", file=sys.stderr)
    sys.exit(1)


def text_name(relative: str) -> str:
    """A license text's file name in the output: the same names Android's notices used."""
    name = Path(relative).name
    return "openconnect/OPENCONNECT-LGPL-2.1.txt" if name == "COPYING.LGPL" else (
        f"openconnect/{name}" if relative.startswith("openconnect-fixture/") else name)


def pinned_versions() -> dict[str, str]:
    versions = {}
    for line in (FIXTURE / "sources.tsv").read_text().splitlines():
        archive = line.split("\t")[0]
        match = re.match(r"^([a-z0-9]+)-([0-9][0-9.]*)\.tar\.", archive)
        if not match:
            fail(f"unexpected archive name {archive}")
        versions[match.group(1)] = match.group(2)
    for line in (BRIDGE / "native/sources.tsv").read_text().splitlines():
        name, repository, commit, _hash = line.split("\t")
        versions[name] = f"{repository}@{commit}"
    return versions


def upstream_archives() -> list[tuple[str, str, str]]:
    """Each pinned upstream archive: its name, where its project publishes it, and its SHA-256."""
    archives = []
    for line in (FIXTURE / "sources.tsv").read_text().splitlines():
        archive, url, digest = line.split("\t")
        archives.append((archive, url, digest))
    for line in (BRIDGE / "native/sources.tsv").read_text().splitlines():
        name, repository, commit, digest = line.split("\t")
        # scripts/build-desktop-natives.sh downloads the same URL.
        archives.append((f"{name} at {commit}", f"https://codeload.github.com/{repository}/tar.gz/{commit}", digest))
    return archives


def go_build_info(binary: Path) -> tuple[str, list[tuple[str, str]]]:
    output = subprocess.check_output(["go", "version", "-m", str(binary)], text=True)
    toolchain = output.splitlines()[0].split(": ", 1)[1].strip()
    modules = []
    for line in output.splitlines()[1:]:
        fields = line.strip().split("\t")
        if fields[0] == "dep":
            modules.append((fields[1], fields[2]))
        elif fields[0] == "=>":
            fail(f"replaced module {fields[1]}: review its source and license")
    return toolchain, modules


def escaped(path: str) -> str:
    """A module path as the module cache stores it."""
    return re.sub(r"[A-Z]", lambda match: "!" + match.group(0).lower(), path)


def module_license(path: str) -> str:
    for prefix, license in GO_MODULE_LICENSES.items():
        if path == prefix or (prefix.endswith("/") and path.startswith(prefix)):
            return license
    fail(f"Go module {path} has no reviewed license in GO_MODULE_LICENSES")
    raise AssertionError


def main() -> None:
    if len(sys.argv) not in (4, 5):
        fail("usage: desktop-native-notices.py <target> <output directory> <licenses directory> [<toolchain>]")
    target, output, licenses = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
    toolchain_root = Path(sys.argv[4]) if len(sys.argv) == 5 else None
    if target.startswith("windows") and toolchain_root is None:
        fail("the Windows build needs its toolchain directory")
    executable = output / ("route-sidecar-native.exe" if target.startswith("windows") else "route-sidecar-native")
    versions = pinned_versions()
    if licenses.exists():
        shutil.rmtree(licenses)
    licenses.mkdir(parents=True)

    lines = [
        "# Desktop native route components",
        "",
        f"Generated by `scripts/desktop-native-notices.py` for the `{target}` build of",
        "Tachiai's route processes: `route-sidecar` and `route-dispatcher` (Go), and",
        "`route-sidecar-native` (Go with OpenVPN and OpenConnect) with the shared",
        "libraries beside it. Tachiai's own code is MIT OR Apache-2.0.",
        "",
        "## Corresponding source",
        "",
        "Tachiai does not re-host these sources. Each project publishes its own",
        "archive; this build used the pinned versions below, and its recipe checks",
        "each archive's SHA-256 before use.",
        "",
        "| Archive | Published at | SHA-256 |",
        "|---|---|---|",
    ]
    lines += [f"| {archive} | {url} | `{digest}` |" for archive, url, digest in upstream_archives()]
    lines += [
        "",
        "GitHub generates the `codeload.github.com` archives from the named commit",
        "and does not guarantee their bytes stay identical, so one may stop matching",
        "its SHA-256; the source is that commit of the project's repository.",
        "",
        SOURCE_SENTENCE,
        "There, `scripts/build-desktop-natives.sh` is the build recipe;",
        "`apps/android/openconnect-fixture/` holds the OpenConnect patches",
        "(`patches/`) and adapter (`adapter.c`, `adapter.h`, `memory_file.c`,",
        "`memory_file.h`); and `apps/android/routebridge/native/` holds",
        "`openvpn3-desktop.patch` and the OpenVPN adapter (`adapter.cpp`,",
        "`adapter.h`, `packet_pipe.c`, `packet_pipe.h`, `CMakeLists.txt`).",
        "`BUILD-INPUTS.txt` here records the recipe's exact inputs, and",
        "`ARTIFACTS.sha256` the SHA-256 of each shipped native file.",
        "`NATIVE-RELINKING.md` explains how to replace or rebuild the shared",
        "libraries.",
        "",
    ]

    # Go: the toolchain's standard library and runtime, and each module.
    toolchain, modules = go_build_info(executable)
    go_root = Path(subprocess.check_output(["go", "env", "GOROOT"], text=True).strip())
    module_cache = Path(subprocess.check_output(["go", "env", "GOMODCACHE"], text=True).strip())
    lines += [
        "## Go",
        "",
        "From the sidecar's build information (`go version -m`). The license texts",
        "are those of the exact module versions, under `go/`.",
        "",
        "| Component | Version | License | Use | License texts |",
        "|---|---|---|---|---|",
    ]
    rows = [("Go standard library and runtime", toolchain, "BSD-3-Clause", go_root, "go/go")]
    for path, version in modules:
        rows.append((path, version, module_license(path), module_cache / f"{escaped(path)}@{version}", f"go/{path}"))
    for name, version, license, source, destination in rows:
        texts = sorted(item for item in source.iterdir() if item.is_file()
                       and re.match(r"^(licen[cs]e|copying|notice|patents)", item.name, re.IGNORECASE))
        if not texts:
            fail(f"no license text for {name} {version} in {source}")
        (licenses / destination).mkdir(parents=True, exist_ok=True)
        for text in texts:
            shutil.copyfile(text, licenses / destination / text.name)
        names = ", ".join(f"`{destination}/{text.name}`" for text in texts)
        lines.append(f"| {name} | {version} | {license} | compiled into the Go route processes | {names} |")
    lines.append("")

    # C and C++: the pinned archives and their reviewed texts.
    lines += [
        "## C and C++ libraries",
        "",
        "From the pinned archives in `apps/android/openconnect-fixture/sources.tsv` and",
        "`apps/android/routebridge/native/sources.tsv`.",
        "",
        "| Component | Version | License | Use | License texts | Notes |",
        "|---|---|---|---|---|---|",
    ]
    for key, name, license, texts, use, note in LIBRARIES:
        if key not in versions:
            fail(f"no pinned source for {key}")
        names = []
        for relative in texts:
            destination = licenses / text_name(relative)
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / "apps/android" / relative, destination)
            names.append(f"`{text_name(relative)}`")
        lines.append(f"| {name} | {versions[key]} | {license} | {use} | {', '.join(dict.fromkeys(names))} | {note} |")
    unused = set(versions) - {key for key, *_ in LIBRARIES}
    if unused:
        fail(f"pinned sources without a notice: {sorted(unused)}")
    lines.append("")

    # The shared libraries this build ships, each under its source.
    lines += [
        "## Shared libraries in this build",
        "",
        "| File | Component |",
        "|---|---|",
    ]
    names = {key: name for key, name, *_ in LIBRARIES}
    for library in sorted(item.name for item in output.iterdir() if LIBRARY_SUFFIX.search(item.name)):
        for pattern, key in LIBRARY_FILES:
            if pattern.search(library):
                component = "Tachiai's OpenConnect adapter (MIT OR Apache-2.0)" if key is None else names[key]
                lines.append(f"| `{library}` | {component} |")
                break
        else:
            fail(f"shipped library {library} comes from no known source")
    lines.append("")

    if toolchain_root is not None:
        # The toolchain's own copies: LLVM's at its root, mingw-w64's (C
        # runtime and winpthreads) under each target's share/mingw32.
        texts = sorted(toolchain_root.glob("LICENSE.TXT")) + sorted(toolchain_root.glob("x86_64-w64-mingw32/share/mingw32/COPYING*"))
        if not any(text.name == "LICENSE.TXT" for text in texts) or not any("winpthreads" in text.name for text in texts) \
                or not any("runtime" in text.name for text in texts):
            fail(f"the toolchain's LLVM, mingw-w64 runtime and winpthreads license files are not all in {toolchain_root}: {texts}")
        (licenses / "toolchain").mkdir()
        names = []
        for text in texts:
            name = "LLVM-LICENSE.TXT" if text.name == "LICENSE.TXT" else text.name
            shutil.copyfile(text, licenses / "toolchain" / name)
            names.append(f"`toolchain/{name}`")
        lines += [
            "## Toolchain runtime",
            "",
            f"The {target} build is cross-compiled with {toolchain_root.name}. Its runtime",
            "code is linked statically into the executables and DLLs above.",
            "",
            "| Component | Version | License | Use | License texts |",
            "|---|---|---|---|---|",
            f"| LLVM libc++, libc++abi, libunwind and compiler-rt builtins | {toolchain_root.name} | Apache-2.0 WITH LLVM-exception "
            f"| linked statically | {names[0]} |",
            f"| mingw-w64 C runtime and winpthreads | {toolchain_root.name} | LicenseRef-mingw-w64-runtime "
            f"| linked statically; winpthreads into `libtachiai_openconnect.dll` | {', '.join(names[1:])} |",
            "",
        ]
    (licenses / "THIRD-PARTY-NOTICES.md").write_text("\n".join(lines))
    shutil.copyfile(ROOT / "apps/desktop/NATIVE-RELINKING.md", licenses / "NATIVE-RELINKING.md")
    print(json.dumps({"modules": len(modules), "libraries": len(LIBRARIES)}))


if __name__ == "__main__":
    main()
