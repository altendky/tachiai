// Package transportlimits holds the route processes' limits: the shared
// core's route_transport_limits (#1499). The desktop's route-sidecar and
// route-dispatcher receive them in their configuration line and Set them
// before they build anything; Android's bridge runs with Default, which a
// test pins to the core's vector (conformance/routes/transport-limits.json).
package transportlimits

import (
	"bytes"
	"encoding/json"
	"errors"
	"sync/atomic"
	"time"
)

// Limits is the core's RouteTransportLimits, field for field.
type Limits struct {
	InputMs               int64 `json:"inputMs"`
	StartupMs             int64 `json:"startupMs"`
	NativeStartupMs       int64 `json:"nativeStartupMs"`
	NativePreparationMs   int64 `json:"nativePreparationMs"`
	CleanupMs             int64 `json:"cleanupMs"`
	DispatcherStartupMs   int64 `json:"dispatcherStartupMs"`
	HeaderMs              int64 `json:"headerMs"`
	HeaderBytes           int64 `json:"headerBytes"`
	DialMs                int64 `json:"dialMs"`
	EndpointDnsMs         int64 `json:"endpointDnsMs"`
	PacketDnsQueryMs      int64 `json:"packetDnsQueryMs"`
	TunnelIdleMs          int64 `json:"tunnelIdleMs"`
	RouteConnections      int64 `json:"routeConnections"`
	DispatcherConnections int64 `json:"dispatcherConnections"`
	DispatcherPending     int64 `json:"dispatcherPending"`
	DispatcherPendingMs   int64 `json:"dispatcherPendingMs"`
	RefusalWindowMs       int64 `json:"refusalWindowMs"`
	RefusalKeys           int64 `json:"refusalKeys"`
	ReadyMs               int64 `json:"readyMs"`
	ApplyMs               int64 `json:"applyMs"`
	StopMs                int64 `json:"stopMs"`
}

// Default is the core's route_transport_limits.
var Default = Limits{
	InputMs: 5_000, StartupMs: 20_000, NativeStartupMs: 35_000, NativePreparationMs: 30_000, CleanupMs: 5_000,
	DispatcherStartupMs: 5_000, HeaderMs: 15_000, HeaderBytes: 8_192, DialMs: 30_000, EndpointDnsMs: 15_000,
	PacketDnsQueryMs: 3_000, TunnelIdleMs: 300_000, RouteConnections: 16, DispatcherConnections: 64,
	DispatcherPending: 16, DispatcherPendingMs: 5_000, RefusalWindowMs: 30_000, RefusalKeys: 32,
	ReadyMs: 40_000, ApplyMs: 5_000, StopMs: 7_000,
}

var current atomic.Pointer[Limits]

func init() { current.Store(&Default) }

// ErrLimits refuses limits that are not the core's shape or are out of range.
var ErrLimits = errors.New("invalid transport limits")

// Current is the limits this process runs with.
func Current() Limits { return *current.Load() }

// Set replaces the limits for every route built after it.
func Set(limits Limits) { current.Store(&limits) }

// Duration converts one of the limits' millisecond values.
func Duration(ms int64) time.Duration { return time.Duration(ms) * time.Millisecond }

// Decode reads the limits object of a configuration line: exactly the core's
// fields, each a positive number within a day (a count within 1024, the
// header bytes from 1 KiB to 64 KiB), with the startup allowing for the
// native preparation.
func Decode(raw json.RawMessage) (Limits, error) {
	var limits Limits
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || len(fields) != 21 || decoder.Decode(&limits) != nil || decoder.More() {
		return Limits{}, ErrLimits
	}
	const day = 24 * 60 * 60 * 1000
	for _, ms := range []int64{limits.InputMs, limits.StartupMs, limits.NativeStartupMs, limits.NativePreparationMs,
		limits.CleanupMs, limits.DispatcherStartupMs, limits.HeaderMs, limits.DialMs, limits.EndpointDnsMs,
		limits.PacketDnsQueryMs, limits.TunnelIdleMs, limits.DispatcherPendingMs, limits.RefusalWindowMs,
		limits.ReadyMs, limits.ApplyMs, limits.StopMs} {
		if ms < 1 || ms > day {
			return Limits{}, ErrLimits
		}
	}
	for _, count := range []int64{limits.RouteConnections, limits.DispatcherConnections, limits.DispatcherPending,
		limits.RefusalKeys} {
		if count < 1 || count > 1024 {
			return Limits{}, ErrLimits
		}
	}
	if limits.HeaderBytes < 1024 || limits.HeaderBytes > 64*1024 {
		return Limits{}, ErrLimits
	}
	if limits.NativeStartupMs <= limits.NativePreparationMs {
		return Limits{}, ErrLimits
	}
	return limits, nil
}
