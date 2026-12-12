// Command route-sidecar runs one imported route for the desktop app. Its
// parent writes one private configuration line on stdin and keeps stdin open
// for as long as it owns the route; stdout carries only phase records. The
// route is an authenticated loopback CONNECT proxy restricted to the allowed
// hosts, with no lease: it closes on "stop", stdin EOF or a signal.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/signal"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"net.fstab.tachiai/routebridge"
	"net.fstab.tachiai/routebridge/internal/routeowner"
	"net.fstab.tachiai/routebridge/internal/routetransport"
)

var credential = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

// Transport is the model's transport values for the route
// (reveal_route_transport), carried as a JSON object.
type configuration struct {
	Kind         string
	Transport    string
	Username     string
	Password     string
	Realm        string
	AllowedHosts string
}

func decodeConfiguration(raw []byte) (configuration, bool) {
	var config configuration
	if len(raw) == 0 || len(raw) > routeowner.MaximumLine || !utf8.Valid(raw) {
		return config, false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return config, false
	}
	seen := make(map[string]bool)
	for decoder.More() {
		token, err := decoder.Token()
		key, ok := token.(string)
		if err != nil || !ok || seen[key] {
			return configuration{}, false
		}
		seen[key] = true
		var target *string
		switch key {
		case "kind":
			target = &config.Kind
		case "transport":
			var transport json.RawMessage
			if decoder.Decode(&transport) != nil || !bytes.HasPrefix(transport, []byte("{")) {
				return configuration{}, false
			}
			config.Transport = string(transport)
			continue
		case "username":
			target = &config.Username
		case "password":
			target = &config.Password
		case "realm":
			target = &config.Realm
		case "allowedHosts":
			target = &config.AllowedHosts
		default:
			return configuration{}, false
		}
		if decoder.Decode(target) != nil {
			return configuration{}, false
		}
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim('}') {
		return configuration{}, false
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF || len(seen) != 6 || constructors[config.Kind] == nil ||
		len(config.Transport) > routetransport.Limit ||
		len(config.AllowedHosts) == 0 || len(config.AllowedHosts) > 4096 ||
		strings.ContainsRune(config.Transport, utf8.RuneError) || strings.ContainsRune(config.AllowedHosts, utf8.RuneError) ||
		!credential.MatchString(config.Username) || !credential.MatchString(config.Password) ||
		!credential.MatchString(config.Realm) {
		return configuration{}, false
	}
	return config, true
}

// A constructor's context ends as soon as startup is abandoned, so native
// preparation can stop early.
type constructor func(ctx context.Context, transport, username, password, realm, allowedHosts string) (*routebridge.Route, error)

// pureGo adapts a constructor that builds without waiting on the network.
func pureGo(build func(transport, username, password, realm, allowedHosts string) (*routebridge.Route, error)) constructor {
	return func(_ context.Context, transport, username, password, realm, allowedHosts string) (*routebridge.Route, error) {
		return build(transport, username, password, realm, allowedHosts)
	}
}

// The kinds this build runs. The pure-Go transports are always here; OpenVPN
// and OpenConnect need native builds per desktop OS and register themselves
// only in builds that include them.
var constructors = map[string]constructor{
	"wireguard":    pureGo(routebridge.NewWireGuard),
	"http-connect": pureGo(routebridge.NewHttpProxy),
	"socks5":       pureGo(routebridge.NewSocks5),
}

// offeredKinds is the sorted list "--kinds" reports, so the app offers only
// routes this build can run.
func offeredKinds() []string {
	names := make([]string, 0, len(constructors))
	for name := range constructors {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func makeRoute(ctx context.Context, config configuration) (routeowner.Route, error) {
	build, ok := constructors[config.Kind]
	if !ok {
		return nil, os.ErrInvalid
	}
	route, err := build(ctx, config.Transport, config.Username, config.Password, config.Realm, config.AllowedHosts)
	if route == nil {
		// Never return a typed nil inside the interface.
		return nil, err
	}
	return route, err
}

func decode(raw []byte) (configuration, time.Duration, bool) {
	config, ok := decodeConfiguration(raw)
	return config, 0, ok
}

// Native builds raise Startup above their 30 s preparation bound.
var limits = routeowner.Bounds{Input: 5 * time.Second, Startup: 20 * time.Second, Cleanup: 5 * time.Second}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--kinds" {
		json.NewEncoder(os.Stdout).Encode(struct {
			Kinds []string `json:"kinds"`
		}{offeredKinds()})
		os.Exit(0)
	}
	if len(os.Args) != 1 {
		json.NewEncoder(os.Stdout).Encode(routeowner.Record{Phase: "closed", Reason: "INPUT_REJECTED", Cleanup: "CONFIRMED"})
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := routeowner.RunCancellable(ctx, os.Stdin, os.Stdout, decode, makeRoute, limits)
	stop()
	// Blocked constructors/closers remain owned by this process until exit. Their
	// unconfirmed receipt is never upgraded to a completed cleanup claim.
	os.Exit(code)
}
