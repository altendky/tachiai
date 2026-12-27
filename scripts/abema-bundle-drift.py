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

It runs locally on request, printing a report, and on a daily schedule in
GitHub Actions, where `--repo` also reports through one open issue: drift opens
or updates it, a later match adds a note, and an unreadable page uses a separate
issue. ABEMA serves some networks, such as GitHub-hosted runners, an error page,
so every request can go through a route instead: `--proxy` (or
ABEMA_BUNDLE_DRIFT_PROXY) names an http:// (CONNECT) or socks5h:// proxy, and
`--wireguard-file` starts the repository's route-sidecar with a WireGuard
configuration. Route credentials and configuration are never printed.

Exit status: 0 match, 1 drift, 3 unreadable, 4 a read or the route failed
(nothing concluded), 2 usage error. With `--repo` a reported drift or
unreadable result exits 0. This script never changes code; a refresh stays a
reviewed pull request.
"""

import argparse
import base64
import contextlib
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import http.client
import json
import os
from pathlib import Path
import queue
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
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
PROXY_VARIABLE = "ABEMA_BUNDLE_DRIFT_PROXY"
EXIT = {"match": 0, "drift": 1, "unreadable": 3}
FETCH_FAILED = 4
SIDECAR = ROOT / "apps/desktop/build/route-sidecar"
SIDECAR_STARTUP_SECONDS, SIDECAR_STOP_SECONDS = 40, 15
WIREGUARD_BYTES = 8192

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
# Builds write the file name with or without a leading `""+`. Any other form stays unreadable.
ASYNC_MAP = re.compile(r'\.u=(\w+)=>(?:""\+)?\(\{([^{}]*)\}\)\[\1\]\+"\."\+\(\(\{([^{}]*)\}\)\[\1\]\|\|\1\)\+"\.bundle\.js"')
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
    except (urllib.error.URLError, OSError, http.client.HTTPException) as error:
        raise FetchFailed(f"{url}: {error}") from error
    if len(data) > limit:
        raise Unreadable(f"{url} is larger than {limit} bytes")
    return data


class RouteFailed(OSError):
    """The route refused or broke the connection; nothing is concluded from it."""


@dataclass(frozen=True, repr=False)
class Route:
    """An explicit http:// (CONNECT) or socks5h:// route. Only `display` is ever printed."""

    scheme: str
    host: str
    port: int
    username: str | None = None
    password: str | None = None

    def __repr__(self):
        return f"Route({self.display})"

    @property
    def display(self):
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"{self.scheme}://{host}:{self.port}" + (" (with credentials)" if self.username is not None else "")

    def redact(self, text):
        for secret in (self.username, self.password):
            if secret:
                for form in {secret, urllib.parse.quote(secret, safe="")}:
                    text = text.replace(form, "<redacted>")
        return text


def route(value):
    """Parse a route URL. Errors never echo the value, which may hold credentials."""
    try:
        parts = urllib.parse.urlsplit(value)
        port = parts.port
    except ValueError:
        raise ValueError("the route is not a valid URL") from None
    if parts.scheme == "socks5":
        raise ValueError("use socks5h:// so the route, not this machine, resolves abema.tv")
    if parts.scheme not in ("http", "socks5h"):
        raise ValueError("the route must be an http:// (CONNECT) or socks5h:// URL")
    if not parts.hostname or port is None or parts.path not in ("", "/") or parts.query or parts.fragment:
        raise ValueError("the route must be scheme://[user:password@]host:port with nothing after the port")
    username = password = None
    if parts.username is not None or parts.password is not None:
        try:
            username = urllib.parse.unquote(parts.username or "", errors="strict")
            password = urllib.parse.unquote(parts.password or "", errors="strict")
        except UnicodeDecodeError:
            raise ValueError("route credentials must be percent-encoded UTF-8") from None
        if not 1 <= len(username.encode()) <= 255 or not 1 <= len(password.encode()) <= 255:
            raise ValueError("route credentials need a user name and a password of 1 to 255 bytes each")
    return Route(parts.scheme, parts.hostname, port, username, password)


