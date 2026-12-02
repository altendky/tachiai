#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Compare ABEMA's live public bundles with providers/abema/bundles.json.

Reads only the public https://abema.tv/ page, its rspack runtime and the
chunks the pins need, without sign-in, cookies or user details. Each pinned
role is found by the label in its content-hashed file name (for example
`framework`, `9328` or the async `8204.bundle`) in the page's script tags or
the runtime's async chunk map. The application chunk is renumbered by most
builds, so it is the one entry chunk that carries the web build configuration
(`APP_VERSION`), which also gives the live web appVersion. Every located file
must start with a chunk registration. A page or runtime whose shape is not
recognised is reported as unreadable instead of guessed.

The result is reported through one open GitHub issue: drift opens or updates
it, a later match adds a note. An unreadable page uses a separate issue. This
script never changes code; a refresh stays a reviewed pull request.
"""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "providers/abema/bundles.json"
ORIGIN = "https://abema.tv"
PAGE = ORIGIN + "/"
PREFIX = ORIGIN + "/assets/compat/"
USER_AGENT = "Mozilla/5.0 (compatible; bundle-check/1)"
TIMEOUT_SECONDS = 30
PAGE_BYTES, RUNTIME_BYTES, CHUNK_BYTES = 2 * 1024 * 1024, 256 * 1024, 8 * 1024 * 1024
MAXIMUM_CHUNKS = 12

DRIFT, CHECK = "abema-bundle-drift", "abema-bundle-check"
TITLES = {DRIFT: "ABEMA public bundles changed; refresh the pins",
          CHECK: "ABEMA bundle drift check could not read the bundle map"}
LABELS = {DRIFT: ("agent", "enhancement"), CHECK: ("agent", "bug")}
MARKER = re.compile(r"<!-- (abema-bundle-(?:drift|check)) state=(\w+) key=(\w*) -->")

FILE = re.compile(r"([0-9a-f]{16})\.([\w.-]+)\.js")
SCRIPT = re.compile(r'<script\b[^>]*?\ssrc="/assets/compat/([0-9a-f]{16}\.[\w.-]+\.js)"')
SOURCE = re.compile(r'<script\b[^>]*?\ssrc="([^"]*)"')
TITLE = re.compile(r"<title\b[^>]*>([^<]*)</title>", re.IGNORECASE)
DIRECTORY = re.compile(r"(?:https?://[\w.-]+)?/[\w./-]*")
PUBLIC_PATH = re.compile(r'\.p="/assets/compat/"')
ASYNC_MAP = re.compile(r'\.u=(\w+)=>""\+\(\{([^{}]*)\}\)\[\1\]\+"\."\+\(\(\{([^{}]*)\}\)\[\1\]\|\|\1\)\+"\.bundle\.js"')
ASYNC_DIGESTS = re.compile(r'(\d+):"([0-9a-f]{16})"')
ASYNC_NAMES = re.compile(r'(\d+):"([\w.-]+)"')
ENTRY = re.compile(r'\.O\(void 0,\[((?:"\d+",?)*)\],')
REGISTRATION = re.compile(rb'(?:"use strict";)?\(globalThis\.__LOADABLE_LOADED_CHUNKS__\|\|=\[\]\)\.push\(\[\[("?\d+"?(?:,"?\d+"?)*)\],')
BUILD = re.compile(rb'APP_VERSION:"(v\d+\.\d+\.\d+)"')


class Unreadable(Exception):
    """The page, runtime or a chunk does not have a recognised shape."""


class FetchFailed(Exception):
    """A network read failed; nothing is concluded from it."""


def label(name):
    match = FILE.fullmatch(name)
    if not match:
        raise Unreadable(f"{name!r} is not a content-hashed /assets/compat/ file name")
    return match.group(2)


def entries_of(ids):
    return re.findall(r'"(\d+)"', ids)


def described(page, files):
    """A stable summary of a page without the runtime script, to tell an error or variant page from a new layout.

    It names the title, the /assets/compat/ labels and the directories of other scripts, never file names or queries.
    """
    title = TITLE.search(page)
    title = " ".join(re.sub(r"[`<>]", "", title.group(1)).split())[:80] if title else ""
    directories = set()
    for source in SOURCE.findall(page):
        if not source.startswith("/assets/compat/"):
            path, slash, _ = re.split(r"[?#]", source, maxsplit=1)[0].rpartition("/")
            path += slash
            directories.add(path if DIRECTORY.fullmatch(path) and len(path) <= 80 else "(unrecognised)")
    listed = lambda values: ", ".join(sorted(values)[:20]) or "none"
    return (f"page title `{title}`" if title else "no page title") + \
        f"; /assets/compat/ scripts: {listed(files)}; other script directories: {listed(directories)}"


def located(page, runtime):
    """Return {label: file name} for the page's entry scripts and the runtime's async chunks, and the entry chunk IDs."""
    files = {}
    for name in SCRIPT.findall(page):
        if files.setdefault(label(name), name) != name:
            raise Unreadable(f"the page names two files labelled {label(name)!r}")
    if "app" not in files:
        raise Unreadable(f"the page has no /assets/compat/<hash>.app.js runtime script ({described(page, files)})")
    if runtime is None:
        return files, []
    if not PUBLIC_PATH.search(runtime):
        raise Unreadable('the runtime does not load chunks from "/assets/compat/"')
    maps = ASYNC_MAP.findall(runtime)
    if len(maps) != 1:
        raise Unreadable(f"expected one async chunk file map in the runtime, found {len(maps)}")
    _, digests, names = maps[0]
    if not re.fullmatch(r'(?:\d+:"[0-9a-f]{16}",?)+', digests) or not re.fullmatch(r'(?:\d+:"[\w.-]+",?)*', names):
        raise Unreadable("the runtime's async chunk file map has an unrecognised shape")
    names = dict(ASYNC_NAMES.findall(names))
    for chunk, digest in ASYNC_DIGESTS.findall(digests):
        name = f"{digest}.{names.get(chunk, chunk)}.bundle.js"
        if files.setdefault(label(name), name) != name:
            raise Unreadable(f"the page and runtime name two files labelled {label(name)!r}")
    entry = ENTRY.findall(runtime)
    if len(entry) != 1 or not entries_of(entry[0]):
        raise Unreadable(f"expected one entry chunk list in the runtime, found {len(entry)}")
    return files, entries_of(entry[0])


def wanted(manifest, page, runtime):
    """File names whose bytes the comparison needs: located pins plus numeric entry chunks."""
    files, entries = located(page, runtime)
    names = {files[label(bundle["url"][len(PREFIX):])] for bundle in manifest["bundles"]
             if bundle["role"] != "application" and label(bundle["url"][len(PREFIX):]) in files}
    names |= {files[chunk] for chunk in entries if chunk in files}
    if len(names) > MAXIMUM_CHUNKS:
        raise Unreadable(f"the comparison would read {len(names)} chunks, more than {MAXIMUM_CHUNKS}")
    return sorted(names)


def identity(name, data):
    match = REGISTRATION.match(data)
    if not match:
        raise Unreadable(f"{name} does not start with a recognised chunk registration")
    return {"file": name, "chunks": [int(value.strip(b'"')) for value in match.group(1).split(b",")],
            "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def compare(manifest, page, runtime, chunks):
    """Pure comparison of fetched texts with the manifest. Raises Unreadable on an unrecognised shape."""
    files, entries = located(page, runtime)
    carriers = {}
    for chunk in entries:
        if chunk in files and files[chunk] in chunks:
            values = set(BUILD.findall(chunks[files[chunk]]))
            if values:
                carriers[files[chunk]] = values
    if len(carriers) != 1 or len(next(iter(carriers.values()))) != 1:
        raise Unreadable("expected exactly one numeric entry chunk with one APP_VERSION build value, found "
                         + (", ".join(f"{name} {sorted(value.decode() for value in values)}"
                                      for name, values in sorted(carriers.items())) or "none"))
    application, values = next(iter(carriers.items()))
    roles = []
    for bundle in manifest["bundles"]:
        pinned = {"file": bundle["url"][len(PREFIX):], "chunks": [bundle["chunk"]], "size": bundle["size"],
                  "sha256": bundle["sha256"]}
        name = application if bundle["role"] == "application" else files.get(label(pinned["file"]))
        current = identity(name, chunks[name]) if name else None
        roles.append({"role": bundle["role"], "pinned": pinned, "current": current, "changed": current != pinned})
    version = {"pinned": manifest["appVersion"], "current": values.pop().decode()}
    drift = version["pinned"] != version["current"] or any(role["changed"] for role in roles)
    return {"status": "drift" if drift else "match", "appVersion": version, "roles": roles}


def check(manifest, fetch):
    """Fetch the page, runtime and needed chunks with fetch(url, limit) -> bytes, then compare."""
    try:
        page = fetch(PAGE, PAGE_BYTES).decode("utf-8")
        files, _ = located(page, None)
        runtime = fetch(PREFIX + files["app"], RUNTIME_BYTES).decode("utf-8")
        chunks = {name: fetch(PREFIX + name, CHUNK_BYTES) for name in wanted(manifest, page, runtime)}
        return compare(manifest, page, runtime, chunks)
    except UnicodeDecodeError as error:
        return {"status": "unreadable", "reason": f"the page or runtime is not UTF-8 ({error.reason})"}
    except Unreadable as error:
        return {"status": "unreadable", "reason": str(error)}


def fetch(url, limit, opener=urllib.request.urlopen):
    """One bounded, anonymous GET under the public origin."""
    if not url.startswith(ORIGIN + "/"):
        raise FetchFailed(f"refusing to fetch outside {ORIGIN}: {url}")
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "identity"})
    try:
        with opener(request, timeout=TIMEOUT_SECONDS) as response:
            if response.status != 200 or not response.geturl().startswith(ORIGIN + "/"):
                raise FetchFailed(f"{url}: HTTP {response.status} from {response.geturl()}")
            data = response.read(limit + 1)
    except (urllib.error.URLError, OSError) as error:
        raise FetchFailed(f"{url}: {error}") from error
    if len(data) > limit:
        raise Unreadable(f"{url} is larger than {limit} bytes")
    return data


def state_key(result):
    if result["status"] == "unreadable":
        material = result["reason"]
    else:
        material = json.dumps([result["appVersion"]["current"]] +
                              [role["current"] and [role["current"]["file"], role["current"]["sha256"]] for role in result["roles"]])
    return hashlib.sha256(material.encode()).hexdigest()[:16]


def number(value):
    return f"{value:,}"


def short(value):
    return value[:12] + "…"


def change(old, new, show=str):
    return f"{show(old)} → {show(new)}" if old != new else show(old)


def render(result, checked, run_url=None):
    """Issue/console text for a result, without the state marker."""
    footer = [f"Checked {checked}" + (f" by [this workflow run]({run_url})." if run_url else "."),
              "This check only reads the public page and never changes code. Refresh the pins with a reviewed "
              "pull request; see `docs/src/project/abema-public-bundle-analysis.md`."]
    if result["status"] == "unreadable":
        return "\n".join([
            "The daily ABEMA bundle drift check could not read the bundle map, so it did not compare the pins in "
            f"`{MANIFEST}`. It reports this instead of guessing.", "",
            f"Reason: {result['reason']}", "",
            "Review the live page and runtime shape and update `scripts/abema-bundle-drift.py`.", "", *footer, ""])
    version = result["appVersion"]
    lines = [("ABEMA's public web app no longer matches" if result["status"] == "drift" else
              "ABEMA's public web app matches") + f" the pins in `{MANIFEST}`.", "",
             f"Web `appVersion`: {change(version['pinned'], version['current'], lambda value: f'`{value}`')}", "",
             "| Role | Pinned | Live | Chunk | Bytes | SHA-256 |", "| --- | --- | --- | --- | --- | --- |"]
    for role in result["roles"]:
        pinned, current = role["pinned"], role["current"]
        if current is None:
            lines.append(f"| `{role['role']}` | `{pinned['file']}` | not referenced by the page or runtime | | | |")
            continue
        chunks = lambda value: ",".join(map(str, value))
        lines.append(f"| `{role['role']}` | `{pinned['file']}` | " +
                     (f"`{current['file']}`" if current["file"] != pinned["file"] else "unchanged") + " | " +
                     change(pinned["chunks"], current["chunks"], chunks) + " | " +
                     change(pinned["size"], current["size"], number) + " | " +
                     change(pinned["sha256"], current["sha256"], lambda value: f"`{short(value)}`") + " |")
    if result["status"] == "drift":
        live = [{"role": role["role"], "url": PREFIX + role["current"]["file"],
                 "chunk": role["current"]["chunks"][0] if len(role["current"]["chunks"]) == 1 else role["current"]["chunks"],
                 "size": role["current"]["size"], "sha256": role["current"]["sha256"]}
                for role in result["roles"] if role["changed"] and role["current"]]
        lines += ["", "Live identities of changed roles (unverified until a refresh reviews them):", "",
                  "```json", json.dumps({"appVersion": version["current"], "bundles": live}, indent=2), "```"]
    return "\n".join(lines + ["", *footer, ""])


def marked(kind, state, key, text):
    return f"<!-- {kind} state={state} key={key} -->\n{text}"


def open_issues(gh, repo):
    issues = json.loads(gh(["issue", "list", "--repo", repo, "--state", "open", "--limit", "1000",
                            "--json", "number,title,body"]))
    found = {}
    for issue in sorted(issues, key=lambda issue: issue["number"]):
        match = MARKER.search(issue.get("body") or "")
        if match and match.group(1) not in found:
            found[match.group(1)] = {"number": issue["number"], "body": issue["body"], "marker": match.group(0),
                                     "state": match.group(2), "key": match.group(3)}
    return found


def sync(result, gh, repo, checked, run_url=None):
    """Open, update or annotate at most one issue per kind. Returns the actions taken."""
    issues, actions = open_issues(gh, repo), []

    def comment(issue, text):
        gh(["issue", "comment", str(issue["number"]), "--repo", repo, "--body-file", "-"], text)
        actions.append(f"commented on #{issue['number']}")

    def edit(issue, body):
        gh(["issue", "edit", str(issue["number"]), "--repo", repo, "--body-file", "-"], body)
        actions.append(f"updated #{issue['number']}")

    def report(kind, state, note):
        key, issue = state_key(result), issues.get(kind)
        body = marked(kind, state, key, render(result, checked, run_url))
        if issue is None:
            args = ["issue", "create", "--repo", repo, "--title", TITLES[kind], "--body-file", "-"]
            for name in LABELS[kind]:
                args += ["--label", name]
            gh(args, body)
            actions.append(f"opened {kind} issue")
        elif (issue["state"], issue["key"]) != (state, key):
            edit(issue, body)
            comment(issue, f"{note} ({checked}). The description now shows the latest result.")

    def resolve(kind, state, note):
        issue = issues.get(kind)
        if issue and issue["state"] != state:
            edit(issue, issue["body"].replace(issue["marker"], f"<!-- {kind} state={state} key={issue['key']} -->", 1))
            comment(issue, f"{note} ({checked}). Leaving this open for review.")

    if result["status"] == "unreadable":
        report(CHECK, "unreadable", "The check still cannot read the bundle map, for a different reason")
        return actions
    resolve(CHECK, "readable", "The drift check could read the bundle map again")
    if result["status"] == "drift":
        report(DRIFT, "drift", "The live bundles changed again")
    else:
        resolve(DRIFT, "match", "The live bundles match the pins again")
    return actions


def run_gh(args, stdin=None):
    return subprocess.run(["gh", *args], input=stdin, text=True, capture_output=True, check=True).stdout


def main(argv=None, fetcher=fetch, gh=run_gh, environ=os.environ):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="print the comparison; do not read or write GitHub")
    parser.add_argument("--repo", default=environ.get("GITHUB_REPOSITORY"), help="owner/name for issues")
    arguments = parser.parse_args(argv)
    if not arguments.dry_run and not arguments.repo:
        parser.error("--repo (or GITHUB_REPOSITORY) is required unless --dry-run")
    manifest = json.loads((ROOT / MANIFEST).read_text(encoding="utf-8"))
    try:
        result = check(manifest, fetcher)
    except FetchFailed as error:
        print(f"could not fetch the public page; nothing reported: {error}", file=sys.stderr)
        return 2
    checked = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    run_url = None
    if environ.get("GITHUB_RUN_ID") and environ.get("GITHUB_SERVER_URL") and environ.get("GITHUB_REPOSITORY"):
        run_url = f"{environ['GITHUB_SERVER_URL']}/{environ['GITHUB_REPOSITORY']}/actions/runs/{environ['GITHUB_RUN_ID']}"
    print(f"status: {result['status']}")
    print(render(result, checked, run_url))
    if arguments.dry_run:
        return 0
    for action in sync(result, gh, arguments.repo, checked, run_url) or ["no issue change"]:
        print(action)
    return 0


if __name__ == "__main__":
    sys.exit(main())
