package dispatch

import (
	"bufio"
	"context"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	user     = "dispatch_user_123456"
	pass     = "dispatch_pass_123456"
	realm    = "dispatch_realm_12345"
	routeKey = "route_user_1234567890"
	routePw  = "route_password_123456"
)

var auth = "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))

func listen(t *testing.T, handle func(net.Conn)) int {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal("No listener")
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go handle(conn)
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port
}

func echo(conn net.Conn) { defer conn.Close(); io.Copy(conn, conn) }

// A route stand-in: an authenticated CONNECT proxy that records targets and
// echoes the tunnel, including any bytes sent with the CONNECT.
type route struct {
	port int
	mu   sync.Mutex
	seen []string
}

func (r *route) targets() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.seen...)
}

func newRoute(t *testing.T) *route {
	r := &route{}
	r.port = listen(t, func(conn net.Conn) {
		defer conn.Close()
		reader := bufio.NewReader(conn)
		request, err := http.ReadRequest(reader)
		if err != nil {
			return
		}
		r.mu.Lock()
		r.seen = append(r.seen, request.Host)
		r.mu.Unlock()
		if request.Header.Get("Proxy-Authorization") != basic(routeKey, routePw) {
			io.WriteString(conn, "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")
			return
		}
		io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
		io.Copy(conn, reader)
	})
	return r
}

// Direct connections to *.test names go to loopback ports named by the port.
func fakeDirect(t *testing.T, ports map[string]int) {
	t.Helper()
	previous := dial
	dial = func(ctx context.Context, address string) (net.Conn, error) {
		host, _, _ := net.SplitHostPort(address)
		if port, ok := ports[host]; ok {
			return (&net.Dialer{}).DialContext(ctx, "tcp4", "127.0.0.1:"+strconv.Itoa(port))
		}
		return nil, io.ErrClosedPipe
	}
	t.Cleanup(func() { dial = previous })
}

func start(t *testing.T) *Dispatcher {
	t.Helper()
	d, err := New(user, pass, realm)
	if err != nil {
		t.Fatal("Not started")
	}
	t.Cleanup(func() { d.Close() })
	return d
}

func rule(t *testing.T, hosts, state string, port int) Rule {
	t.Helper()
	var value Rule
	var err error
	if state == Ready {
		value, err = NewRule(hosts, state, port, routeKey, routePw)
	} else {
		value, err = NewRule(hosts, state, 0, "", "")
	}
	if err != nil {
		t.Fatal("Bad rule")
	}
	return value
}

// A tunnel whose reads first return what reading its CONNECT response
// buffered: tunnelled bytes can arrive with the response.
type bufferedTunnel struct {
	net.Conn
	reader *bufio.Reader
}

func (c bufferedTunnel) Read(p []byte) (int, error) { return c.reader.Read(p) }

func connect(t *testing.T, d *Dispatcher, target, early string) (net.Conn, int) {
	t.Helper()
	conn, err := net.Dial("tcp4", "127.0.0.1:"+strconv.Itoa(d.Port()))
	if err != nil {
		t.Fatal("Not listening")
	}
	io.WriteString(conn, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\nProxy-Authorization: "+auth+"\r\n\r\n"+early)
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, &http.Request{Method: http.MethodConnect})
	if err != nil {
		conn.Close()
		return nil, 0
	}
	return bufferedTunnel{conn, reader}, response.StatusCode
}

func roundTrip(conn net.Conn, text string) bool {
	io.WriteString(conn, text)
	got := make([]byte, len(text))
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, err := io.ReadFull(conn, got)
	return err == nil && string(got) == text
}

func closed(conn net.Conn) bool {
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, err := conn.Read(make([]byte, 1))
	return err == io.EOF || err != nil && !strings.Contains(err.Error(), "timeout")
}

func TestNewRefusesBadCredentials(t *testing.T) {
	for _, values := range [][3]string{{"short", pass, realm}, {user, "has space in it 123", realm}, {user, pass, ""}} {
		if d, err := New(values[0], values[1], values[2]); err == nil || d != nil {
			t.Fatal("Bad credentials accepted")
		}
	}
}

