// Package routeowner runs one local route for a parent process. Private
// configuration arrives as one stdin line; stdout carries only phase records
// and never echoes it. The parent keeps stdin open as its ownership signal.
package routeowner

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"time"
)

// MaximumLine bounds the one configuration line and any control line.
const MaximumLine = 32768

// Route is the local route a factory builds: a loopback listener on Port.
type Route interface {
	Port() int
	Close() error
}

// ErrCleanupUnconfirmed is a constructor error meaning its own partial work
// could not be confirmed cleaned up; the route's receipt then stays
// unconfirmed.
var ErrCleanupUnconfirmed = errors.New("route cleanup unconfirmed")

// Bounds limit waiting for input, building the route and cleaning it up.
type Bounds struct {
	Input, Startup, Cleanup time.Duration
}

// Bounded is a configuration that names its own startup and cleanup bounds;
// the input bound applies before any configuration is read.
type Bounded interface {
	RouteBounds() (startup, cleanup time.Duration)
}

// Record is one stdout line.
type Record struct {
	Phase   string `json:"phase"`
	Port    int    `json:"port,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Cleanup string `json:"cleanup,omitempty"`
	// Revision acknowledges one applied update (phase "applied").
	Revision int `json:"revision,omitempty"`
}

// Update applies one owner control line other than "stop" to the ready route
// and returns the record that acknowledges it. A false result closes the
// route as INVALID_CONTROL. The line is cleared after the call.
type Update func(route Route, line []byte) (Record, bool)

type construction struct {
	route Route
	err   error
	panic bool
}

func construct[C any](ctx context.Context, makeRoute func(context.Context, C) (Route, error), config C) (result construction) {
	defer func() {
		if recover() != nil {
			result.panic = true
		}
	}()
	result.route, result.err = makeRoute(ctx, config)
	return result
}

// ignoringContext adapts a constructor that cannot be cancelled.
func ignoringContext[C any](makeRoute func(C) (Route, error)) func(context.Context, C) (Route, error) {
	return func(_ context.Context, config C) (Route, error) { return makeRoute(config) }
}

func closeRoute(route Route) (confirmed bool) {
	defer func() {
		if recover() != nil {
			confirmed = false
		}
	}()
	return route.Close() == nil
}

func port(route Route) (value int) {
	defer func() {
		if recover() != nil {
			value = 0
		}
	}()
	return route.Port()
}

type inputLine struct {
	bytes []byte
	err   error
}

// Read one bounded line without waiting for stdin EOF. The parent keeps stdin
// open as its ownership signal; no subsequent bytes are configuration updates.
func readLine(reader *bufio.Reader) inputLine {
	raw, err := reader.ReadSlice('\n')
	if err == io.EOF && len(raw) == 0 {
		return inputLine{err: io.EOF}
	}
	if err != nil || len(raw) > MaximumLine+1 {
		return inputLine{err: errors.New("input refused")}
	}
	return inputLine{bytes: bytes.Clone(raw[:len(raw)-1])}
}

// Run decodes one configuration line, builds the route, reports its port and
// keeps it until "stop", stdin EOF, cancellation or, when decode returns a
// positive lease, that lease ends. It returns the process exit status.
func Run[C any](ctx context.Context, input io.Reader, output io.Writer, decode func([]byte) (C, time.Duration, bool),
	makeRoute func(C) (Route, error), limit Bounds) int {
	return run(ctx, input, output, decode, ignoringContext(makeRoute), limit, nil)
}

// RunCancellable is Run for a constructor that can be cancelled: its context
// ends as soon as startup is abandoned (stop, stdin EOF, a signal, a lease or
// the startup bound), so slow native preparation stops instead of being
// waited for.
func RunCancellable[C any](ctx context.Context, input io.Reader, output io.Writer, decode func([]byte) (C, time.Duration, bool),
	makeRoute func(context.Context, C) (Route, error), limit Bounds) int {
	return run(ctx, input, output, decode, makeRoute, limit, nil)
}

// RunUpdating is Run for a route that also accepts updates: once it is ready,
// each control line other than "stop" goes to update, in order, and its
// acknowledgement is written before the next line is read. Without update,
// any such line closes the route as INVALID_CONTROL, as in Run.
func RunUpdating[C any](ctx context.Context, input io.Reader, output io.Writer, decode func([]byte) (C, time.Duration, bool),
	makeRoute func(C) (Route, error), limit Bounds, update Update) int {
	return run(ctx, input, output, decode, ignoringContext(makeRoute), limit, update)
}

func run[C any](ctx context.Context, input io.Reader, output io.Writer, decode func([]byte) (C, time.Duration, bool),
	makeRoute func(context.Context, C) (Route, error), limit Bounds, update Update) int {
	encoder := json.NewEncoder(output)
	finish := func(reason string, confirmed bool) int {
		cleanup := "UNCONFIRMED"
		if confirmed {
			cleanup = "CONFIRMED"
		}
		err := encoder.Encode(Record{Phase: "closed", Reason: reason, Cleanup: cleanup})
		if !confirmed {
			return 2
		}
		if err != nil || (reason != "STOP" && reason != "EOF" && reason != "SIGNAL" && reason != "LEASE") {
			return 1
		}
		return 0
	}
	reader := bufio.NewReaderSize(input, MaximumLine+2)
	initial := make(chan inputLine, 1)
	go func() { initial <- readLine(reader) }()
	inputEnd := time.Now().Add(limit.Input)
	inputTimer := time.NewTimer(limit.Input)
	defer inputTimer.Stop()
	var first inputLine
	select {
	case first = <-initial:
	case <-inputTimer.C:
		return finish("INPUT_TIMEOUT", true)
	case <-ctx.Done():
		return finish("SIGNAL", true)
	}
	if !time.Now().Before(inputEnd) {
		return finish("INPUT_TIMEOUT", true)
	}
	if first.err != nil {
		return finish("INPUT_REJECTED", true)
	}
	config, leaseDuration, accepted := decode(first.bytes)
	clear(first.bytes)
	if !accepted {
		return finish("INPUT_REJECTED", true)
	}
	// A configuration that carries its own startup and cleanup bounds (the
	// core's route_transport_limits, #1499) runs with them.
	if bounded, ok := any(config).(Bounded); ok {
		limit.Startup, limit.Cleanup = bounded.RouteBounds()
	}
	// A route without a lease lives as long as its owner keeps stdin open.
	var lease <-chan time.Time
	leaseEnd := time.Time{}
	if leaseDuration > 0 {
		leaseEnd = time.Now().Add(leaseDuration)
		timer := time.NewTimer(time.Until(leaseEnd))
		defer timer.Stop()
		lease = timer.C
	}
	leaseOver := func() bool { return !leaseEnd.IsZero() && !time.Now().Before(leaseEnd) }
	control := make(chan string, 1)
	updates := make(chan []byte)
	finished := make(chan struct{})
	defer close(finished)
	go func() {
		for {
			command := readLine(reader)
			reason := "INVALID_CONTROL"
			if command.err != nil {
				// EOF is separately detected without inspecting/echoing partial input.
				if errors.Is(command.err, io.EOF) {
					reason = "EOF"
				}
			} else if string(command.bytes) == "stop" {
				reason = "STOP"
			} else if update != nil {
				// The next line is read only after this one is applied.
				select {
				case updates <- command.bytes:
					continue
				case <-finished:
					clear(command.bytes)
					return
				}
			}
			clear(command.bytes)
			control <- reason
			return
		}
	}()
	if encoder.Encode(Record{Phase: "starting"}) != nil {
		return finish("OUTPUT_FAILED", true)
	}
	results := make(chan construction)
	abandoned := make(chan struct{})
	defer close(abandoned)
	startupEnd := time.Now().Add(limit.Startup)
	building, cancelBuilding := context.WithCancel(ctx)
	defer cancelBuilding()
	go func() {
		result := construct(building, makeRoute, config)
		select {
		case results <- result:
		case <-abandoned:
			// A late constructor result still has an owner. The earlier timeout
			// receipt remains unconfirmed even if this later close succeeds.
			if result.route != nil {
				closeRoute(result.route)
			}
		}
	}()
	shutdown := func(reason string, known *construction) int {
		cancelBuilding()
		cleanupEnd := time.Now().Add(limit.Cleanup)
		deadline := time.NewTimer(time.Until(cleanupEnd))
		defer deadline.Stop()
		var built construction
		if known == nil {
			select {
			case built = <-results:
			case <-deadline.C:
				return finish(reason, false)
			}
		} else {
			built = *known
		}
		if !time.Now().Before(cleanupEnd) {
			return finish(reason, false)
		}
		if built.panic || errors.Is(built.err, ErrCleanupUnconfirmed) {
			return finish(reason, false)
		}
		if built.route == nil {
			return finish(reason, true)
		}
		closed := make(chan bool, 1)
		go func() { closed <- closeRoute(built.route) }()
		select {
		case confirmed := <-closed:
			return finish(reason, confirmed && time.Now().Before(cleanupEnd))
		case <-deadline.C:
			return finish(reason, false)
		}
	}
	startup := time.NewTimer(time.Until(startupEnd))
	defer startup.Stop()
	var built construction
	select {
	case built = <-results:
	case reason := <-control:
		return shutdown(reason, nil)
	case <-ctx.Done():
		return shutdown("SIGNAL", nil)
	case <-lease:
		return shutdown("LEASE", nil)
	case <-startup.C:
		return shutdown("STARTUP_TIMEOUT", nil)
	}
	if !time.Now().Before(startupEnd) {
		return shutdown("STARTUP_TIMEOUT", &built)
	}
	if built.panic || built.err != nil || built.route == nil {
		return shutdown("STARTUP_FAILED", &built)
	}
	// Do not publish readiness for an already observed owner cancellation.
	select {
	case reason := <-control:
		return shutdown(reason, &built)
	case <-ctx.Done():
		return shutdown("SIGNAL", &built)
	case <-lease:
		return shutdown("LEASE", &built)
	default:
	}
	if leaseOver() {
		return shutdown("LEASE", &built)
	}
	number := port(built.route)
	if number < 1 || number > 65535 {
		return shutdown("STARTUP_FAILED", &built)
	}
	if encoder.Encode(Record{Phase: "ready", Port: number}) != nil {
		return shutdown("OUTPUT_FAILED", &built)
	}
	for {
		select {
		case reason := <-control:
			return shutdown(reason, &built)
		case line := <-updates:
			record, ok := apply(update, built.route, line)
			clear(line)
			if !ok {
				return shutdown("INVALID_CONTROL", &built)
			}
			if encoder.Encode(record) != nil {
				return shutdown("OUTPUT_FAILED", &built)
			}
		case <-ctx.Done():
			return shutdown("SIGNAL", &built)
		case <-lease:
			return shutdown("LEASE", &built)
		}
	}
}

func apply(update Update, route Route, line []byte) (record Record, ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	return update(route, line)
}
