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

	"net.fstab.tachiai/routebridge/internal/dispatch"
	"net.fstab.tachiai/routebridge/internal/routeowner"
	"net.fstab.tachiai/routebridge/internal/transportlimits"
)

const (
	username = "dispatch_user_123456"
	password = "PRIVATE_dispatch_pass"
	realm    = "dispatch_realm_123456"
	upUser   = "route_user_1234567890"
	upPass   = "PRIVATE_route_password"
	abema    = "abema.tv,api.p-c3-e.abema-tv.com,*-abematv.akamaized.net"
	twitch   = "gql.twitch.tv,*.ttvnw.net"
)

func basicAuth(user, pass string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
}

func configLine() string {
	raw, _ := json.Marshal(map[string]string{"username": username, "password": password, "realm": realm})
	return string(raw)
}

func TestConfigurationIsExact(t *testing.T) {
	if _, _, ok := decode([]byte(configLine())); !ok {
		t.Fatal("Valid configuration refused")
	}
	for _, raw := range []string{"", "{}", "null", configLine() + configLine(),
		strings.TrimSuffix(configLine(), "}") + `,"extra":"x"}`, strings.Replace(configLine(), username, "short", 1)} {
		config, _, ok := decode([]byte(raw))
		if ok {
			if _, err := makeRoute(config); err == nil {
				t.Fatal("Invalid configuration accepted")
			}
		}
	}
}

// The desktop passes the core's route_transport_limits; they are checked,
// bound the dispatcher and set its connection limits.
func TestConfigurationCarriesTheCoresLimits(t *testing.T) {
	t.Cleanup(func() {
		transportlimits.Set(transportlimits.Default)
		dispatch.MaxConnections = int(transportlimits.Default.DispatcherConnections)
		dispatch.MaxPending = int(transportlimits.Default.DispatcherPending)
		dispatch.PendingTimeout = transportlimits.Duration(transportlimits.Default.DispatcherPendingMs)
		dispatch.TunnelIdleTimeout = transportlimits.Duration(transportlimits.Default.TunnelIdleMs)
	})
	if config, _, ok := decode([]byte(configLine())); !ok || config.limits != transportlimits.Default {
		t.Fatal("A configuration without limits must run with the defaults")
	}
	changed := transportlimits.Default
	changed.DispatcherStartupMs, changed.CleanupMs, changed.DialMs = 1234, 2345, 3456
	changed.DispatcherConnections, changed.DispatcherPending, changed.DispatcherPendingMs = 7, 3, 4567
	limits, _ := json.Marshal(changed)
	with := strings.TrimSuffix(configLine(), "}") + `,"limits":` + string(limits) + `}`
	config, _, ok := decode([]byte(with))
	if !ok || config.limits != changed {
		t.Fatal("Valid limits refused")
	}
	if startup, cleanup := config.RouteBounds(); startup != 1234*time.Millisecond || cleanup != 2345*time.Millisecond {
		t.Fatalf("Bounds %v %v", startup, cleanup)
	}
	route, err := makeRoute(config)
	if err != nil {
		t.Fatal(err)
	}
	defer route.Close()
	if transportlimits.Current() != changed || dispatch.MaxConnections != 7 || dispatch.MaxPending != 3 ||
		dispatch.PendingTimeout != 4567*time.Millisecond {
		t.Fatal("The limits were not applied")
	}
	for _, raw := range []string{
		strings.TrimSuffix(configLine(), "}") + `,"limits":{}}`,
		strings.TrimSuffix(configLine(), "}") + `,"limits":"x"}`,
		strings.Replace(with, `"dispatcherPending":3`, `"dispatcherPending":0`, 1),
		strings.Replace(with, `"stopMs":7000`, `"stopMs":7000,"extra":1`, 1),
	} {
		if _, _, ok := decode([]byte(raw)); ok {
			t.Fatal("Invalid limits accepted")
		}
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
		t.Fatal("No record")
		return routeowner.Record{}
	}
}

type started struct {
	input    *io.PipeWriter
	out      *output
	code     chan int
	port     int
	revision int
}

func start(t *testing.T) *started {
	t.Helper()
	reader, writer := io.Pipe()
	run := &started{input: writer, out: &output{records: make(chan routeowner.Record, 8)}, code: make(chan int, 1)}
	go func() {
		run.code <- routeowner.RunUpdating(context.Background(), reader, run.out, decode, makeRoute,
			routeowner.Bounds{Input: time.Second, Startup: 5 * time.Second, Cleanup: 2 * time.Second}, update)
	}()
	t.Cleanup(func() { writer.Close(); reader.Close() })
	io.WriteString(writer, configLine()+"\n")
	if run.out.next(t).Phase != "starting" {
		t.Fatal("Not starting")
	}
	ready := run.out.next(t)
	if ready.Phase != "ready" || ready.Port < 1 {
		t.Fatal("Not ready")
	}
	run.port = ready.Port
	return run
}

