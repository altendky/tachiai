package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"net.fstab.tachiai/routebridge/internal/routeowner"
	"net.fstab.tachiai/routebridge/internal/transportlimits"
)

const (
	username = "fixture_username_1234"
	password = "PRIVATE_password_1234"
	realm    = "fixture_realm_1234"
	// Never echoed: outputs are checked for "PRIVATE".
	privateTransport = `{"value":"PRIVATE_TRANSPORT"}`
)

// line is one configuration line; transport is the model's transport object.
func line(kind, transport string) string {
	raw, _ := json.Marshal(map[string]any{"kind": kind, "transport": json.RawMessage(transport), "username": username,
		"password": password, "realm": realm, "allowedHosts": "owned.test"})
	return string(raw)
}

func TestConfigurationAcceptsOnlyTheKindsThisBuildRuns(t *testing.T) {
	kinds := []string{"wireguard", "http-connect", "socks5"}
	if nativeBuild {
		kinds = append(kinds, "openvpn", "openconnect")
	}
	for _, kind := range kinds {
		if value, ok := decodeConfiguration([]byte(line(kind, privateTransport))); !ok || value.Kind != kind {
			t.Fatal("Valid configuration refused: " + kind)
		}
	}
	if !nativeBuild {
		for _, kind := range []string{"openvpn", "openconnect"} {
			if _, ok := decodeConfiguration([]byte(line(kind, privateTransport))); ok {
				t.Fatal("Native kind accepted without a native build: " + kind)
			}
		}
	}
	valid := line("socks5", privateTransport)
	for _, raw := range []string{
		"", "null", "{}", line("telnet", privateTransport), line("", privateTransport),
		strings.Replace(valid, privateTransport, `""`, 1), strings.Replace(valid, privateTransport, `"PRIVATE"`, 1),
		strings.Replace(valid, privateTransport, `{"p":"`+strings.Repeat("p", 17408)+`"}`, 1), valid + valid,
		strings.TrimSuffix(valid, "}") + `,"kind":"wireguard"}`,
		strings.TrimSuffix(valid, "}") + `,"leaseSeconds":900}`,
		strings.Replace(valid, username, "short", 1),
		strings.Replace(valid, `"owned.test"`, `""`, 1),
		strings.Replace(valid, "PRIVATE_TRANSPORT", "\xff", 1),
	} {
		if _, ok := decodeConfiguration([]byte(raw)); ok {
			t.Fatal("Invalid configuration accepted")
		}
	}
}

// The desktop passes the core's route_transport_limits; they are checked
// and bound the route, and a configuration without them runs with the same
// defaults.
func TestConfigurationCarriesTheCoresLimits(t *testing.T) {
	valid := line("socks5", privateTransport)
	if value, ok := decodeConfiguration([]byte(valid)); !ok || value.Limits != transportlimits.Default {
		t.Fatal("A configuration without limits must run with the defaults")
	}
	changed := transportlimits.Default
	changed.StartupMs, changed.NativeStartupMs, changed.CleanupMs = 1234, 45678, 2345
	limits, _ := json.Marshal(changed)
	with := strings.TrimSuffix(valid, "}") + `,"limits":` + string(limits) + `}`
	value, ok := decodeConfiguration([]byte(with))
	if !ok || value.Limits != changed {
		t.Fatal("Valid limits refused")
	}
	startup, cleanup := value.RouteBounds()
	want := 1234 * time.Millisecond
	if nativeStartup {
		want = 45678 * time.Millisecond
	}
	if startup != want || cleanup != 2345*time.Millisecond {
		t.Fatalf("Bounds %v %v", startup, cleanup)
	}
	for _, raw := range []string{
		strings.TrimSuffix(valid, "}") + `,"limits":{}}`,
		strings.TrimSuffix(valid, "}") + `,"limits":null}`,
		strings.TrimSuffix(valid, "}") + `,"limits":"x"}`,
		strings.Replace(with, `"dialMs":30000`, `"dialMs":0`, 1),
		strings.Replace(with, `"stopMs":7000`, `"stopMs":7000,"extra":1`, 1),
		strings.TrimSuffix(with, "}") + `,"limits":` + string(limits) + `}`,
	} {
		if _, ok := decodeConfiguration([]byte(raw)); ok {
			t.Fatal("Invalid limits accepted")
		}
	}
}

func TestThisBuildOffersOnlyTheKindsItRuns(t *testing.T) {
	want := "http-connect,socks5,wireguard"
	if nativeBuild {
		want = "http-connect,openconnect,openvpn,socks5,wireguard"
	}
	if got := strings.Join(offeredKinds(), ","); got != want {
		t.Fatal("Unexpected offered kinds: " + got)
	}
}

type output struct {
	mu      sync.Mutex
	text    strings.Builder
	records chan routeowner.Record
}

func (o *output) Write(raw []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	var value routeowner.Record
	if json.Unmarshal(raw, &value) != nil {
		return 0, io.ErrUnexpectedEOF
	}
	o.text.Write(raw)
	o.records <- value
	return len(raw), nil
}

