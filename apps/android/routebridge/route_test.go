package routebridge

import (
	"bufio"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

const localUser = "synthetic_local_user"
const localPassword = "synthetic_local_password"
const localRealm = "synthetic_local_realm"

// localDialWait bounds a test's dial to a route's own loopback listener. The
// route is listening before it is returned, so the kernel completes the
// handshake without waiting for the accept loop; the bound only has to outlast
// a stalled CI runner, which a 1 s bound did not (#1888).
const localDialWait = 10 * time.Second

func dialLocal(t *testing.T, r *Route) net.Conn {
	t.Helper()
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", r.Port()), localDialWait)
	if err != nil {
		t.Fatalf("Local dial failed: %v", err)
	}
	return c
}

func connect(t *testing.T, r *Route, target, auth string) (net.Conn, *bufio.Reader, int) {
	t.Helper()
	c := dialLocal(t, r)
	c.SetDeadline(time.Now().Add(10 * time.Second))
	io.WriteString(c, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n"+auth+"\r\n")
	reader := bufio.NewReader(c)
	response, err := http.ReadResponse(reader, &http.Request{Method: "CONNECT"})
	if err != nil {
		c.Close()
		t.Fatal("Local response failed")
	}
	return c, reader, response.StatusCode
}
func localAuth() string {
	return "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(localUser+":"+localPassword)) + "\r\n"
}

func TestBridgeAdmission(t *testing.T) {
	var calls atomic.Int32
	r, err := newRoute(localUser, localPassword, localRealm, "example.test,*-abematv.akamaized.net,*.ttvnw.net,*.twitchcdn.net,*.abema-tv.com", func(context.Context, string) (net.Conn, error) { calls.Add(1); return nil, errConnect }, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	for _, test := range []struct {
		target, auth string
		status       int
	}{
		{"example.test:443", "", 407}, {"example.test:443", "Proxy-Authorization: Basic invalid\r\n", 407},
		{"example.test:443", localAuth() + localAuth(), 407}, {"example.test:80", localAuth(), 403},
		{"127.0.0.1:443", localAuth(), 403}, {"example.test.evil.test:443", localAuth(), 403},
		{"evil-abematv.akamaized.net:443", localAuth(), 502}, {"nested.evil-abematv.akamaized.net:443", localAuth(), 403},
		{"video-weaver.foo.hls.ttvnw.net:443", localAuth(), 502}, {"evilttvnw.net:443", localAuth(), 403},
		{"auth.abema-tv.com:443", localAuth(), 502}, {"gateway.p-c2-x.abema-tv.com:443", localAuth(), 502},
		{"abema-tv.com:443", localAuth(), 403}, {"evilabema-tv.com:443", localAuth(), 403},
		{"gateway.p-c2-x.abema-tv.com.evil.test:443", localAuth(), 403}, {"auth.abema-tv.com:80", localAuth(), 403},
	} {
		c, _, status := connect(t, r, test.target, test.auth)
		c.Close()
		if status != test.status {
			t.Fatalf("Wrong admission status: got %d wanted %d", status, test.status)
		}
	}
	if calls.Load() != 4 {
		t.Fatal("Rejected requests contacted transport")
	}
}

func TestApprovedSubdomainPatternsExcludeApexAndLookalikes(t *testing.T) {
	for _, pattern := range []string{"*.ttvnw.net", "*.twitchcdn.net", "*.abema-tv.com"} {
		hosts, err := parseHosts(pattern)
		if err != nil {
			t.Fatal("Approved pattern refused")
		}
		r := Route{allowed: hosts}
		apex := strings.TrimPrefix(pattern, "*.")
		for _, host := range []string{"one." + apex, "one.two.three." + apex} {
			if !r.permits(host) {
				t.Fatalf("Subdomain refused: %s", host)
			}
		}
		for _, host := range []string{apex, "evil" + apex, "one." + apex + ".evil.test", "." + apex,
			"one.." + apex, "one." + apex + ".", "ONE." + apex} {
			if r.permits(host) {
				t.Fatalf("Outside or invalid host admitted: %s", host)
			}
		}
	}
	for _, pattern := range []string{"*", "*.com", "*.example.test", "*abema-tv.com", "*.*.abema-tv.com", "*.ABEMA-TV.COM"} {
		if _, err := parseHosts(pattern); err == nil {
			t.Fatalf("Unapproved pattern admitted: %s", pattern)
		}
	}
}

func TestTwitchStoryboardPatternAdmitsOnlyTheAcceptedShape(t *testing.T) {
	hosts, err := parseHosts("d*.cloudfront.net")
	if err != nil {
		t.Fatal("Storyboard pattern refused")
	}
	r := Route{allowed: hosts}
	for _, host := range []string{"d1m7jfoe9zdc1j.cloudfront.net", "dgeft87wbj63p.cloudfront.net",
		"dabcdefgh.cloudfront.net", "d" + strings.Repeat("a", 32) + ".cloudfront.net", "d12345678.cloudfront.net"} {
		if !r.permits(host) {
			t.Fatalf("Storyboard host refused: %s", host)
		}
	}
	for _, host := range []string{"example.cloudfront.net", "d123.cloudfront.net", "dabcdefg.cloudfront.net",
		"d" + strings.Repeat("a", 33) + ".cloudfront.net", "cloudfront.net", "d.cloudfront.net",
		"one.d1m7jfoe9zdc1j.cloudfront.net", "d1m7jfoe9zdc1j.two.cloudfront.net", "dabcdefgh1.cloudfront.net.evil.example",
		"dabcdefgh1.cloudfront.net.", "dabcdefgh1cloudfront.net", "dabcdefgh1.evilcloudfront.net",
		"dabcd-efgh1.cloudfront.net", "Dabcdefgh1.cloudfront.net", "DABCDEFGH1.CLOUDFRONT.NET",
		"ed1m7jfoe9zdc1j.cloudfront.net", "d1m7jfoe9zdc1j.cloudfront.com", "example.test", "usher.ttvnw.net"} {
		if r.permits(host) {
			t.Fatalf("Outside or invalid host admitted: %s", host)
		}
	}
	for _, pattern := range []string{"*.cloudfront.net", "d*.cloudfront.com", "D*.CLOUDFRONT.NET", "e*.cloudfront.net", "*d.cloudfront.net"} {
		if _, err := parseHosts(pattern); err == nil {
			t.Fatalf("Unapproved pattern admitted: %s", pattern)
		}
	}
	// Without the token, the shape is an ordinary exact host like any other.
	exact := Route{allowed: []string{"d1m7jfoe9zdc1j.cloudfront.net"}}
	if exact.permits("dabcdefgh1.cloudfront.net") {
		t.Fatal("Exact CloudFront host admitted another distribution")
	}

	var calls atomic.Int32
	route, err := newRoute(localUser, localPassword, localRealm, "example.test,d*.cloudfront.net", func(context.Context, string) (net.Conn, error) { calls.Add(1); return nil, errConnect }, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer route.Close()
	for _, test := range []struct {
		target string
		status int
	}{
		{"d1m7jfoe9zdc1j.cloudfront.net:443", 502}, {"d1m7jfoe9zdc1j.cloudfront.net:80", 403},
		{"example.cloudfront.net:443", 403}, {"d123.cloudfront.net:443", 403},
		{"one.d1m7jfoe9zdc1j.cloudfront.net:443", 403}, {"dabcdefgh1.cloudfront.net.evil.example:443", 403},
		{"unrelated.example:443", 403},
	} {
		c, _, status := connect(t, route, test.target, localAuth())
		c.Close()
		if status != test.status {
			t.Fatalf("Wrong admission status for %s: got %d wanted %d", test.target, status, test.status)
		}
	}
	if calls.Load() != 1 {
		t.Fatal("Rejected requests contacted transport")
	}
}

func TestMalformedHeadersAreBounded(t *testing.T) {
	for _, data := range []string{"CONNECT example.test:443 HTTP/1.1\n\n", strings.Repeat("x", headerLimit()+1), "CONNECT example.test:443 HTTP/1.1\r\nX: " + strings.Repeat("x", headerLimit()) + "\r\n\r\n"} {
		if _, err := readHeaders(bufio.NewReaderSize(strings.NewReader(data), headerLimit()+1)); err == nil {
			t.Fatal("Malformed headers accepted")
		}
	}
}

func TestHttpProxyAuthAndBytePreservation(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	checked := make(chan bool, 1)
	go func() {
		c, e := listener.Accept()
		if e != nil {
			return
		}
		defer c.Close()
		reader := bufio.NewReader(c)
		request, e := readHeaders(reader)
		if e != nil {
			checked <- false
			return
		}
		expected := "Basic " + base64.StdEncoding.EncodeToString([]byte("fixture:password"))
		checked <- request.Host == "example.test:443" && request.Header.Get("Proxy-Authorization") == expected
		io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\nopaque-prefix")
		io.Copy(c, reader)
	}()
	r, err := NewHttpProxy(httpTransport(listener.Addr().String(), "fixture:password"), localUser, localPassword, localRealm, "example.test")
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	c, reader, status := connect(t, r, "example.test:443", localAuth())
	defer c.Close()
	if status != 200 {
		t.Fatal("Proxy did not connect")
	}
	if !<-checked {
		t.Fatal("Remote proxy auth/destination mismatch")
	}
	first := make([]byte, len("opaque-prefix"))
	if _, err := io.ReadFull(reader, first); err != nil || string(first) != "opaque-prefix" {
		t.Fatal("Buffered tunnel prefix lost")
	}
	io.WriteString(c, "opaque-TLS-bytes")
	echo := make([]byte, len("opaque-TLS-bytes"))
	if _, err := io.ReadFull(reader, echo); err != nil || string(echo) != "opaque-TLS-bytes" {
		t.Fatal("Tunnel bytes changed")
	}
}

func TestProxyRejectsResponseWithoutFallback(t *testing.T) {
	for _, reply := range []string{"HTTP/1.1 302 Found\r\nLocation: https://example.test\r\n\r\n", "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n", "HTTP/1.1 200 OK\n\n", strings.Repeat("x", headerLimit()+2)} {
		listener, e := net.Listen("tcp4", "127.0.0.1:0")
		if e != nil {
			t.Fatal(e)
		}
		go func() {
			c, e := listener.Accept()
			if e != nil {
				return
			}
			defer c.Close()
			readHeaders(bufio.NewReader(c))
			io.WriteString(c, reply)
		}()
		r, e := NewHttpProxy(httpTransport(listener.Addr().String(), ""), localUser, localPassword, localRealm, "example.test")
		if e != nil {
			t.Fatal(e)
		}
		c, _, status := connect(t, r, "example.test:443", localAuth())
		c.Close()
		r.Close()
		listener.Close()
		if status != 502 {
			t.Fatalf("Unsafe upstream response accepted: %d", status)
		}
	}
}

// A dead upstream proxy (its process gone, so the connection is refused) and
// one answering 502 both reach the app as this route's own 502 CONNECT answer,
// which the app classifies as route unavailability (#271).
func TestDeadOrFailingUpstreamProxyAnswers502(t *testing.T) {
	failing, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer failing.Close()
	go func() {
		c, e := failing.Accept()
		if e != nil {
			return
		}
		defer c.Close()
		readHeaders(bufio.NewReader(c))
		io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
	}()
	// The dead proxy's port stays held until both routes are listening, so
	// neither the failing proxy nor a route's own listener can be given the
	// closed port and answer in its place (#1888).
	dead, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer dead.Close()
	var routes []*Route
	for _, upstream := range []string{dead.Addr().String(), failing.Addr().String()} {
		r, e := NewHttpProxy(httpTransport(upstream, ""), localUser, localPassword, localRealm, "example.test")
		if e != nil {
			t.Fatal(e)
		}
		defer r.Close()
		routes = append(routes, r)
	}
	dead.Close()
	for _, r := range routes {
		c, _, status := connect(t, r, "example.test:443", localAuth())
		c.Close()
		r.Close()
		if status != 502 {
			t.Fatalf("Unavailable upstream answered %d", status)
		}
	}
}

func TestCloseCancelsPendingDial(t *testing.T) {
	started := make(chan struct{})
	exited := make(chan struct{})
	r, err := newRoute(localUser, localPassword, localRealm, "example.test", func(ctx context.Context, _ string) (net.Conn, error) {
		close(started)
		<-ctx.Done()
		close(exited)
		return nil, errClosed
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", r.Port()))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	io.WriteString(c, "CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n"+localAuth()+"\r\n")
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("Dial did not start")
	}
	r.Close()
	r.Close()
	select {
	case <-exited:
	case <-time.After(time.Second):
		t.Fatal("Dial did not cancel")
	}
	if _, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", r.Port()), time.Second); err == nil {
		t.Fatal("Closed route still listening")
	}
}

func syntheticKeys(t *testing.T) (*ecdh.PrivateKey, *ecdh.PrivateKey) {
	t.Helper()
	a, e := ecdh.X25519().GenerateKey(rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	b, e := ecdh.X25519().GenerateKey(rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	return a, b
}

// fixtureConfig is the model's WireGuard transport values for a synthetic
// peer (conformance/model/route-wireguard/reveal-route-transport.json).
func fixtureConfig(client, server *ecdh.PrivateKey, endpoint string) string {
	host, port, _ := net.SplitHostPort(endpoint)
	return `{"privateKey":"` + hex.EncodeToString(client.Bytes()) + `","publicKey":"` + hex.EncodeToString(server.PublicKey().Bytes()) +
		`","presharedKey":null,"endpointHost":"` + host + `","endpointPort":` + port + `,"addresses":["10.2.0.2"],"dns":["10.2.0.1"],` +
		`"mtu":1280,"allowedIps":["10.2.0.1/32"],"persistentKeepalive":1}`
}

// httpTransport is the model's HTTP CONNECT transport values for endpoint,
// with Basic credentials when userinfo is not empty.
func httpTransport(endpoint, userinfo string) string {
	host, port, _ := net.SplitHostPort(endpoint)
	authorization := "null"
	if userinfo != "" {
		authorization = `"Basic ` + base64.StdEncoding.EncodeToString([]byte(userinfo)) + `"`
	}
	return `{"host":"` + host + `","port":` + port + `,"authorization":` + authorization + `}`
}

// The model parses and admits route text (its conformance vectors); Go only
// converts the values, refusing any that do not convert or could leave their
// UAPI line or header.
func TestRouteTransportValuesFailClosed(t *testing.T) {
	client, server := syntheticKeys(t)
	good := fixtureConfig(client, server, "127.0.0.1:51820")
	if _, err := wireGuardValues(good); err != nil {
		t.Fatal("Valid fixture rejected")
	}
	private := hex.EncodeToString(client.Bytes())
	for _, bad := range []string{"", "[Interface]", "null", good + "{}", strings.Replace(good, `"mtu"`, `"MTU":1280,"mtu"`, 1),
		strings.Replace(good, `"dns"`, `"postUp":"script","dns"`, 1), strings.Replace(good, private, private[:62], 1),
		strings.Replace(good, private, strings.ToUpper(private), 1), strings.Replace(good, private, private[:60]+"\nkey", 1),
		strings.Replace(good, `"10.2.0.2"`, `"10.2.0.2/32"`, 1), strings.Replace(good, `"10.2.0.1/32"`, `"10.2.0.1"`, 1),
		strings.Replace(good, `"127.0.0.1"`, `"Owned.Test"`, 1), strings.Replace(good, `"127.0.0.1"`, `"owned.test\nendpoint=1.2.3.4:1"`, 1),
		strings.Replace(good, "51820", "0", 1), strings.Replace(good, `"persistentKeepalive":1`, `"persistentKeepalive":65536`, 1),
		strings.Replace(good, `"mtu":1280`, `"mtu":0`, 1), strings.Replace(good, `"presharedKey":null`, `"presharedKey":"00"`, 1)} {
		if _, err := wireGuardValues(bad); err == nil {
			t.Fatal("Invalid WireGuard values accepted")
		}
	}
	proxy := httpTransport("127.0.0.1:3128", "fixture:password")
	if _, _, err := httpProxyValues(proxy); err != nil {
		t.Fatal("Valid proxy values rejected")
	}
	for _, bad := range []string{strings.Replace(proxy, "3128", "0", 1), strings.Replace(proxy, "127.0.0.1", "", 1),
		strings.Replace(proxy, `"Basic `, `"Basic\r\nX-Injected: 1 `, 1), strings.Replace(proxy, `"Basic `, `"Bearer `, 1),
		strings.Replace(proxy, `=="`, `==\r\n"`, 1), strings.Replace(proxy, `"host"`, `"scheme":"http","host"`, 1)} {
		if _, _, err := httpProxyValues(bad); err == nil {
			t.Fatal("Invalid proxy values accepted")
		}
	}
	socks := `{"host":"proxy.example.test","port":1080,"username":"fixture:user","password":"p@ss+word"}`
	if _, auth, err := socks5Values(socks); err != nil || auth == nil || auth.User != "fixture:user" || auth.Password != "p@ss+word" {
		t.Fatal("Valid SOCKS values rejected")
	}
	for _, bad := range []string{strings.Replace(socks, `"password":"p@ss+word"`, `"password":null`, 1), strings.Replace(socks, "1080", "65536", 1),
		strings.Replace(socks, `"proxy.example.test"`, `""`, 1), "socks5://proxy.example.test:1080"} {
		if _, _, err := socks5Values(bad); err == nil {
			t.Fatal("Invalid SOCKS values accepted")
		}
	}
}

// wireGuardFixture runs an in-process WireGuard peer with DNS and an echo
// origin at 10.2.0.1:443, returning a client config for it.
func wireGuardFixture(t *testing.T) string {
	t.Helper()
	client, server := syntheticKeys(t)
	tun, network, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("10.2.0.1")}, nil, 1280)
	if err != nil {
		t.Fatal("Fixture netstack creation failed")
	}
	engine := device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	t.Cleanup(func() { engine.Close() })
	ipc := "private_key=" + hex.EncodeToString(server.Bytes()) + "\nlisten_port=0\npublic_key=" + hex.EncodeToString(client.PublicKey().Bytes()) + "\nallowed_ip=10.2.0.2/32\n"
	if engine.IpcSet(ipc) != nil || engine.Up() != nil {
		t.Fatal("Fixture engine creation failed")
	}
	state, err := engine.IpcGet()
	if err != nil {
		t.Fatal("Fixture engine state failed")
	}
	port := ""
	for _, line := range strings.Split(state, "\n") {
		if strings.HasPrefix(line, "listen_port=") {
			port = strings.TrimPrefix(line, "listen_port=")
		}
	}
	if port == "" || port == "0" {
		t.Fatal("Fixture endpoint unavailable")
	}
	udp, err := network.ListenUDP(&net.UDPAddr{IP: net.ParseIP("10.2.0.1"), Port: 53})
	if err != nil {
		t.Fatal("Fixture DNS failed")
	}
	t.Cleanup(func() { udp.Close() })
	go func() {
		data := make([]byte, 2048)
		for {
			n, addr, e := udp.ReadFrom(data)
			if e != nil {
				return
			}
			var parser dnsmessage.Parser
			header, e := parser.Start(data[:n])
			if e != nil {
				continue
			}
			question, e := parser.Question()
			if e != nil {
				continue
			}
			builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: header.ID, Response: true, RecursionAvailable: true})
			builder.StartQuestions()
			builder.Question(question)
			builder.StartAnswers()
			if question.Type == dnsmessage.TypeA {
				builder.AResource(dnsmessage.ResourceHeader{Name: question.Name, Class: dnsmessage.ClassINET, TTL: 30}, dnsmessage.AResource{A: [4]byte{10, 2, 0, 1}})
			}
			reply, e := builder.Finish()
			if e == nil {
				udp.WriteTo(reply, addr)
			}
		}
	}()
	tcp, err := network.ListenTCP(&net.TCPAddr{IP: net.ParseIP("10.2.0.1"), Port: 443})
	if err != nil {
		t.Fatal("Fixture origin failed")
	}
	t.Cleanup(func() { tcp.Close() })
	go func() {
		for {
			c, e := tcp.Accept()
			if e != nil {
				return
			}
			go func() { defer c.Close(); io.Copy(c, c) }()
		}
	}()
	return fixtureConfig(client, server, "127.0.0.1:"+port)
}

func TestActualWireGuardTunnelAndDns(t *testing.T) {
	config := wireGuardFixture(t)
	r, err := NewWireGuard(config, localUser, localPassword, localRealm, "example.test")
	if err != nil {
		t.Fatal("WireGuard route creation failed")
	}
	defer r.Close()
	c, reader, status := connect(t, r, "example.test:443", localAuth())
	defer c.Close()
	if status != 200 {
		t.Fatal("WireGuard CONNECT failed")
	}
	io.WriteString(c, "encrypted-opaque-fixture")
	body := make([]byte, len("encrypted-opaque-fixture"))
	if _, err := io.ReadFull(reader, body); err != nil || string(body) != "encrypted-opaque-fixture" {
		t.Fatal("WireGuard tunnel bytes did not arrive")
	}
}