func (s *started) table(t *testing.T, routes ...map[string]any) {
	t.Helper()
	s.revision++
	if routes == nil {
		routes = []map[string]any{}
	}
	raw, _ := json.Marshal(map[string]any{"revision": s.revision, "routes": routes})
	io.WriteString(s.input, string(raw)+"\n")
	if record := s.out.next(t); record.Phase != "applied" || record.Revision != s.revision {
		t.Fatal("Table not applied")
	}
}

func (s *started) stop(t *testing.T) {
	t.Helper()
	io.WriteString(s.input, "stop\n")
	if record := s.out.next(t); record.Phase != "closed" || record.Reason != "STOP" || record.Cleanup != "CONFIRMED" {
		t.Fatal("Unexpected close")
	}
	<-s.code
	s.out.mu.Lock()
	defer s.out.mu.Unlock()
	if text := s.out.text.String(); strings.Contains(text, "PRIVATE") || strings.Contains(text, username) || strings.Contains(text, upUser) ||
		strings.Contains(text, "abema") {
		t.Fatal("Private configuration echoed")
	}
}

func ready(hosts string, port int) map[string]any {
	return map[string]any{"hosts": hosts, "state": "ready", "port": port, "username": upUser, "password": upPass}
}

// A fake route-sidecar: an authenticated CONNECT proxy that records targets
// and echoes the tunnel.
type upstream struct {
	port int
	mu   sync.Mutex
	seen []string
}

func (u *upstream) targets() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]string(nil), u.seen...)
}

func newUpstream(t *testing.T) *upstream {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal("No listener")
	}
	t.Cleanup(func() { listener.Close() })
	u := &upstream{port: listener.Addr().(*net.TCPAddr).Port}
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer connection.Close()
				reader := bufio.NewReader(connection)
				request, err := http.ReadRequest(reader)
				if err != nil {
					return
				}
				u.mu.Lock()
				u.seen = append(u.seen, request.Host)
				u.mu.Unlock()
				if request.Method != http.MethodConnect || request.Header.Get("Proxy-Authorization") != basicAuth(upUser, upPass) {
					io.WriteString(connection, "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")
					return
				}
				io.WriteString(connection, "HTTP/1.1 200 Connection established\r\n\r\n")
				io.Copy(connection, reader)
			}()
		}
	}()
	return u
}

func echoServer(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal("No listener")
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			go func() { defer connection.Close(); io.Copy(connection, connection) }()
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port
}