func TestATableChangeClosesTunnelsItReclassifies(t *testing.T) {
	d := start(t)
	r := newRoute(t)
	fakeDirect(t, map[string]int{"owned.test": listen(t, echo), "other.test": listen(t, echo)})
	if d.Apply(1, nil) != nil {
		t.Fatal("Table refused")
	}
	routedEarly, status := connect(t, d, "owned.test:9", "")
	if status != http.StatusOK || !roundTrip(routedEarly, "direct") {
		t.Fatal("Direct tunnel failed")
	}
	untouched, status := connect(t, d, "other.test:9", "")
	if status != http.StatusOK || !roundTrip(untouched, "other") {
		t.Fatal("Direct tunnel failed")
	}
	// Moving owned.test onto a route closes its direct tunnel; the other stays.
	if d.Apply(2, []Rule{rule(t, "owned.test", Ready, r.port)}) != nil {
		t.Fatal("Table refused")
	}
	if !closed(routedEarly) {
		t.Fatal("Direct tunnel survived the route change")
	}
	if !roundTrip(untouched, "still") {
		t.Fatal("Unaffected tunnel closed")
	}
	routed, status := connect(t, d, "owned.test:443", "")
	if status != http.StatusOK || !roundTrip(routed, "routed") || strings.Join(r.targets(), ",") != "owned.test:443" {
		t.Fatal("Routed tunnel failed")
	}
	// Another route, or a failed one, closes it too.
	other := newRoute(t)
	if d.Apply(3, []Rule{rule(t, "owned.test", Ready, other.port)}) != nil || !closed(routed) {
		t.Fatal("Tunnel on the replaced route survived")
	}
	again, _ := connect(t, d, "owned.test:443", "")
	if d.Apply(4, []Rule{rule(t, "owned.test", Failed, 0)}) != nil || !closed(again) {
		t.Fatal("Tunnel on the failed route survived")
	}
	if _, status := connect(t, d, "owned.test:443", ""); status != http.StatusServiceUnavailable {
		t.Fatal("Failed route not refused")
	}
	untouched.Close()
}

func TestATunnelOpenedAgainstAnOlderTableIsRefused(t *testing.T) {
	d := start(t)
	r := newRoute(t)
	port := listen(t, echo)
	entered, release := make(chan struct{}), make(chan struct{})
	previous := dial
	dial = func(ctx context.Context, address string) (net.Conn, error) {
		close(entered)
		<-release
		return (&net.Dialer{}).DialContext(ctx, "tcp4", "127.0.0.1:"+strconv.Itoa(port))
	}
	t.Cleanup(func() { dial = previous })
	result := make(chan int, 1)
	go func() { _, status := connect(t, d, "owned.test:9", ""); result <- status }()
	<-entered
	if d.Apply(1, []Rule{rule(t, "owned.test", Ready, r.port)}) != nil {
		t.Fatal("Table refused")
	}
	close(release)
	if status := <-result; status != http.StatusServiceUnavailable {
		t.Fatal("A direct tunnel opened after its host was routed")
	}
}

func TestNamesUnderARoutedPatternAreRefusedNotDirect(t *testing.T) {
	d := start(t)
	r := newRoute(t)
	dialed := false
	previous := dial
	dial = func(ctx context.Context, address string) (net.Conn, error) {
		dialed = true
		return nil, io.ErrClosedPipe
	}
	t.Cleanup(func() { dial = previous })
	d.Apply(1, []Rule{rule(t, "*.ttvnw.net,*-abematv.akamaized.net", Ready, r.port)})
	for _, target := range []string{"a_b.ttvnw.net:443", "x.y-abematv.akamaized.net:443", "A_B.TTVNW.NET.:443"} {
		if _, status := connect(t, d, target, ""); status != http.StatusServiceUnavailable {
			t.Fatal("Not refused: " + target)
		}
	}
	if dialed || len(r.targets()) != 0 {
		t.Fatal("A refused name was dialled")
	}
}

