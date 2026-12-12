// Package dispatch is the desktop app's one local proxy. The app's browser
// session sends every request here; each provider's hosts go only to that
// provider's route (a loopback route-sidecar, CONNECT-chained), and every
// other host goes direct. A routed host never goes direct: while its route is
// starting, failed or unreachable the request is refused.
package dispatch

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"net.fstab.tachiai/routebridge/internal/hostmatch"
	"net.fstab.tachiai/routebridge/internal/transportlimits"
)

// headerLimit bounds the request and reply headers the dispatcher reads: the
// core's route_transport_limits.
func headerLimit() int { return int(transportlimits.Current().HeaderBytes) }

// MaxConnections bounds authenticated client connections. Chromium opens at
// most 32 sockets to one proxy; the rest is headroom.
var MaxConnections = int(transportlimits.Default.DispatcherConnections)

// MaxPending bounds connections that have not yet authenticated, and
// PendingTimeout how long one may take to send its request headers.
var MaxPending = int(transportlimits.Default.DispatcherPending)
var PendingTimeout = transportlimits.Duration(transportlimits.Default.DispatcherPendingMs)

// MaxBody bounds a forwarded plain-HTTP request body.
const MaxBody = 1 << 20

// dial opens direct connections. Tests replace it.
var dial = func(ctx context.Context, address string) (net.Conn, error) {
	var dialer net.Dialer
	if host, port, err := net.SplitHostPort(address); err == nil && loopbackName(host) {
		conn, err := dialer.DialContext(ctx, "tcp4", net.JoinHostPort("127.0.0.1", port))
		if err == nil {
			return conn, nil
		}
		return dialer.DialContext(ctx, "tcp6", net.JoinHostPort("::1", port))
	}
	return dialer.DialContext(ctx, "tcp", address)
}

// loopbackName reports a localhost name (RFC 6761), which always means this
// machine. Chromium and the Linux and macOS resolvers answer these with
// loopback, but Windows resolves only "localhost" itself, so the dispatcher
// answers them directly and never asks DNS.
func loopbackName(host string) bool {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	return host == "localhost" || strings.HasSuffix(host, ".localhost")
}

// TunnelIdleTimeout closes a tunnel after neither direction has made progress
// for this long. Tests shorten it.
var TunnelIdleTimeout = transportlimits.Duration(transportlimits.Default.TunnelIdleMs)

var credentialPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

// ErrConfig reports invalid credentials or an invalid table.
var ErrConfig = errors.New("Invalid dispatcher configuration")

// Route states. Only a ready route carries traffic.
const (
	Ready    = "ready"
	Starting = "starting"
	Failed   = "failed"
)

// Rule sends one provider's hosts to its route.
type Rule struct {
	Hosts []string
	State string
	// For a ready route: its loopback port and Proxy-Authorization value.
	Port int
	Auth string
}

// NewRule checks one table entry.
func NewRule(hosts, state string, port int, username, password string) (Rule, error) {
	parsed, err := hostmatch.Parse(hosts)
	if err != nil {
		return Rule{}, ErrConfig
	}
	switch state {
	case Ready:
		if port < 1 || port > 65535 || !credentialPattern.MatchString(username) || !credentialPattern.MatchString(password) {
			return Rule{}, ErrConfig
		}
		return Rule{Hosts: parsed, State: state, Port: port, Auth: basic(username, password)}, nil
	case Starting, Failed:
		if port != 0 || username != "" || password != "" {
			return Rule{}, ErrConfig
		}
		return Rule{Hosts: parsed, State: state}, nil
	}
	return Rule{}, ErrConfig
}

func basic(username, password string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password))
}

// Dispatcher is the local proxy. It implements routeowner.Route.
type Dispatcher struct {
	listener net.Listener
	ctx      context.Context
	cancel   context.CancelFunc
	auth     string
	realm    string
	slots    chan struct{}
	pending  chan struct{}
	workers  sync.WaitGroup
	once     sync.Once

	mu       sync.Mutex
	rules    []Rule
	revision int
	closed   bool
	sockets  map[net.Conn]struct{}
	tunnels  map[*tunnel]struct{}
}

// A tunnel remembers how its host was classified. When a new table would
// classify it differently, the tunnel is closed, so a connection opened
// direct or through an earlier route is never reused.
type tunnel struct {
	host  string
	class string
	conns []net.Conn
}

