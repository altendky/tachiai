"""Starts the native route sidecar with an OpenVPN route it cannot reach and
stops it during startup: the route must close promptly with its cleanup
confirmed, which exercises the native libraries' runtime linking and startup
cancellation together. No network peer is contacted; the remote is a
documentation address (TEST-NET-1)."""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time

sidecar = sys.argv[1]
# A throwaway CA and client certificate, so OpenVPN3 accepts the profile and
# waits on the unreachable remote until it is stopped.
with tempfile.TemporaryDirectory() as directory:
    path = pathlib.Path(directory)
    def openssl(*args):
        subprocess.run(["openssl", *args], check=True, capture_output=True)
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", "/CN=smoke-ca", "-keyout", str(path / "ca.key"), "-out", str(path / "ca.pem"))
    openssl("req", "-newkey", "rsa:2048", "-nodes",
            "-subj", "/CN=smoke-client", "-keyout", str(path / "client.key"), "-out", str(path / "client.csr"))
    openssl("x509", "-req", "-in", str(path / "client.csr"), "-CA", str(path / "ca.pem"), "-CAkey", str(path / "ca.key"),
            "-CAcreateserial", "-days", "1", "-out", str(path / "client.pem"))
    ca, cert, key = ((path / name).read_text().strip() for name in ("ca.pem", "client.pem", "client.key"))
profile = "\n".join([
    "client", "dev tun", "proto udp", "remote 192.0.2.10 1194", "remote-cert-tls server",
    "verify-x509-name owned-vpn.example.test name", "tls-version-min 1.2", "nobind",
    "<ca>", ca, "</ca>", "<cert>", cert, "</cert>", "<key>", key, "</key>", "",
])
# The model's transport values for an OpenVPN route: its canonical profile (#1499).
line = json.dumps({"kind": "openvpn", "transport": {"profile": profile}, "username": "smoke_username_1234",
                   "password": "smoke_password_1234", "realm": "smoke_realm_123456", "allowedHosts": "owned.test"})
# Only what the app passes: Windows networking needs SYSTEMROOT and WINDIR.
environment = {name: value for name, value in os.environ.items() if name.upper() in ("SYSTEMROOT", "WINDIR")}
# Bytes, so the lines end in "\n" on Windows too, as the app writes them.
process = subprocess.Popen([sidecar], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=environment)
process.stdin.write((line + "\n").encode())
process.stdin.flush()
time.sleep(1)
started = time.monotonic()
try:
    process.stdin.write(b"stop\n")
    process.stdin.flush()
except BrokenPipeError:
    sys.exit("native sidecar closed before it was stopped: " + process.stdout.read().decode())
output, _ = process.communicate(timeout=15)
output = output.decode()
elapsed = time.monotonic() - started
records = [json.loads(text) for text in output.splitlines() if text]
final = records[-1] if records else {}
print(f"native sidecar smoke: {records} in {elapsed:.1f} s")
if final.get("phase") != "closed" or final.get("cleanup") != "CONFIRMED" or final.get("reason") != "STOP":
    sys.exit("native sidecar did not close cleanly")
if elapsed > 10:
    sys.exit("native sidecar took too long to stop")
