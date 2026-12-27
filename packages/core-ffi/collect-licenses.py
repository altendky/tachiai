#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Retain registry license/notice texts from the locked core dependency graph.

Collects the crates the given workspace packages depend on when built for the
given platforms: the Android native library (tachiai-core-ffi for the Android
ABIs), the Apple slices, or the WebAssembly modules the web interface and the
desktop app ship (tachiai-core-web and tachiai-model-web for
wasm32-unknown-unknown). Fails on a crate without a license text, or whose
license the policy in scripts/license-policy.json does not allow (#879).
"""

import argparse
import json
import re
import shutil
import subprocess
from pathlib import Path


def license_allowed(expression: str | None, allowed: set[str]) -> bool:
    """Whether some choice the SPDX expression offers uses only allowed licenses.

    Cargo's legacy "A/B" means A OR B; "A WITH B" is one license. The same
    rules as scripts/license-policy.mjs.
    """
    if not expression:
        return False
    tokens = re.findall(r"\(|\)|[^\s()]+", expression.replace("/", " OR "))
    position = 0

    def take() -> str:
        nonlocal position
        if position >= len(tokens):
            raise ValueError("unexpected end")
        position += 1
        return tokens[position - 1]

    def peek() -> str | None:
        return tokens[position] if position < len(tokens) else None

    def atom() -> bool:
        if peek() == "(":
            take()
            value = either()
            if take() != ")":
                raise ValueError("unbalanced")
            return value
        name = take()
        if name in {"AND", "OR", "WITH", ")"}:
            raise ValueError(f"unexpected {name}")
        if peek() == "WITH":
            take()
            name += " WITH " + take()
        return name in allowed

    def both() -> bool:
        value = atom()
        while peek() == "AND":
            take()
            value = atom() and value
        return value

    def either() -> bool:
        value = both()
        while peek() == "OR":
            take()
            value = both() or value
        return value

    try:
        value = either()
    except ValueError:
        return False
    return position == len(tokens) and value


def main() -> None:
    root = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    # The defaults are the Android and web packaging, which share one tree.
    parser.add_argument(
        "--platform", action="append",
        help="Rust target triple whose dependencies ship (repeatable; default aarch64-linux-android)",
    )
    parser.add_argument(
        "--package", action="append",
        help="Workspace package the application links (repeatable; default the FFI and web packages)",
    )
    parser.add_argument(
        "--output", type=Path, default=root / "build/core/licenses",
        help="Directory to hold tachiai-core-licenses/ (default build/core/licenses)",
    )
    parser.add_argument(
        "--translator", action="store_true",
        help="The library links the shared translator: also retain its C++ components' texts",
    )
    parser.add_argument(
        "--script-page", action="store_true",
        help="The library links the page without a browser (#1980): also retain QuickJS-ng's text",
    )
    parser.add_argument(
        "--ocr", action="store_true",
        help="The library links the shared text recognizer: also retain ONNX Runtime's and the models' texts",
    )
    parser.add_argument(
        "--ocr-shared", metavar="TARGET",
        help="The desktop text engine for TARGET ships ONNX Runtime's pinned shared library: retain the same texts",
    )
    arguments = parser.parse_args()
    policy = json.loads((root / "scripts/license-policy.json").read_text())
    allowed = set(policy["anywhere"])
    platforms = arguments.platform or ["aarch64-linux-android"]
    roots = set(arguments.package or ["tachiai-core-ffi", "tachiai-core-web", "tachiai-model-web"])
    metadata = json.loads(
        subprocess.check_output(
            [
                "cargo", "metadata", "--locked", "--format-version", "1",
                *(argument for platform in platforms for argument in ("--filter-platform", platform)),
                # The text recognizer's Rust dependencies (ort) are optional.
                *(["--features", "tachiai-core-ffi/ocr"] if arguments.ocr else []),
                *(["--features", "tachiai-core-ffi/script-page"] if arguments.script_page else []),
            ],
            cwd=root,
            text=True,
        )
    )
    packages = {package["id"]: package for package in metadata["packages"]}
    nodes = {node["id"]: node for node in metadata["resolve"]["nodes"]}
    pending = [package["id"] for package in packages.values() if package["name"] in roots]
    missing = roots - {packages[identity]["name"] for identity in pending}
    if missing:
        raise RuntimeError(f"Unknown packages: {', '.join(sorted(missing))}")
    selected = set()
    while pending:
        identity = pending.pop()
        if identity in selected:
            continue
        package = packages[identity]
        if any("proc-macro" in target["kind"] for target in package["targets"]):
            continue
        selected.add(identity)
        for dependency in nodes[identity]["deps"]:
            if any(kind["kind"] is None for kind in dependency["dep_kinds"]):
                pending.append(dependency["pkg"])

    output = arguments.output.resolve() / "tachiai-core-licenses/rust"
    # Replace only this generator's directory, never another component's assets.
    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)
    notices = [
        "Tachiai Rust core dependency notices", "",
        f"Shipped packages: {', '.join(sorted(roots))}, built for {', '.join(sorted(set(platforms)))}.",
        "Versions come from Cargo.lock. Upstream dependency sources are unmodified.",
        "The conservative dependency set may include build-tool code eliminated",
        "from a final native binary. The listed upstream sources and retained",
        "license texts apply to those components, not to Tachiai's own code.", "",
    ]
    for identity in sorted(selected, key=lambda value: (packages[value]["name"], packages[value]["version"])):
        package = packages[identity]
        if package["source"] is None:
            continue
        if not package["source"].startswith("registry+"):
            raise RuntimeError(f"Review source and notices for {package['name']}")
        if not license_allowed(package["license"], allowed):
            raise RuntimeError(
                f"{package['name']} {package['version']} is licensed {package['license']!r}, "
                "which scripts/license-policy.json does not allow"
            )
        source = Path(package["manifest_path"]).parent
        texts = {
            path for path in source.iterdir()
            if path.is_file()
            and path.name.upper().startswith(("LICENSE", "COPYING", "COPYRIGHT", "NOTICE"))
        }
        if package["license_file"]:
            explicit = (source / package["license_file"]).resolve()
            if not explicit.is_relative_to(source.resolve()):
                raise RuntimeError(f"License path outside crate: {package['name']}")
            texts.add(explicit)
        if not texts and package["license"] == "MPL-2.0" and package["name"].startswith("uniffi"):
            texts.add(root / "packages/core-ffi/licenses/UNIFFI-MPL-2.0.txt")
        # whatlang's crate archive leaves out the LICENSE its repository has at
        # the release's tag (github.com/greyblake/whatlang-rs, v0.18.0).
        if not texts and (package["name"], package["version"]) == ("whatlang", "0.18.0"):
            texts.add(root / "packages/core-ffi/licenses/WHATLANG-0.18.0-MIT.txt")
        # rquickjs's crates other than rquickjs itself leave out the LICENSE
        # their repository has (github.com/DelSkayn/rquickjs, v0.15.0); the
        # QuickJS-ng sources rquickjs-sys compiles in carry their own.
        if (package["name"], package["version"]) in {("rquickjs-core", "0.15.0"), ("rquickjs-sys", "0.15.0")}:
            texts.add(root / "packages/core-ffi/licenses/RQUICKJS-0.15.0-MIT.txt")
            if package["name"] == "rquickjs-sys":
                texts.add(source / "quickjs/LICENSE")
        if not texts:
            raise RuntimeError(f"No retained license text for {package['name']} {package['version']}")
        target = output / f"{package['name']}-{package['version']}"
        target.mkdir()
        for text in sorted(texts):
            shutil.copyfile(text, target / text.name)
        notices.extend([
            f"{package['name']} {package['version']}",
            f"Declared license: {package['license']}",
            f"Source: https://crates.io/api/v1/crates/{package['name']}/{package['version']}/download",
            f"Repository: {package['repository'] or 'See source archive'}",
            "License and notice texts: " + target.name + "/", "",
        ])
    uniffi = sorted({packages[key]["version"] for key in selected if packages[key]["name"] == "uniffi"})
    if uniffi:
        notices.extend([
            "UniFFI's unmodified MPL-2.0 source is available from the exact crate",
            f"source archive links above and https://github.com/mozilla/uniffi-rs/tree/v{uniffi[0]}.",
            "The full MPL-2.0 text retained for UniFFI comes from:",
            "https://github.com/mozilla/uniffi-rs/blob/v0.32.2/LICENSE", "",
        ])
    (output / "THIRD-PARTY-NOTICES.txt").write_text("\n".join(notices))
    own_output = output.parent / "tachiai"
    own_output.mkdir(exist_ok=True)
    for name in ("LICENSE-MIT", "LICENSE-APACHE"):
        shutil.copyfile(root / name, own_output / name)

    sysroot = Path(subprocess.check_output(["rustc", "--print", "sysroot"], text=True).strip())
    rust_docs = sysroot / "share/doc/rust"
    rust_output = output / "standard-library"
    rust_output.mkdir()
    # The pinned Rust toolchain ships attribution for linked standard-library
    # and compiler runtime code even when installed with the minimal profile.
    shutil.copyfile(rust_docs / "COPYRIGHT-library.html", rust_output / "COPYRIGHT-library.html")
    shutil.copytree(rust_docs / "licenses", rust_output / "licenses")
    print(f"Retained license/notice texts for {sum(packages[key]['source'] is not None for key in selected)} Rust dependencies")
    translator_output = output.parent / "bergamot"
    if translator_output.exists():
        shutil.rmtree(translator_output)
    if arguments.translator:
        collect_translator(root, translator_output, allowed | set(policy["pending-review"]), policy["pending-review"])
    ocr_output = output.parent / "onnxruntime"
    if ocr_output.exists():
        shutil.rmtree(ocr_output)
    if arguments.ocr or arguments.ocr_shared:
        collect_ocr(root, ocr_output, allowed | set(policy["pending-review"]), policy["pending-review"], arguments.ocr_shared)


def collect_translator(root: Path, output: Path, allowed: set[str], pending: dict[str, str]) -> None:
    """The C++ components packages/translator compiles in (#1751), from the
    unpacked pinned sources, as packages/translator/bergamot-notices.json lists them."""
    listing = json.loads((root / "packages/translator/bergamot-notices.json").read_text())
    pins = json.loads((root / "packages/translator/bergamot-sources.json").read_text())
    source = root / "build/bergamot/source"
    output.mkdir(parents=True)
    notices = [
        "Tachiai shared translator (Bergamot) notices", "",
        "C++ components compiled from these unmodified source archives, each checked by its SHA-256:",
        *(f"  {component['url']}" for component in pins["components"]), "",
        "The Mozilla Public License 2.0 covers bergamot-translator; its source is the first archive above.",
        "The license texts below apply to those components, not to Tachiai's own code.", "",
    ]
    for notice in listing["notices"]:
        if not license_allowed(notice["license"], allowed):
            raise RuntimeError(f"{notice['name']} is licensed {notice['license']!r}, which scripts/license-policy.json does not allow")
        if notice["license"] in pending:
            print(f"Pending license review: {notice['license']}: {pending[notice['license']]}")
        target = output / re.sub(r"[^a-z0-9]+", "-", notice["name"].split(" (")[0].lower()).strip("-")
        target.mkdir()
        names = []
        for text in notice["texts"]:
            path = (source / text).resolve()
            if not path.is_relative_to(source.resolve()) or not path.is_file():
                raise RuntimeError(f"Missing license text {text}; run scripts/fetch-bergamot-sources.py")
            shutil.copyfile(path, target / path.name)
            names.append(f"{target.name}/{path.name}")
        notices.extend([
            notice["name"],
            f"Declared license: {notice['license']}",
            *([f"Source: {notice['source']}"] if "source" in notice else []),
            "License and notice texts: " + ", ".join(names), "",
        ])
    (output / "THIRD-PARTY-NOTICES.txt").write_text("\n".join(notices))
    print(f"Retained license/notice texts for {len(listing['notices'])} translator components")


def collect_ocr(root: Path, output: Path, allowed: set[str], pending: dict[str, str], shared: str | None = None) -> None:
    """The prebuilt ONNX Runtime packages/ocr links and the models it reads (#1751),
    as packages/ocr/onnxruntime-notices.json lists them, with the texts
    scripts/fetch-onnxruntime.py fetched. With `shared`, a desktop target whose
    text engine ships Microsoft's shared library instead (#950)."""
    listing = json.loads((root / "packages/ocr/onnxruntime-notices.json").read_text())
    pins = json.loads((root / "packages/ocr/onnxruntime-binaries.json").read_text())
    source = root / "build/onnxruntime/texts"
    output.mkdir(parents=True)
    notices = [
        "Tachiai shared text recognizer (ONNX Runtime and PaddleOCR models) notices", "",
        *([
            f"ONNX Runtime {pins['version']}, linked statically from these prebuilt archives, each checked by its SHA-256:",
            *(f"  {library['url']} ({library['target']})" for library in pins["libraries"]),
        ] if shared is None else [
            f"ONNX Runtime {pins['version']}, Microsoft's unmodified shared library, shipped beside the text engine",
            "and loaded at run time, from this release archive, checked by its SHA-256:",
            *(f"  {library['url']} ({library['member']})" for library in pins["shared"] if library["target"] == shared),
        ]), "",
        "The PaddleOCR models are downloaded at run time and are not part of the application.",
        "The license texts below apply to those components, not to Tachiai's own code.", "",
    ]
    copied: set[str] = set()
    for notice in listing["notices"]:
        if not license_allowed(notice["license"], allowed):
            raise RuntimeError(f"{notice['name']} is licensed {notice['license']!r}, which scripts/license-policy.json does not allow")
        if notice["license"] in pending:
            print(f"Pending license review: {notice['license']}: {pending[notice['license']]}")
        for text in notice["texts"]:
            path = (source / text).resolve()
            if not path.is_relative_to(source.resolve()) or not path.is_file():
                raise RuntimeError(f"Missing license text {text}; run scripts/fetch-onnxruntime.py")
            if text not in copied:
                (output / text).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, output / text)
                copied.add(text)
        notices.extend([
            notice["name"],
            f"Declared license: {notice['license']}",
            *([f"Source: {notice['source']}"] if "source" in notice else []),
            "License and notice texts: " + ", ".join(notice["texts"]), "",
        ])
    (output / "THIRD-PARTY-NOTICES.txt").write_text("\n".join(notices))
    print(f"Retained license/notice texts for {len(listing['notices'])} text recognizer components")


if __name__ == "__main__":
    main()
