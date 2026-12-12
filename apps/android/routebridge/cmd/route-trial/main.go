// Command route-trial is a bounded development diagnostic, not a deployed web
// companion. Private configuration arrives on stdin; diagnostics never echo it.
// Its profile is the shared model's WireGuard transport values
// (reveal_route_transport), which the caller derives from the export.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"net.fstab.tachiai/routebridge"
	"net.fstab.tachiai/routebridge/internal/routeowner"
)

const maximumLine = routeowner.MaximumLine

var credential = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

type configuration struct {
	Profile      string
	Username     string
	Password     string
	Realm        string
	AllowedHosts string
	LeaseSeconds int
}

func decodeConfiguration(raw []byte) (configuration, bool) {
	var config configuration
	if len(raw) == 0 || len(raw) > maximumLine || !utf8.Valid(raw) {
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
		var target any
		switch key {
		case "profile":
			target = &config.Profile
		case "username":
			target = &config.Username
		case "password":
			target = &config.Password
		case "realm":
			target = &config.Realm
		case "allowedHosts":
			target = &config.AllowedHosts
		case "leaseSeconds":
			target = &config.LeaseSeconds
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
	if decoder.Decode(&extra) != io.EOF || len(seen) != 6 ||
		len(config.Profile) == 0 || len(config.Profile) > 8192 ||
		len(config.AllowedHosts) == 0 || len(config.AllowedHosts) > 4096 ||
		strings.ContainsRune(config.Profile, utf8.RuneError) || strings.ContainsRune(config.AllowedHosts, utf8.RuneError) ||
		!credential.MatchString(config.Username) || !credential.MatchString(config.Password) ||
		!credential.MatchString(config.Realm) || config.LeaseSeconds < 1 || config.LeaseSeconds > 900 {
		return configuration{}, false
	}
	return config, true
}

type trialRoute = routeowner.Route

type factory func(configuration) (trialRoute, error)

type bounds struct {
	input, startup, cleanup time.Duration
}

type record = routeowner.Record

// run keeps this diagnostic's bounded lease; the owner protocol is shared
// with the desktop route sidecar.
func run(ctx context.Context, input io.Reader, output io.Writer, makeRoute factory, limit bounds) int {
	decode := func(raw []byte) (configuration, time.Duration, bool) {
		config, ok := decodeConfiguration(raw)
		return config, time.Duration(config.LeaseSeconds) * time.Second, ok
	}
	return routeowner.Run(ctx, input, output, decode, func(config configuration) (routeowner.Route, error) { return makeRoute(config) },
		routeowner.Bounds{Input: limit.input, Startup: limit.startup, Cleanup: limit.cleanup})
}

func main() {
	if len(os.Args) != 1 {
		json.NewEncoder(os.Stdout).Encode(record{Phase: "closed", Reason: "INPUT_REJECTED", Cleanup: "CONFIRMED"})
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Stdin, os.Stdout, func(config configuration) (trialRoute, error) {
		route, err := routebridge.NewWireGuard(config.Profile, config.Username, config.Password, config.Realm, config.AllowedHosts)
		if route == nil {
			return nil, err
		}
		return route, err
	}, bounds{input: 5 * time.Second, startup: 20 * time.Second, cleanup: 5 * time.Second})
	stop()
	// Blocked constructors/closers remain owned by this process until exit. Their
	// unconfirmed receipt is never upgraded to a completed cleanup claim.
	os.Exit(code)
}