func connect(t *testing.T, port int, target, auth string) (net.Conn, *http.Response) {
	t.Helper()
	connection, err := net.Dial("tcp4", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		t.Fatal("Dispatcher not listening")
	}
	header := ""
	if auth != "" {
		header = "Proxy-Authorization: " + auth + "\r\n"
	}
	io.WriteString(connection, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n"+header+"\r\n")
	response, err := http.ReadResponse(bufio.NewReader(connection), &http.Request{Method: http.MethodConnect})
	if err != nil {
		connection.Close()
		t.Fatal("No response")
	}
	return connection, response
}

func status(t *testing.T, port int, target, auth string) int {
	t.Helper()
	connection, response := connect(t, port, target, auth)
	connection.Close()
	return response.StatusCode
}

func echoes(t *testing.T, connection net.Conn) bool {
	t.Helper()
	defer connection.Close()
	io.WriteString(connection, "ping")
	got := make([]byte, 4)
	connection.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, err := io.ReadFull(connection, got)
	return err == nil && string(got) == "ping"
}

func TestRoutedHostsGoOnlyToTheirRouteAndOthersGoDirect(t *testing.T) {
	run := start(t)
	auth := basicAuth(username, password)
	abemaRoute, twitchRoute, echo := newUpstream(t), newUpstream(t), echoServer(t)
	// Before a table, and with credentials missing or wrong, nothing is served.
	for _, provided := range []string{"", basicAuth(username, "PRIVATE_wrong_password"), basicAuth(upUser, upPass)} {
		connection, response := connect(t, run.port, "127.0.0.1:"+strconv.Itoa(echo), provided)
		connection.Close()
		if response.StatusCode != http.StatusProxyAuthRequired || response.Header.Get("Proxy-Authenticate") != `Basic realm="`+realm+`"` {
			t.Fatal("Missing or wrong credentials were not challenged")
		}
	}
	run.table(t, ready(abema, abemaRoute.port), ready(twitch, twitchRoute.port))
	for _, target := range []string{"abema.tv:443", "vod-abematv.akamaized.net:443", "ABEMA.TV.:443", "gql.twitch.tv:443", "video-edge-1.ttvnw.net:443"} {
		connection, response := connect(t, run.port, target, auth)
		if response.StatusCode != http.StatusOK || !echoes(t, connection) {
			t.Fatal("Routed tunnel failed: " + target)
		}
	}
	if got := strings.Join(abemaRoute.targets(), ","); got != "abema.tv:443,vod-abematv.akamaized.net:443,abema.tv:443" {
		t.Fatal("ABEMA route saw " + got)
	}
	if got := strings.Join(twitchRoute.targets(), ","); got != "gql.twitch.tv:443,video-edge-1.ttvnw.net:443" {
		t.Fatal("Twitch route saw " + got)
	}
	// An unrouted host goes direct, never through a route.
	connection, response := connect(t, run.port, "127.0.0.1:"+strconv.Itoa(echo), auth)
	if response.StatusCode != http.StatusOK || !echoes(t, connection) {
		t.Fatal("Direct tunnel failed")
	}
	if len(abemaRoute.targets()) != 3 || len(twitchRoute.targets()) != 2 {
		t.Fatal("Unrouted host went through a route")
	}
	run.stop(t)
}

func TestRoutedHostsAreRefusedWhileTheirRouteIsNotReady(t *testing.T) {
	run := start(t)
	auth := basicAuth(username, password)
	route := newUpstream(t)
	for _, state := range []string{"starting", "failed"} {
		run.table(t, map[string]any{"hosts": abema, "state": state})
		if code := status(t, run.port, "abema.tv:443", auth); code != http.StatusServiceUnavailable {
			t.Fatal("Routed host not refused while " + state)
		}
	}
	// A ready entry whose route has gone: refused, not direct.
	dead, _ := net.Listen("tcp4", "127.0.0.1:0")
	port := dead.Addr().(*net.TCPAddr).Port
	dead.Close()
	run.table(t, ready(abema, port))
	if code := status(t, run.port, "abema.tv:443", auth); code != http.StatusBadGateway {
		t.Fatal("Dead route not refused")
	}
	// A route that refuses the tunnel is not bypassed either.
	run.table(t, map[string]any{"hosts": abema, "state": "ready", "port": route.port, "username": upUser, "password": "PRIVATE_other_password"})
	if code := status(t, run.port, "abema.tv:443", auth); code != http.StatusBadGateway {
		t.Fatal("Refused route not reported")
	}
	run.stop(t)
}

func TestPlainHttpIsForwardedDirectOnlyForUnroutedHosts(t *testing.T) {
	run := start(t)
	auth := basicAuth(username, password)
	seen := make(chan http.Header, 1)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Clone()
		body, _ := io.ReadAll(r.Body)
		w.Write([]byte("ok " + r.URL.RequestURI() + " " + string(body)))
	})}
	listener, _ := net.Listen("tcp4", "127.0.0.1:0")
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	run.table(t, map[string]any{"hosts": abema, "state": "starting"})
	request := func(target, body string) (int, string) {
		connection, err := net.Dial("tcp4", "127.0.0.1:"+strconv.Itoa(run.port))
		if err != nil {
			t.Fatal("Dispatcher not listening")
		}
		defer connection.Close()
		url, _ := http.NewRequest(http.MethodPost, target, strings.NewReader(body))
		url.Header.Set("Proxy-Authorization", auth)
		url.WriteProxy(connection)
		response, err := http.ReadResponse(bufio.NewReader(connection), url)
		if err != nil {
			return 0, ""
		}
		text, _ := io.ReadAll(response.Body)
		return response.StatusCode, string(text)
	}
	if code, text := request("http://"+listener.Addr().String()+"/path?x=1", "data"); code != http.StatusOK || text != "ok /path?x=1 data" {
		t.Fatal("Direct forward failed: " + text)
	}
	if header := <-seen; header.Get("Proxy-Authorization") != "" {
		t.Fatal("Proxy credentials forwarded")
	}
	if code, _ := request("http://abema.tv/", ""); code != http.StatusForbidden {
		t.Fatal("Routed plain-HTTP request not refused")
	}
	run.stop(t)
}

func TestTablesAreValidatedAndOnlyMoveForward(t *testing.T) {
	for _, line := range []string{
		`{"revision":1}`, `{"routes":[]}`, `{"revision":1,"routes":[],"extra":1}`,
		`{"revision":1,"routes":[{"hosts":"abema.tv","state":"ready"}]}`,
		`{"revision":1,"routes":[{"hosts":"abema.tv","state":"starting","port":5}]}`,
		`{"revision":1,"routes":[{"hosts":"*.example.com","state":"failed"}]}`,
		`{"revision":1,"routes":[{"hosts":"abema.tv","state":"other"}]}`,
		`{"revision":1,"routes":[{"hosts":"abema.tv","state":"ready","port":5,"username":"short","password":"` + upPass + `"}]}`,
	} {
		run := start(t)
		io.WriteString(run.input, line+"\n")
		if record := run.out.next(t); record.Phase != "closed" || record.Reason != "INVALID_CONTROL" || record.Cleanup != "CONFIRMED" {
			t.Fatal("Invalid table accepted: " + line)
		}
	}
	run := start(t)
	run.table(t)
	io.WriteString(run.input, `{"revision":1,"routes":[]}`+"\n")
	if record := run.out.next(t); record.Phase != "closed" || record.Reason != "INVALID_CONTROL" {
		t.Fatal("Replayed revision accepted")
	}
}
