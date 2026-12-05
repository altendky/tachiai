#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Write routebridge's SOURCES.md: where its native sources are published (#879).

    android-source-notice.py <output file>

Releases do not re-host the sources. The notice lists each pinned upstream
archive where its project publishes it, with its SHA-256, and names the commit
of this repository the build came from, which holds Tachiai's application,
patches, adapters and build recipes.
"""

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPOSITORY = "https://github.com/altendky/tachiai"


def archives() -> list[tuple[str, str, str]]:
    rows = []
    for line in (ROOT / "apps/android/openconnect-fixture/sources.tsv").read_text().splitlines():
        archive, url, digest = line.split("\t")
        rows.append((archive, url, digest))
    for line in (ROOT / "apps/android/routebridge/native/sources.tsv").read_text().splitlines():
        name, repository, commit, digest = line.split("\t")
        # scripts/build-android-openvpn.sh downloads the same URL.
        rows.append((f"{name} at {commit}", f"https://codeload.github.com/{repository}/tar.gz/{commit}", digest))
    return rows


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("usage: android-source-notice.py <output file>")
    try:
        commit = subprocess.check_output(["git", "-C", str(ROOT), "rev-parse", "HEAD"], text=True).strip()
    except (OSError, subprocess.CalledProcessError):
        commit = ""
    if re.fullmatch(r"[0-9a-f]{40}", commit):
        repository = (
            "Tachiai's application, patches, adapters and build recipes are in its public repository "
            f"at commit `{commit}`, which this build came from: {REPOSITORY}/tree/{commit}"
        )
    else:
        repository = (
            f"Tachiai's application, patches, adapters and build recipes are in its public repository, "
            f"{REPOSITORY}, at the commit this local build came from, which git could not name."
        )
    lines = [
        "# Where the sources are",
        "",
        "Tachiai does not re-host these sources. Each project publishes its own",
        "archive; this build used the pinned versions below, and its recipes check",
        "each archive's SHA-256 before use.",
        "",
        "| Archive | Published at | SHA-256 |",
        "|---|---|---|",
        *(f"| {archive} | {url} | `{digest}` |" for archive, url, digest in archives()),
        "",
        "GitHub generates the `codeload.github.com` archives from the named commit",
        "and does not guarantee their bytes stay identical, so one may stop matching",
        "its SHA-256; the source is that commit of the project's repository.",
        "",
        repository,
        "There, `scripts/build-android-routebridge.sh`, `scripts/build-android-openconnect.sh`",
        "and `scripts/build-android-openvpn.sh` are the build recipes;",
        "`apps/android/openconnect-fixture/` holds the OpenConnect patches and adapter;",
        "and `apps/android/routebridge/` holds the Go bridge and the OpenVPN adapter.",
        "",
        "`RELINKING.md` explains how to replace or rebuild the native libraries, and",
        "`native-build/` records each ABI's native build inputs and library hashes.",
        "",
    ]
    Path(sys.argv[1]).write_text("\n".join(lines))


if __name__ == "__main__":
    main()
