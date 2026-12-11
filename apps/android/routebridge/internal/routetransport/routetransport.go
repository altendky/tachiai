// Package routetransport reads the shared model's transport values for one
// saved route (reveal_route_transport, packages/model/src/route/transport.rs).
// The model parses the stored route text when the route is used and passes
// canonical values; the transports keep no route grammar of their own. A
// document is one JSON object with exactly its kind's fields, which this
// package decodes without interpreting.
package routetransport

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"reflect"
	"strings"
)

// Limit bounds one document: the model's 8 KiB route text, each character
// escaped at most once, plus field names.
const Limit = 2*8192 + 1024

// ErrDocument reports a document that is not its kind's object.
var ErrDocument = errors.New("Invalid route transport")

// WireGuard holds lowercase hex keys, canonical IP literals and masked
// prefixes. EndpointHost is an IP literal or a lowercase DNS name.
type WireGuard struct {
	PrivateKey          string   `json:"privateKey"`
	PublicKey           string   `json:"publicKey"`
	PresharedKey        *string  `json:"presharedKey"`
	EndpointHost        string   `json:"endpointHost"`
	EndpointPort        int      `json:"endpointPort"`
	Addresses           []string `json:"addresses"`
	DNS                 []string `json:"dns"`
	MTU                 int      `json:"mtu"`
	AllowedIPs          []string `json:"allowedIps"`
	PersistentKeepalive *int     `json:"persistentKeepalive"`
}

// HTTPConnect's Authorization is the proxy's own Proxy-Authorization value.
type HTTPConnect struct {
	Host          string  `json:"host"`
	Port          int     `json:"port"`
	Authorization *string `json:"authorization"`
}

// Socks5's credentials are decoded; both are present or both absent.
type Socks5 struct {
	Host     string  `json:"host"`
	Port     int     `json:"port"`
	Username *string `json:"username"`
	Password *string `json:"password"`
}

// OpenConnect's PEM blocks keep the model's form: each line followed by "\n".
type OpenConnect struct {
	Server    string `json:"server"`
	Bootstrap string `json:"bootstrap"`
	CA        string `json:"ca"`
	Cert      string `json:"cert"`
	Key       string `json:"key"`
}

// OpenVPN's Profile is the canonical text the native client reads.
type OpenVPN struct {
	Profile string `json:"profile"`
}

// Decode reads document into target, a pointer to one of this package's
// types: one object with exactly its fields, each once, and nothing after it.
func Decode(document string, target any) error {
	if len(document) == 0 || len(document) > Limit || !strings.HasPrefix(document, "{") {
		return ErrDocument
	}
	seen := make(map[string]bool)
	fields := json.NewDecoder(strings.NewReader(document))
	if token, err := fields.Token(); err != nil || token != json.Delim('{') {
		return ErrDocument
	}
	for fields.More() {
		token, err := fields.Token()
		key, ok := token.(string)
		var skipped json.RawMessage
		if err != nil || !ok || seen[key] || fields.Decode(&skipped) != nil {
			return ErrDocument
		}
		seen[key] = true
	}
	// The model writes every field, null when absent.
	shape := reflect.TypeOf(target).Elem()
	if len(seen) != shape.NumField() {
		return ErrDocument
	}
	for index := 0; index < shape.NumField(); index++ {
		if !seen[shape.Field(index).Tag.Get("json")] {
			return ErrDocument
		}
	}
	decoder := json.NewDecoder(bytes.NewReader([]byte(document)))
	decoder.DisallowUnknownFields()
	var extra json.RawMessage
	if decoder.Decode(target) != nil || decoder.Decode(&extra) != io.EOF {
		return ErrDocument
	}
	return nil
}