func (o *output) next(t *testing.T) routeowner.Record {
	t.Helper()
	select {
	case value := <-o.records:
		return value
	case <-time.After(5 * time.Second):
		t.Fatal("No phase record")
		return routeowner.Record{}
	}
}

type started struct {
	input *io.PipeWriter
	out   *output
	code  chan int
	port  int
}

func start(t *testing.T, raw string, build func(context.Context, configuration) (routeowner.Route, error)) *started {
	t.Helper()
	reader, writer := io.Pipe()
	run := &started{input: writer, out: &output{records: make(chan routeowner.Record, 8)}, code: make(chan int, 1)}
	go func() {
		run.code <- routeowner.RunCancellable(context.Background(), reader, run.out, decode, build,
			routeowner.Bounds{Input: time.Second, Startup: 5 * time.Second, Cleanup: 2 * time.Second})
	}()
	t.Cleanup(func() { writer.Close(); reader.Close() })
	if _, err := io.WriteString(writer, raw+"\n"); err != nil {
		t.Fatal("Configuration not delivered")
	}
	if phase := run.out.next(t).Phase; phase != "starting" {
		t.Fatal("Unexpected first phase " + phase)
	}
	ready := run.out.next(t)
	if ready.Phase != "ready" || ready.Port < 1 {
		t.Fatal("Route not ready")
	}
	run.port = ready.Port
	return run
}

func (s *started) closed(t *testing.T, reason string) {
	t.Helper()
	value := s.out.next(t)
	if value.Phase != "closed" || value.Reason != reason || value.Cleanup != "CONFIRMED" {
		t.Fatal("Unexpected closed record")
	}
	if code := <-s.code; code != 0 {
		t.Fatal("Unexpected exit status " + strconv.Itoa(code))
	}
	s.out.mu.Lock()
	defer s.out.mu.Unlock()
	if strings.Contains(s.out.text.String(), "PRIVATE") {
		t.Fatal("Private configuration echoed")
	}
}

type fixedRoute struct{ closed chan struct{} }

func (r *fixedRoute) Port() int    { return 4321 }
func (r *fixedRoute) Close() error { close(r.closed); return nil }

func TestRouteHasNoLeaseAndClosesOnlyForItsOwner(t *testing.T) {
	for _, owner := range []string{"STOP", "EOF"} {
		route := &fixedRoute{closed: make(chan struct{})}
		run := start(t, line("socks5", privateTransport), func(context.Context, configuration) (routeowner.Route, error) { return route, nil })
		select {
		case <-route.closed:
			t.Fatal("Route closed without its owner")
		case <-time.After(300 * time.Millisecond):
		}
		if owner == "STOP" {
			io.WriteString(run.input, "stop\n")
		} else {
			run.input.Close()
		}
		run.closed(t, owner)
		<-route.closed
	}
}

// An owned upstream CONNECT proxy that tunnels only owned.test:443 and echoes.
func upstream(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal("No upstream listener")
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer connection.Close()
				request, err := http.ReadRequest(bufio.NewReader(connection))
				if err != nil || request.Method != http.MethodConnect || request.Host != "owned.test:443" {
					io.WriteString(connection, "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
					return
				}
				io.WriteString(connection, "HTTP/1.1 200 Connection established\r\n\r\n")
				io.Copy(connection, connection)
			}()
		}
	}()
	host, port, _ := net.SplitHostPort(listener.Addr().String())
	return `{"host":"` + host + `","port":` + port + `,"authorization":null}`
}

func connect(t *testing.T, port int, target string, authorized bool) (net.Conn, int) {
	t.Helper()
	connection, err := net.Dial("tcp4", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		t.Fatal("Route not listening")
	}
	header := ""
	if authorized {
		header = "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password)) + "\r\n"
	}
	io.WriteString(connection, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n"+header+"\r\n")
	response, err := http.ReadResponse(bufio.NewReader(connection), &http.Request{Method: http.MethodConnect})
	if err != nil {
		connection.Close()
		return nil, 0
	}
	return connection, response.StatusCode
}

func TestHttpConnectRouteAuthenticatesRestrictsAndTunnels(t *testing.T) {
	run := start(t, line("http-connect", upstream(t)), makeRoute)
	if connection, status := connect(t, run.port, "owned.test:443", false); status != http.StatusProxyAuthRequired {
		t.Fatal("Unauthenticated CONNECT was not challenged")
	} else {
		connection.Close()
	}
	if connection, status := connect(t, run.port, "other.test:443", true); status == http.StatusOK {
		connection.Close()
		t.Fatal("Disallowed host was tunnelled")
	} else if connection != nil {
		connection.Close()
	}
	connection, status := connect(t, run.port, "owned.test:443", true)
	if status != http.StatusOK {
		t.Fatal("Authorized CONNECT refused")
	}
	io.WriteString(connection, "ping")
	echo := make([]byte, 4)
	connection.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := io.ReadFull(connection, echo); err != nil || string(echo) != "ping" {
		t.Fatal("Tunnel did not carry data")
	}
	connection.Close()
	io.WriteString(run.input, "stop\n")
	run.closed(t, "STOP")
}