// New listens on a fresh loopback port, requiring these Basic credentials.
// Until the first table every host is direct; the owner sends its table
// before it uses the proxy.
func New(username, password, realm string) (*Dispatcher, error) {
	if !credentialPattern.MatchString(username) || !credentialPattern.MatchString(password) || !credentialPattern.MatchString(realm) {
		return nil, ErrConfig
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	d := &Dispatcher{listener: listener, ctx: ctx, cancel: cancel, auth: basic(username, password), realm: realm,
		slots: make(chan struct{}, MaxConnections), pending: make(chan struct{}, MaxPending), sockets: make(map[net.Conn]struct{}),
		tunnels: make(map[*tunnel]struct{})}
	d.workers.Add(1)
	go d.accept()
	return d, nil
}

func (d *Dispatcher) Port() int { return d.listener.Addr().(*net.TCPAddr).Port }

// Apply replaces the table. Revisions only increase. Tunnels whose host the
// new table classifies differently are closed before Apply returns.
func (d *Dispatcher) Apply(revision int, rules []Rule) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if revision <= d.revision || len(rules) > 8 {
		return ErrConfig
	}
	d.revision, d.rules = revision, append([]Rule(nil), rules...)
	for open := range d.tunnels {
		if _, class := d.classify(open.host); class != open.class {
			for _, conn := range open.conns {
				conn.Close()
			}
			delete(d.tunnels, open)
		}
	}
	return nil
}

// Classes of a host under the current table.
const (
	classDirect  = "direct"
	classRefused = "refused"
)

// classify returns the rule carrying host, if any, and its class: direct,
// refused (a routed host whose route is not ready, or a name under a routed
// pattern that the grammar refuses), or the ready route's identity. The
// caller holds d.mu.
func (d *Dispatcher) classify(host string) (Rule, string) {
	name := routeName(host)
	for _, rule := range d.rules {
		if hostmatch.Permits(rule.Hosts, name) {
			if rule.State != Ready {
				return rule, classRefused
			}
			return rule, "route:" + strconv.Itoa(rule.Port) + ":" + rule.Auth
		}
		if hostmatch.Claims(rule.Hosts, name) {
			return Rule{}, classRefused
		}
	}
	return Rule{}, classDirect
}

func (d *Dispatcher) route(host string) (Rule, string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.classify(host)
}

// register records an open tunnel, unless the table changed its class while
// it was being opened.
func (d *Dispatcher) register(open *tunnel) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if _, class := d.classify(open.host); d.closed || class != open.class {
		return false
	}
	d.tunnels[open] = struct{}{}
	return true
}

func (d *Dispatcher) unregister(open *tunnel) {
	d.mu.Lock()
	delete(d.tunnels, open)
	d.mu.Unlock()
}

func (d *Dispatcher) Close() error {
	d.once.Do(func() {
		d.cancel()
		d.listener.Close()
		d.mu.Lock()
		d.closed = true
		for socket := range d.sockets {
			socket.Close()
		}
		d.mu.Unlock()
	})
	d.workers.Wait()
	return nil
}

func (d *Dispatcher) track(socket net.Conn) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		socket.Close()
		return false
	}
	d.sockets[socket] = struct{}{}
	return true
}

func (d *Dispatcher) untrack(socket net.Conn) {
	d.mu.Lock()
	delete(d.sockets, socket)
	d.mu.Unlock()
	socket.Close()
}

func (d *Dispatcher) accept() {
	defer d.workers.Done()
	for {
		client, err := d.listener.Accept()
		if err != nil {
			return
		}
		// Until it authenticates, a connection holds only a pending slot.
		select {
		case d.pending <- struct{}{}:
		default:
			client.Close()
			continue
		}
		if !d.track(client) {
			<-d.pending
			continue
		}
		d.workers.Add(1)
		go func() {
			defer d.workers.Done()
			defer d.untrack(client)
			d.serve(client)
		}()
	}
}