def exactly(sock, size):
    data = b""
    while len(data) < size:
        part = sock.recv(size - len(data))
        if not part:
            raise RouteFailed("the SOCKS route closed the connection")
        data += part
    return data


def socks5(sock, host, port, username=None, password=None):
    """RFC 1928 CONNECT by name (remote DNS), with RFC 1929 credentials when given."""
    method = 2 if username is not None else 0
    sock.sendall(bytes([5, 1, method]))
    if exactly(sock, 2) != bytes([5, method]):
        raise RouteFailed("the SOCKS route refused the offered authentication method")
    if method == 2:
        user, secret = username.encode(), password.encode()
        sock.sendall(bytes([1, len(user)]) + user + bytes([len(secret)]) + secret)
        if exactly(sock, 2)[1] != 0:
            raise RouteFailed("the SOCKS route rejected the credentials")
    name = host.encode("ascii")
    sock.sendall(bytes([5, 1, 0, 3, len(name)]) + name + port.to_bytes(2, "big"))
    version, reply, _, kind = exactly(sock, 4)
    if version != 5 or reply != 0:
        raise RouteFailed(f"the SOCKS route refused the connection (reply {reply})")
    if kind not in (1, 3, 4):
        raise RouteFailed("the SOCKS route sent an unrecognised bound address")
    address = {1: 4, 4: 16}[kind] if kind != 3 else exactly(sock, 1)[0]
    exactly(sock, address + 2)


class RoutedHTTPS(urllib.request.HTTPSHandler):
    """HTTPS through one explicit route, with normal certificate checks after the tunnel.

    The connection is built here instead of with ProxyHandler, which can silently honour NO_PROXY.
    """

    def __init__(self, via):
        # Not create_default_context(), which can honour SSLKEYLOGFILE.
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        self.context.load_default_certs()
        super().__init__(context=self.context)
        self.via = via

    def https_open(self, request):
        via, context = self.via, self.context

        def connection(authority, timeout=TIMEOUT_SECONDS):
            target = urllib.parse.urlsplit("https://" + authority)
            host, port = target.hostname, target.port or 443
            if via.scheme == "http":
                result = http.client.HTTPSConnection(via.host, via.port, timeout=timeout, context=context)
                headers = {}
                if via.username is not None:
                    token = base64.b64encode(f"{via.username}:{via.password}".encode()).decode("ascii")
                    headers["Proxy-Authorization"] = "Basic " + token
                result.set_tunnel(host, port, headers=headers)
                return result
            return SocksHTTPS(via, host, port, timeout=timeout, context=context)

        return self.do_open(connection, request)


class SocksHTTPS(http.client.HTTPSConnection):
    def __init__(self, via, host, port, timeout, context):
        super().__init__(host, port, timeout=timeout, context=context)
        self.via, self.route_context = via, context

    def connect(self):
        sock = socket.create_connection((self.via.host, self.via.port), self.timeout)
        try:
            socks5(sock, self.host, self.port, self.via.username, self.via.password)
            self.sock = self.route_context.wrap_socket(sock, server_hostname=self.host)
        except BaseException:
            sock.close()
            raise


class NoPlainHTTP(urllib.request.HTTPHandler):
    def http_open(self, request):
        raise RouteFailed("refusing plain HTTP through the route")


def routed_opener(via):
    """An opener that sends every request through `via` and ignores proxy environment variables."""
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), RoutedHTTPS(via), NoPlainHTTP()).open


