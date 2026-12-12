// Command route-dispatcher is the desktop app's single local proxy. Its parent
// writes one configuration line with the proxy's own credentials and keeps
// stdin open for as long as it owns the proxy. Each later line is either
// "stop" or a routing table; stdout carries only phase records and table
// acknowledgements, never echoing either. Every host not in the table goes
// direct; a table entry sends its provider's hosts only to that provider's
// route-sidecar, or refuses them while that route is starting or failed.
//
// It is separate from route-sidecar so that each keeps a narrow input
// grammar, and so that a route process never dials the system network for an
// arbitrary host.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"
	"unicode/utf8"

	"net.fstab.tachiai/routebridge/internal/dispatch"
	"net.fstab.tachiai/routebridge/internal/routeowner"
	"net.fstab.tachiai/routebridge/internal/transportlimits"
)

// Limits is the core's route_transport_limits, which the desktop passes;
// without it the dispatcher runs with the bridge's defaults, the same values.
type configuration struct {
	Username string          `json:"username"`
	Password string          `json:"password"`
	Realm    string          `json:"realm"`
	Limits   json.RawMessage `json:"limits,omitempty"`
	limits   transportlimits.Limits
}

// RouteBounds is the dispatcher's startup and its cleanup.
func (config configuration) RouteBounds() (time.Duration, time.Duration) {
	return transportlimits.Duration(config.limits.DispatcherStartupMs), transportlimits.Duration(config.limits.CleanupMs)
}

type entry struct {
	Hosts    string `json:"hosts"`
	State    string `json:"state"`
	Port     int    `json:"port,omitempty"`
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
}

type table struct {
	Revision *int     `json:"revision"`
	Routes   *[]entry `json:"routes"`
}

// strict decodes exactly one JSON object with only known fields.
func strict(raw []byte, target any) bool {
	if len(raw) == 0 || len(raw) > routeowner.MaximumLine || !utf8.Valid(raw) {
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(target) != nil {
		return false
	}
	var extra any
	return decoder.Decode(&extra) == io.EOF
}

func decode(raw []byte) (configuration, time.Duration, bool) {
	var config configuration
	if !strict(raw, &config) {
		return configuration{}, 0, false
	}
	config.limits = transportlimits.Default
	if config.Limits != nil {
		limits, err := transportlimits.Decode(config.Limits)
		if err != nil {
			return configuration{}, 0, false
		}
		config.limits = limits
	}
	return config, 0, true
}

func makeRoute(config configuration) (routeowner.Route, error) {
	transportlimits.Set(config.limits)
	dispatch.MaxConnections = int(config.limits.DispatcherConnections)
	dispatch.MaxPending = int(config.limits.DispatcherPending)
	dispatch.PendingTimeout = transportlimits.Duration(config.limits.DispatcherPendingMs)
	dispatch.TunnelIdleTimeout = transportlimits.Duration(config.limits.TunnelIdleMs)
	dispatcher, err := dispatch.New(config.Username, config.Password, config.Realm)
	if dispatcher == nil {
		return nil, err
	}
	return dispatcher, err
}

func update(route routeowner.Route, line []byte) (routeowner.Record, bool) {
	dispatcher, ok := route.(*dispatch.Dispatcher)
	var value table
	if !ok || !strict(line, &value) || value.Revision == nil || value.Routes == nil || len(*value.Routes) > 8 {
		return routeowner.Record{}, false
	}
	rules := make([]dispatch.Rule, 0, len(*value.Routes))
	for _, item := range *value.Routes {
		rule, err := dispatch.NewRule(item.Hosts, item.State, item.Port, item.Username, item.Password)
		if err != nil {
			return routeowner.Record{}, false
		}
		rules = append(rules, rule)
	}
	if dispatcher.Apply(*value.Revision, rules) != nil {
		return routeowner.Record{}, false
	}
	return routeowner.Record{Phase: "applied", Revision: *value.Revision}, true
}

// The input bound applies before the configuration is read; its own bounds
// then apply (RouteBounds).
var limits = routeowner.Bounds{Input: transportlimits.Duration(transportlimits.Default.InputMs),
	Startup: transportlimits.Duration(transportlimits.Default.DispatcherStartupMs),
	Cleanup: transportlimits.Duration(transportlimits.Default.CleanupMs)}

func main() {
	if len(os.Args) != 1 {
		json.NewEncoder(os.Stdout).Encode(routeowner.Record{Phase: "closed", Reason: "INPUT_REJECTED", Cleanup: "CONFIRMED"})
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := routeowner.RunUpdating(ctx, os.Stdin, os.Stdout, decode, makeRoute, limits, update)
	stop()
	os.Exit(code)
}
