package routeowner

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"
)

func decodeAny(raw []byte) (string, time.Duration, bool) { return string(raw), 0, len(raw) > 0 }

func lastRecord(t *testing.T, text string) Record {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(text), "\n")
	var record Record
	if json.Unmarshal([]byte(lines[len(lines)-1]), &record) != nil {
		t.Fatal("No final record")
	}
	return record
}

func TestStopDuringStartupCancelsACancellableConstructor(t *testing.T) {
	reader, writer := io.Pipe()
	var output strings.Builder
	cancelled := make(chan struct{})
	done := make(chan int, 1)
	go func() {
		done <- RunCancellable(context.Background(), reader, &output, decodeAny,
			func(ctx context.Context, _ string) (Route, error) {
				<-ctx.Done()
				close(cancelled)
				return nil, ctx.Err()
			}, Bounds{Input: time.Second, Startup: time.Minute, Cleanup: time.Second})
	}()
	writer.Write([]byte("configuration\n"))
	time.Sleep(50 * time.Millisecond)
	writer.Write([]byte("stop\n"))
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("The constructor was not cancelled")
	}
	if code := <-done; code != 0 {
		t.Fatalf("Exit status %d", code)
	}
	writer.Close()
	if record := lastRecord(t, output.String()); record.Phase != "closed" || record.Reason != "STOP" || record.Cleanup != "CONFIRMED" {
		t.Fatalf("Unexpected final record %+v", record)
	}
}

func TestStartupTimeoutCancelsACancellableConstructor(t *testing.T) {
	reader, writer := io.Pipe()
	defer writer.Close()
	var output strings.Builder
	code := make(chan int, 1)
	go func() {
		code <- RunCancellable(context.Background(), reader, &output, decodeAny,
			func(ctx context.Context, _ string) (Route, error) { <-ctx.Done(); return nil, ctx.Err() },
			Bounds{Input: time.Second, Startup: 100 * time.Millisecond, Cleanup: time.Second})
	}()
	writer.Write([]byte("configuration\n"))
	select {
	case <-code:
	case <-time.After(5 * time.Second):
		t.Fatal("Startup timeout did not finish")
	}
	if record := lastRecord(t, output.String()); record.Reason != "STARTUP_TIMEOUT" || record.Cleanup != "CONFIRMED" {
		t.Fatalf("Unexpected final record %+v", record)
	}
}

type bounded string

func (bounded) RouteBounds() (time.Duration, time.Duration) {
	return 100 * time.Millisecond, time.Second
}

// A configuration's own bounds replace the process's: a startup that would
// otherwise wait a minute times out at the configuration's bound.
func TestConfigurationBoundsApply(t *testing.T) {
	reader, writer := io.Pipe()
	defer writer.Close()
	var output strings.Builder
	code := make(chan int, 1)
	go func() {
		code <- RunCancellable(context.Background(), reader, &output,
			func(raw []byte) (bounded, time.Duration, bool) { return bounded(raw), 0, len(raw) > 0 },
			func(ctx context.Context, _ bounded) (Route, error) { <-ctx.Done(); return nil, ctx.Err() },
			Bounds{Input: time.Second, Startup: time.Minute, Cleanup: time.Second})
	}()
	writer.Write([]byte("configuration\n"))
	select {
	case <-code:
	case <-time.After(5 * time.Second):
		t.Fatal("The configuration's startup bound did not apply")
	}
	if record := lastRecord(t, output.String()); record.Reason != "STARTUP_TIMEOUT" {
		t.Fatalf("Unexpected final record %+v", record)
	}
}