@contextlib.contextmanager
def sidecar(command, transport):
    """Run the repository's route-sidecar with one WireGuard route and yield a Route to its loopback proxy.

    The sidecar is the desktop app's route process: a userspace WireGuard peer (no TUN or root) behind an
    authenticated loopback CONNECT proxy that admits only abema.tv. `transport` is the shared model's values
    for the route (see wireguard_transport). They and fresh proxy credentials travel only over its stdin; its
    stderr is discarded and its stdout carries only phase records.
    """
    username, password, realm = (secrets.token_urlsafe(24) for _ in range(3))
    line = json.dumps({"kind": "wireguard", "transport": transport, "username": username, "password": password,
                       "realm": realm, "allowedHosts": "abema.tv"}) + "\n"
    # Only what the desktop app passes: Windows networking needs SYSTEMROOT and WINDIR.
    environment = {name: value for name, value in os.environ.items() if name.upper() in ("SYSTEMROOT", "WINDIR")}
    try:
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, env=environment)
    except OSError as error:
        raise RouteFailed(f"could not start the route sidecar ({error.strerror or type(error).__name__})") from None
    records = queue.Queue()

    def read():
        for text in process.stdout:
            try:
                record = json.loads(text)
            except ValueError:
                record = {"phase": "unrecognised"}
            records.put(record if isinstance(record, dict) else {"phase": "unrecognised"})
        records.put(None)

    threading.Thread(target=read, daemon=True).start()
    final = None
    try:
        try:
            process.stdin.write(line.encode())
            process.stdin.flush()
        except OSError:
            raise RouteFailed("the route sidecar closed before it read its configuration") from None
        while True:
            try:
                record = records.get(timeout=SIDECAR_STARTUP_SECONDS)
            except queue.Empty:
                raise RouteFailed(f"the WireGuard route was not ready within {SIDECAR_STARTUP_SECONDS} s") from None
            if record is None or record.get("phase") == "closed":
                final = record
                reason = record and str(record.get("reason", ""))
                raise RouteFailed("the WireGuard route closed before it was ready" +
                                  (f" ({reason})" if reason and re.fullmatch(r"[A-Z_]{1,64}", reason) else ""))
            if record.get("phase") == "ready" and type(record.get("port")) is int and 0 < record["port"] < 65536:
                break
            if record.get("phase") != "starting":
                raise RouteFailed("the route sidecar sent an unrecognised record")
        yield Route("http", "127.0.0.1", record["port"], username, password)
    finally:
        with contextlib.suppress(OSError):
            process.stdin.write(b"stop\n")
            process.stdin.flush()
        with contextlib.suppress(OSError):
            process.stdin.close()
        try:
            process.wait(SIDECAR_STOP_SECONDS)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        while final is None:
            try:
                record = records.get(timeout=1)
            except queue.Empty:
                break
            if record is None or record.get("phase") == "closed":
                final = record or {}
        if (final or {}).get("cleanup") != "CONFIRMED":
            print("warning: the route sidecar did not confirm its cleanup", file=sys.stderr)


def wireguard_transport(path, node=None):
    """Read a WireGuard configuration without ever echoing it, as the shared model's transport values.

    The model admits the configuration and parses it (#1499) through apps/web/scripts/route-transport.cjs,
    which reads it on stdin and needs the Node model module that scripts/build-web-core.sh builds.
    """
    try:
        data = Path(path).read_bytes()
    except OSError as error:
        raise ValueError(f"could not read the WireGuard file ({error.strerror or type(error).__name__})") from None
    if not data.strip() or len(data) > WIREGUARD_BYTES:
        raise ValueError(f"the WireGuard file must hold 1 to {WIREGUARD_BYTES} bytes")
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError("the WireGuard file is not UTF-8") from None
    helper = Path(__file__).resolve().parent.parent / "apps" / "web" / "scripts" / "route-transport.cjs"
    node = node or shutil.which("node")
    if node is None:
        raise ValueError("Node.js is needed to read the WireGuard file")
    try:
        result = subprocess.run([node, str(helper)], input=data, capture_output=True, timeout=30,
                                env={"PATH": os.defpath})
    except (OSError, subprocess.TimeoutExpired):
        raise ValueError("could not read the WireGuard file") from None
    # Never copy the helper's output into a message.
    if result.returncode != 0 or not result.stdout:
        raise ValueError("the WireGuard file is not a route the app admits") from None
    try:
        return json.loads(result.stdout)
    except ValueError:
        raise ValueError("could not read the WireGuard file") from None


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