func readHeaders(reader *bufio.Reader) (*http.Request, error) {
	var text strings.Builder
	for text.Len() <= headerLimit() {
		bytes, err := reader.ReadSlice('\n')
		line := string(bytes)
		if err != nil || len(line)+text.Len() > headerLimit() || !strings.HasSuffix(line, "\r\n") {
			return nil, ErrConfig
		}
		text.WriteString(line)
		if line == "\r\n" {
			return http.ReadRequest(bufio.NewReader(strings.NewReader(text.String())))
		}
	}
	return nil, ErrConfig
}

func reply(client net.Conn, status string) {
	io.WriteString(client, "HTTP/1.1 "+status+"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
}

// routeName is the name a rule matches: lowercase, without one trailing dot.
func routeName(host string) string { return strings.TrimSuffix(strings.ToLower(host), ".") }

func (d *Dispatcher) serve(client net.Conn) {
	pending := true
	release := func() {
		if pending {
			pending = false
			<-d.pending
		}
	}
	defer release()
	client.SetDeadline(time.Now().Add(PendingTimeout))
	reader := bufio.NewReaderSize(client, headerLimit()+1)
	if _, err := reader.Peek(1); err != nil {
		return
	}
	request, err := readHeaders(reader)
	if err != nil {
		reply(client, "400 Bad Request")
		return
	}
	provided := request.Header.Values("Proxy-Authorization")
	if len(provided) != 1 || subtle.ConstantTimeCompare([]byte(provided[0]), []byte(d.auth)) != 1 {
		io.WriteString(client, "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\""+d.realm+
			"\"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
		return
	}
	release()
	select {
	case d.slots <- struct{}{}:
		defer func() { <-d.slots }()
	default:
		reply(client, "503 Service Unavailable")
		return
	}
	client.SetDeadline(time.Now().Add(transportlimits.Duration(transportlimits.Current().HeaderMs)))
	if request.Method == http.MethodConnect {
		d.connect(client, reader, request)
		return
	}
	d.forward(client, reader, request)
}

func (d *Dispatcher) connect(client net.Conn, reader *bufio.Reader, request *http.Request) {
	host, port, err := net.SplitHostPort(request.Host)
	if err != nil || request.Proto != "HTTP/1.1" || request.URL.Host != request.Host || request.ContentLength > 0 ||
		len(request.TransferEncoding) != 0 || host == "" {
		reply(client, "400 Bad Request")
		return
	}
	if number, err := strconv.Atoi(port); err != nil || number < 1 || number > 65535 {
		reply(client, "400 Bad Request")
		return
	}
	ctx, cancel := context.WithTimeout(d.ctx, transportlimits.Duration(transportlimits.Current().DialMs))
	defer cancel()
	rule, class := d.route(host)
	var upstream net.Conn
	switch class {
	case classRefused:
		reply(client, "503 Service Unavailable")
		return
	case classDirect:
		upstream, err = dial(ctx, net.JoinHostPort(host, port))
	default:
		upstream, err = chain(ctx, rule, net.JoinHostPort(routeName(host), port))
	}
	if err != nil {
		reply(client, "502 Bad Gateway")
		return
	}
	if !d.track(upstream) {
		return
	}
	defer d.untrack(upstream)
	open := &tunnel{host: host, class: class, conns: []net.Conn{client, upstream}}
	if !d.register(open) {
		reply(client, "503 Service Unavailable")
		return
	}
	defer d.unregister(open)
	if _, err := io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	splice(client, reader, upstream)
}

// chain opens a tunnel to target through a ready route's loopback proxy.
func chain(ctx context.Context, rule Rule, target string) (net.Conn, error) {
	upstream, err := (&net.Dialer{}).DialContext(ctx, "tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(rule.Port)))
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { upstream.Close() })
	defer stop()
	if deadline, ok := ctx.Deadline(); ok {
		upstream.SetDeadline(deadline)
	}
	if _, err := io.WriteString(upstream, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\nProxy-Authorization: "+rule.Auth+"\r\n\r\n"); err != nil {
		upstream.Close()
		return nil, err
	}
	buffered := bufio.NewReaderSize(upstream, headerLimit()+1)
	response, err := http.ReadResponse(buffered, &http.Request{Method: http.MethodConnect})
	if err != nil || response.StatusCode != http.StatusOK || buffered.Buffered() != 0 {
		upstream.Close()
		return nil, errors.New("Route refused")
	}
	upstream.SetDeadline(time.Time{})
	return upstream, nil
}

// forward relays one absolute-form plain-HTTP request direct. Routed hosts
// are refused: their routes carry only HTTPS tunnels.
func (d *Dispatcher) forward(client net.Conn, reader *bufio.Reader, request *http.Request) {
	if request.URL.Scheme != "http" || request.URL.Host == "" || request.URL.User != nil || request.Proto != "HTTP/1.1" {
		reply(client, "400 Bad Request")
		return
	}
	host := request.URL.Hostname()
	if _, class := d.route(host); class != classDirect {
		reply(client, "403 Forbidden")
		return
	}
	port := request.URL.Port()
	if port == "" {
		port = "80"
	}
	switch {
	case len(request.TransferEncoding) == 1 && request.TransferEncoding[0] == "chunked":
		request.Body = io.NopCloser(&bounded{reader: httputil.NewChunkedReader(reader), left: MaxBody})
	case len(request.TransferEncoding) != 0:
		reply(client, "501 Not Implemented")
		return
	case request.ContentLength > MaxBody:
		reply(client, "413 Content Too Large")
		return
	case request.ContentLength > 0:
		request.Body = io.NopCloser(io.LimitReader(reader, request.ContentLength))
	}
	request.Header.Del("Proxy-Authorization")
	request.Header.Del("Proxy-Connection")
	request.RequestURI = ""
	request.Close = true
	ctx, cancel := context.WithTimeout(d.ctx, transportlimits.Duration(transportlimits.Current().DialMs))
	upstream, err := dial(ctx, net.JoinHostPort(host, port))
	cancel()
	if err != nil {
		reply(client, "502 Bad Gateway")
		return
	}
	if !d.track(upstream) {
		return
	}
	defer d.untrack(upstream)
	open := &tunnel{host: host, class: classDirect, conns: []net.Conn{client, upstream}}
	if !d.register(open) {
		reply(client, "503 Service Unavailable")
		return
	}
	defer d.unregister(open)
	// The request, body included, is sent within one bounded window; only the
	// response then streams under the idle timeout. One request per
	// connection: anything pipelined after it is never read.
	deadline := time.Now().Add(transportlimits.Duration(transportlimits.Current().DialMs))
	client.SetDeadline(deadline)
	upstream.SetDeadline(deadline)
	if request.Write(upstream) != nil {
		return
	}
	idle := newIdle(client, upstream)
	io.Copy(progress{client, idle}, upstream)
}

// bounded fails a body that exceeds its limit.
type bounded struct {
	reader io.Reader
	left   int64
}

func (b *bounded) Read(p []byte) (int, error) {
	if b.left <= 0 {
		var one [1]byte
		if n, err := b.reader.Read(one[:]); n == 0 && err == io.EOF {
			return 0, io.EOF
		}
		return 0, errors.New("Body too large")
	}
	if int64(len(p)) > b.left {
		p = p[:b.left]
	}
	n, err := b.reader.Read(p)
	b.left -= int64(n)
	return n, err
}

type idleTunnel struct {
	conns   [2]net.Conn
	mu      sync.Mutex
	last    time.Time
	timeout time.Duration
}

func newIdle(a, b net.Conn) *idleTunnel {
	t := &idleTunnel{conns: [2]net.Conn{a, b}, timeout: TunnelIdleTimeout}
	t.extend(time.Now())
	return t
}

func (t *idleTunnel) extend(now time.Time) {
	t.last = now
	for _, c := range t.conns {
		c.SetDeadline(now.Add(t.timeout))
	}
}

func (t *idleTunnel) progress() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if now := time.Now(); now.Sub(t.last) >= t.timeout/16 {
		t.extend(now)
	}
}

type progress struct {
	w    io.Writer
	idle *idleTunnel
}

func (p progress) Write(b []byte) (int, error) {
	n, err := p.w.Write(b)
	if n > 0 {
		p.idle.progress()
	}
	return n, err
}

func splice(client net.Conn, reader *bufio.Reader, upstream net.Conn) {
	idle := newIdle(client, upstream)
	done := make(chan struct{})
	go func() {
		io.Copy(progress{upstream, idle}, reader)
		upstream.Close()
		client.Close()
		close(done)
	}()
	io.Copy(progress{client, idle}, upstream)
	upstream.Close()
	client.Close()
	<-done
}