func TestPipelinedBytesFollowTheirTunnelAndHttpStopsAtOneRequest(t *testing.T) {
	d := start(t)
	r := newRoute(t)
	requests := make(chan string, 4)
	server := listen(t, func(conn net.Conn) {
		defer conn.Close()
		reader := bufio.NewReader(conn)
		for {
			request, err := http.ReadRequest(reader)
			if err != nil {
				return
			}
			requests <- request.URL.Path
			io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
		}
	})
	fakeDirect(t, map[string]int{"plain.test": server})
	d.Apply(1, []Rule{rule(t, "owned.test", Ready, r.port)})
	// Bytes sent with the CONNECT reach the route ahead of later ones.
	conn, status := connect(t, d, "owned.test:443", "early")
	if status != http.StatusOK || !roundTrip(conn, "") {
		t.Fatal("Routed tunnel failed")
	}
	got := make([]byte, 5)
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := io.ReadFull(conn, got); err != nil || string(got) != "early" {
		t.Fatal("Early bytes lost")
	}
	conn.Close()
	plain, err := net.Dial("tcp4", "127.0.0.1:"+strconv.Itoa(d.Port()))
	if err != nil {
		t.Fatal("Not listening")
	}
	defer plain.Close()
	one := "GET http://plain.test/one HTTP/1.1\r\nHost: plain.test\r\nProxy-Authorization: " + auth + "\r\n\r\n"
	io.WriteString(plain, one+strings.Replace(one, "/one", "/two", 2))
	response, err := http.ReadResponse(bufio.NewReader(plain), nil)
	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatal("Forward failed")
	}
	if <-requests != "/one" {
		t.Fatal("Wrong request")
	}
	select {
	case path := <-requests:
		t.Fatal("A pipelined request was forwarded: " + path)
	case <-time.After(300 * time.Millisecond):
	}
	// Routed hosts are never forwarded as plain HTTP, and bodies are bounded.
	for target, want := range map[string]int{"GET http://owned.test/ HTTP/1.1\r\nHost: owned.test\r\n": http.StatusForbidden,
		"POST http://plain.test/ HTTP/1.1\r\nHost: plain.test\r\nContent-Length: 2000000\r\n": http.StatusRequestEntityTooLarge} {
		conn, _ := net.Dial("tcp4", "127.0.0.1:"+strconv.Itoa(d.Port()))
		io.WriteString(conn, target+"Proxy-Authorization: "+auth+"\r\n\r\n")
		response, err := http.ReadResponse(bufio.NewReader(conn), nil)
		conn.Close()
		if err != nil || response.StatusCode != want {
			t.Fatal("Unexpected plain-HTTP answer")
		}
	}
}

func TestUnauthenticatedConnectionsCannotTakeEverySlot(t *testing.T) {
	previous, timeout := MaxPending, PendingTimeout
	MaxPending, PendingTimeout = 2, 300*time.Millisecond
	t.Cleanup(func() { MaxPending, PendingTimeout = previous, timeout })
	d := start(t)
	fakeDirect(t, map[string]int{"owned.test": listen(t, echo)})
	d.Apply(1, nil)
	var idle []net.Conn
	for range 2 {
		conn, _ := net.Dial("tcp4", "127.0.0.1:"+strconv.Itoa(d.Port()))
		idle = append(idle, conn)
	}
	time.Sleep(50 * time.Millisecond)
	extra, _ := net.Dial("tcp4", "127.0.0.1:"+strconv.Itoa(d.Port()))
	if !closed(extra) {
		t.Fatal("A connection beyond the pending budget was kept")
	}
	for _, conn := range idle {
		if !closed(conn) {
			t.Fatal("An idle unauthenticated connection was kept")
		}
	}
	if conn, status := connect(t, d, "owned.test:9", ""); status != http.StatusOK || !roundTrip(conn, "ok") {
		t.Fatal("Authenticated connection refused after the pending ones closed")
	}
}

func TestLocalhostNamesDialLoopbackWithoutDNS(t *testing.T) {
	for _, host := range []string{"localhost", "owned-abema.localhost", "A.B.LOCALHOST", "x.localhost."} {
		if !loopbackName(host) {
			t.Errorf("%q is a localhost name", host)
		}
	}
	for _, host := range []string{"localhost.example", "notlocalhost", "example.com", "127.0.0.1", ""} {
		if loopbackName(host) {
			t.Errorf("%q is not a localhost name", host)
		}
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		if conn, err := listener.Accept(); err == nil {
			conn.Close()
		}
	}()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	conn, err := dial(context.Background(), net.JoinHostPort("owned-abema.localhost", port))
	if err != nil {
		t.Fatal("A localhost name did not reach the loopback listener")
	}
	conn.Close()
}