def render(result, checked, via="the system network", run_url=None):
    """Console and issue text for a result, without the state marker."""
    footer = [f"Checked {checked} through {via}" + (f" by [this workflow run]({run_url})." if run_url else "."),
              "This check only reads the public page and never changes code. Refresh the pins with a reviewed "
              "pull request; see `docs/src/project/abema-public-bundle-analysis.md`."]
    if result["status"] == "unreadable":
        return "\n".join([
            "The ABEMA bundle drift check could not read the bundle map, so it did not compare the pins in "
            f"`{MANIFEST}`. It reports this instead of guessing.", "",
            f"Reason: {result['reason']}", "",
            "If the page is ABEMA's error page (title `エラー | ABEMA`), ABEMA refused this network; run the check "
            "again through another route (`--proxy` or `--wireguard-file`). Otherwise review the live page and runtime shape and "
            "update `scripts/abema-bundle-drift.py`.", "", *footer, ""])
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


def sync(result, gh, repo, checked, run_url=None, via="the system network"):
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
        body = marked(kind, state, key, render(result, checked, via, run_url))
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


def main(argv=None, fetcher=None, gh=run_gh, environ=os.environ, sidecar_command=None, node=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", metavar="OWNER/NAME",
                        help="also report through this repository's issues (the scheduled workflow); without it "
                             "nothing reads or writes GitHub")
    routes = parser.add_mutually_exclusive_group()
    routes.add_argument("--proxy", metavar="URL", default=environ.get(PROXY_VARIABLE) or None,
                        help="send every request through this http://host:port (CONNECT) or socks5h://host:port "
                             f"route, optionally with user:password@; defaults to ${PROXY_VARIABLE}, which keeps "
                             "credentials out of the command line")
    routes.add_argument("--wireguard-file", metavar="PATH",
                        help="send every request through a WireGuard route run by route-sidecar from this "
                             "configuration file")
    parser.add_argument("--route-sidecar", metavar="PATH", default=str(SIDECAR),
                        help="the route-sidecar binary for --wireguard-file (default: %(default)s)")
    arguments = parser.parse_args(argv)
    via, transport = None, None
    try:
        if arguments.wireguard_file:
            transport = wireguard_transport(arguments.wireguard_file, node)
        elif arguments.proxy:
            via = route(arguments.proxy)
    except ValueError as error:
        parser.error(str(error))
    shown = "the WireGuard route" if transport is not None else via.display if via else "the system network"
    manifest = json.loads((ROOT / MANIFEST).read_text(encoding="utf-8"))
    with contextlib.ExitStack() as stack:
        try:
            if transport is not None:
                via = stack.enter_context(sidecar(sidecar_command or [arguments.route_sidecar], transport))
            if fetcher is None:
                opener = routed_opener(via) if via else urllib.request.urlopen
                fetcher = lambda url, limit: fetch(url, limit, opener)
            result = check(manifest, fetcher)
        except (FetchFailed, RouteFailed) as error:
            message = via.redact(str(error)) if via else str(error)
            print(f"could not fetch the public page through {shown}; nothing concluded: {message}", file=sys.stderr)
            return FETCH_FAILED
    checked = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    run_url = None
    if arguments.repo and environ.get("GITHUB_RUN_ID") and environ.get("GITHUB_SERVER_URL"):
        run_url = f"{environ['GITHUB_SERVER_URL']}/{arguments.repo}/actions/runs/{environ['GITHUB_RUN_ID']}"
    print(f"status: {result['status']}")
    print(render(result, checked, shown, run_url))
    if not arguments.repo:
        return EXIT[result["status"]]
    for action in sync(result, gh, arguments.repo, checked, run_url, shown) or ["no issue change"]:
        print(action)
    return 0


if __name__ == "__main__":
    sys.exit(main())
