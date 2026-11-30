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
)

const headerLimit = 8192

// MaxConnections bounds concurrent client connections. Chromium opens at most
// 32 sockets to one proxy; the rest is headroom.
var MaxConnections = 64

// TunnelIdleTimeout closes a tunnel after neither direction has made progress
// for this long. Tests shorten it.
var TunnelIdleTimeout = 5 * time.Minute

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
	workers  sync.WaitGroup
	once     sync.Once

	mu       sync.Mutex
	rules    []Rule
	revision int
	closed   bool
	sockets  map[net.Conn]struct{}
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
		slots: make(chan struct{}, MaxConnections), sockets: make(map[net.Conn]struct{})}
	d.workers.Add(1)
	go d.accept()
	return d, nil
}

func (d *Dispatcher) Port() int { return d.listener.Addr().(*net.TCPAddr).Port }

// Apply replaces the table. Revisions only increase.
func (d *Dispatcher) Apply(revision int, rules []Rule) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if revision <= d.revision || len(rules) > 8 {
		return ErrConfig
	}
	d.revision, d.rules = revision, append([]Rule(nil), rules...)
	return nil
}

func (d *Dispatcher) rule(host string) (Rule, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, rule := range d.rules {
		if hostmatch.Permits(rule.Hosts, host) {
			return rule, true
		}
	}
	return Rule{}, false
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
		select {
		case d.slots <- struct{}{}:
		default:
			client.Close()
			continue
		}
		if !d.track(client) {
			<-d.slots
			continue
		}
		d.workers.Add(1)
		go func() {
			defer d.workers.Done()
			defer func() { <-d.slots }()
			defer d.untrack(client)
			d.serve(client)
		}()
	}
}

func readHeaders(reader *bufio.Reader) (*http.Request, error) {
	var text strings.Builder
	for text.Len() <= headerLimit {
		bytes, err := reader.ReadSlice('\n')
		line := string(bytes)
		if err != nil || len(line)+text.Len() > headerLimit || !strings.HasSuffix(line, "\r\n") {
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
	client.SetDeadline(time.Now().Add(15 * time.Second))
	reader := bufio.NewReaderSize(client, headerLimit+1)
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
	ctx, cancel := context.WithTimeout(d.ctx, 30*time.Second)
	defer cancel()
	var upstream net.Conn
	if rule, routed := d.rule(routeName(host)); routed {
		if rule.State != Ready {
			reply(client, "503 Service Unavailable")
			return
		}
		upstream, err = chain(ctx, rule, net.JoinHostPort(routeName(host), port))
	} else {
		upstream, err = (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(host, port))
	}
	if err != nil {
		reply(client, "502 Bad Gateway")
		return
	}
	if !d.track(upstream) {
		return
	}
	defer d.untrack(upstream)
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
	buffered := bufio.NewReaderSize(upstream, headerLimit+1)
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
	if _, routed := d.rule(routeName(host)); routed {
		reply(client, "403 Forbidden")
		return
	}
	port := request.URL.Port()
	if port == "" {
		port = "80"
	}
	switch {
	case len(request.TransferEncoding) == 1 && request.TransferEncoding[0] == "chunked":
		request.Body = io.NopCloser(httputil.NewChunkedReader(reader))
	case len(request.TransferEncoding) != 0:
		reply(client, "501 Not Implemented")
		return
	case request.ContentLength > 0:
		request.Body = io.NopCloser(io.LimitReader(reader, request.ContentLength))
	}
	request.Header.Del("Proxy-Authorization")
	request.Header.Del("Proxy-Connection")
	request.RequestURI = ""
	request.Close = true
	ctx, cancel := context.WithTimeout(d.ctx, 30*time.Second)
	upstream, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(host, port))
	cancel()
	if err != nil {
		reply(client, "502 Bad Gateway")
		return
	}
	if !d.track(upstream) {
		return
	}
	defer d.untrack(upstream)
	client.SetDeadline(time.Time{})
	if request.Write(upstream) != nil {
		return
	}
	idle := newIdle(client, upstream)
	io.Copy(progress{client, idle}, upstream)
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
