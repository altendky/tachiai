#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Download and unpack the text recognizer's pinned ONNX Runtime (#1751).

Reads packages/ocr/onnxruntime-binaries.json: each target's static library
archive (a raw LZMA2-compressed tar holding libonnxruntime.a) and the license
texts, each checked against its SHA-256 before it is used. Libraries are
unpacked at build/onnxruntime/<target>/libonnxruntime.a and the texts kept at
their `path` under build/onnxruntime/texts. Pass targets to fetch only their
libraries (default: the host's, x86_64-unknown-linux-gnu). Downloads are kept
in build/onnxruntime/downloads, so a second run needs no network. A stamp
holding the pins marks each complete directory, which packages/ocr/build.rs
checks before it links.

With --shared, the targets are desktop targets (linux-x86_64, darwin-arm64,
windows-x86_64) and each gets the shared library the desktop text engine
loads at run time (#950), taken from Microsoft's pinned release archive and
written at build/onnxruntime/shared/<target>/<name>.
"""

import argparse
import hashlib
import io
import json
import lzma
import shutil
import tarfile
import tempfile
import zipfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PINS = ROOT / "packages/ocr/onnxruntime-binaries.json"
STAMP = ".tachiai-onnxruntime.json"
# The archives are LZMA2 streams with a 64 MiB dictionary, as ort-sys reads them.
DICTIONARY = 1 << 26


def download(url: str, sha256: str, downloads: Path) -> Path:
    target = downloads / f"{sha256}-{url.rsplit('/', 1)[-1]}"
    if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() == sha256:
        return target
    downloads.mkdir(parents=True, exist_ok=True)
    partial = target.with_suffix(target.suffix + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "tachiai-build"})
    with urllib.request.urlopen(request, timeout=300) as response, partial.open("wb") as output:
        shutil.copyfileobj(response, output)
    actual = hashlib.sha256(partial.read_bytes()).hexdigest()
    if actual != sha256:
        partial.unlink()
        raise RuntimeError(f"{url}: SHA-256 {actual}, expected {sha256}")
    partial.replace(target)
    return target


def unpack_library(archive: Path, destination: Path) -> None:
    """Writes the archive's single member, libonnxruntime.a."""
    decompressor = lzma.LZMADecompressor(
        format=lzma.FORMAT_RAW, filters=[{"id": lzma.FILTER_LZMA2, "dict_size": DICTIONARY}]
    )
    data = decompressor.decompress(archive.read_bytes())
    with tarfile.open(fileobj=io.BytesIO(data)) as source:
        members = [member for member in source.getmembers() if member.isfile()]
        if [member.name for member in members] != ["libonnxruntime.a"]:
            raise RuntimeError(f"{archive.name}: expected only libonnxruntime.a")
        library = source.extractfile(members[0])
        assert library is not None
        destination.mkdir(parents=True, exist_ok=True)
        (destination / "libonnxruntime.a").write_bytes(library.read())


def unpack_shared(archive: Path, member: str, destination: Path) -> None:
    """Writes the release archive's one shared library `member` at `destination`."""
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as source:
            data = source.read(member)
    else:
        with tarfile.open(archive) as source:
            library = source.extractfile(member)
            if library is None:
                raise RuntimeError(f"{archive.name}: {member} is not a file")
            data = library.read()
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(data)
    destination.chmod(0o755)


def replace(output: Path, fill) -> None:
    """Builds a directory beside `output` and swaps it in once complete."""
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
        tree = Path(scratch) / "tree"
        tree.mkdir()
        fill(tree)
        if output.exists():
            shutil.rmtree(output)
        tree.rename(output)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", nargs="*", default=["x86_64-unknown-linux-gnu"])
    parser.add_argument("--output", type=Path, default=ROOT / "build/onnxruntime")
    parser.add_argument("--shared", action="store_true", help="fetch desktop targets' shared libraries")
    arguments = parser.parse_args()
    text = PINS.read_text()
    pins = json.loads(text)
    output = arguments.output.resolve()
    downloads = output / "downloads"
    libraries = {library["target"]: library for library in pins["libraries"]}

    texts = output / "texts"
    if not (texts / STAMP).exists() or (texts / STAMP).read_text() != text:
        fetched = [(entry, download(entry["url"], entry["sha256"], downloads)) for entry in pins["texts"]]

        def fill_texts(tree: Path) -> None:
            for entry, path in fetched:
                target = tree / entry["path"]
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, target)
            (tree / STAMP).write_text(text)

        replace(texts, fill_texts)

    if arguments.shared:
        shared = {library["target"]: library for library in pins["shared"]}
        for target in arguments.targets:
            if target not in shared:
                raise SystemExit(f"No shared ONNX Runtime is pinned for {target}")
            directory = output / "shared" / target
            if (directory / STAMP).exists() and (directory / STAMP).read_text() == text:
                print(f"ONNX Runtime is current in {directory}")
                continue
            library = shared[target]
            archive = download(library["url"], library["sha256"], downloads)

            def fill_shared(tree: Path, archive: Path = archive, library: dict = library) -> None:
                unpack_shared(archive, library["member"], tree / library["name"])
                (tree / STAMP).write_text(text)

            replace(directory, fill_shared)
            print(f"Unpacked ONNX Runtime {pins['version']}'s shared library for {target} into {directory}")
        return

    for target in arguments.targets:
        if target not in libraries:
            print(f"No ONNX Runtime is pinned for {target}; its library is built without it")
            continue
        directory = output / target
        if (directory / STAMP).exists() and (directory / STAMP).read_text() == text:
            print(f"ONNX Runtime is current in {directory}")
            continue
        library = libraries[target]
        archive = download(library["url"], library["sha256"], downloads)

        def fill_library(tree: Path, archive: Path = archive) -> None:
            unpack_library(archive, tree)
            (tree / STAMP).write_text(text)

        replace(directory, fill_library)
        print(f"Unpacked ONNX Runtime {pins['version']} for {target} into {directory}")


if __name__ == "__main__":
    main()
