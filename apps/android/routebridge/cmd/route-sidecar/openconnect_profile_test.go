package main

import (
	"strings"
	"testing"
)

// Synthetic PEM blocks; nothing here is a real certificate or key.
const canonicalOpenConnect = `[OpenConnect]
Server=https://vpn.example.test:443/path
Bootstrap=192.0.2.10
<ca>
-----BEGIN CERTIFICATE-----
Y2E=
-----END CERTIFICATE-----
</ca>
<cert>
-----BEGIN CERTIFICATE-----
Y2VydA==
-----END CERTIFICATE-----
</cert>
<key>
-----BEGIN PRIVATE KEY-----
UFJJVkFURQ==
-----END PRIVATE KEY-----
</key>`

// The key block as the native adapter receives it: its lines, each ending "\n".
var canonicalKey = canonicalOpenConnect[strings.Index(canonicalOpenConnect, "<key>\n")+len("<key>\n") : strings.Index(canonicalOpenConnect, "</key>")]

func TestOpenConnectProfileSplitsOnlyTheCanonicalForm(t *testing.T) {
	fields, ok := parseOpenConnectProfile(canonicalOpenConnect)
	if !ok || fields.server != "https://vpn.example.test:443/path" || fields.bootstrap != "192.0.2.10" ||
		fields.ca != "-----BEGIN CERTIFICATE-----\nY2E=\n-----END CERTIFICATE-----\n" ||
		fields.certificate != "-----BEGIN CERTIFICATE-----\nY2VydA==\n-----END CERTIFICATE-----\n" ||
		fields.key != canonicalKey {
		t.Fatalf("Canonical profile split wrongly: %+v %v", fields, ok)
	}
	for _, profile := range []string{
		"",
		canonicalOpenConnect + "\n",
		strings.Replace(canonicalOpenConnect, "[OpenConnect]", "[OpenVPN]", 1),
		strings.Replace(canonicalOpenConnect, "Server=https://", "Server=http://", 1),
		strings.Replace(canonicalOpenConnect, "Bootstrap=192.0.2.10", "Bootstrap=", 1),
		strings.Replace(canonicalOpenConnect, "<cert>", "<key>", 1),
		strings.Replace(canonicalOpenConnect, "</key>", "", 1),
		strings.Replace(canonicalOpenConnect, "<ca>\n-----BEGIN CERTIFICATE-----\nY2E=\n-----END CERTIFICATE-----\n</ca>", "<ca>\n</ca>", 1),
		strings.Replace(canonicalOpenConnect, "Y2E=", "Y2E=\r", 1),
		strings.Replace(canonicalOpenConnect, "Y2E=\n", "Y2E=\n\n", 1),
		canonicalOpenConnect + "\nExtra=1",
	} {
		if _, ok := parseOpenConnectProfile(profile); ok {
			t.Fatalf("Accepted %q", profile)
		}
	}
}
