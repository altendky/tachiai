#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Download and unpack the translator's pinned C++ sources (#1751).

Reads packages/translator/bergamot-sources.json: each component is a source
archive at a pinned commit or release, checked against its SHA-256 before it
is unpacked at its `path` under the output directory (default
build/bergamot/source). Archives are kept in build/bergamot/downloads, so a
second run needs no network. The output is replaced when the pins change; a
stamp holding the pins marks a complete tree, which packages/translator/build.rs
checks before it compiles.
"""

import argparse
import hashlib
import json
import shutil
import tarfile
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PINS = ROOT / "packages/translator/bergamot-sources.json"
STAMP = ".tachiai-sources.json"


def download(url: str, sha256: str, downloads: Path) -> Path:
    target = downloads / f"{sha256}-{url.rsplit('/', 1)[-1]}"
    if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() == sha256:
        return target
    downloads.mkdir(parents=True, exist_ok=True)
    partial = target.with_suffix(target.suffix + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "tachiai-build"})
    with urllib.request.urlopen(request, timeout=120) as response, partial.open("wb") as output:
        shutil.copyfileobj(response, output)
    actual = hashlib.sha256(partial.read_bytes()).hexdigest()
    if actual != sha256:
        partial.unlink()
        raise RuntimeError(f"{url}: SHA-256 {actual}, expected {sha256}")
    partial.replace(target)
    return target


def unpack(archive: Path, destination: Path, only: list[str] | None) -> None:
    """Unpack below the archive's single top directory, keeping only the given
    paths (a trailing slash keeps a directory)."""
    with tarfile.open(archive) as source:
        members = []
        for member in source.getmembers():
            parts = member.name.split("/", 1)
            if len(parts) < 2 or not parts[1]:
                continue
            relative = parts[1]
            if only and not any(
                relative == keep.rstrip("/") or (keep.endswith("/") and relative.startswith(keep))
                for keep in only
            ):
                continue
            member.name = relative
            members.append(member)
        destination.mkdir(parents=True, exist_ok=True)
        source.extractall(destination, members=members, filter="data")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "build/bergamot/source")
    parser.add_argument("--downloads", type=Path, default=ROOT / "build/bergamot/downloads")
    arguments = parser.parse_args()
    pins = PINS.read_text()
    output = arguments.output.resolve()
    stamp = output / STAMP
    if stamp.exists() and stamp.read_text() == pins:
        print(f"Bergamot sources are current in {output}")
        return
    components = json.loads(pins)["components"]
    archives = [
        (component, download(component["url"], component["sha256"], arguments.downloads.resolve()))
        for component in components
    ]
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
        tree = Path(scratch) / "source"
        for component, archive in archives:
            unpack(archive, tree / component["path"], component.get("only"))
        (tree / STAMP).write_text(pins)
        if output.exists():
            shutil.rmtree(output)
        tree.rename(output)
    print(f"Unpacked {len(components)} Bergamot source archives into {output}")


if __name__ == "__main__":
    main()
