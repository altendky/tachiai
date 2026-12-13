package routespike

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

var errGateway = errors.New("spike gateway failed")

// Gateway is a loopback web server whose every upstream request goes through
// one route lease (CONNECT to 127.0.0.1), so a player that cannot take a proxy
// can still use a route. Each upstream origin has its own loopback port, which
// keeps every relative URI valid without touching a playlist.
//
// With mapURIs it also rewrites absolute URIs in playlists onto its own ports.
// That is for this module's own test clip only.
type Gateway struct {
	lease    string
	auth     string
	mapURIs  bool
	client   *http.Transport
	counts   counters
	mu       sync.Mutex
	closed   bool
	origins  map[string]string
	servers  []*http.Server
	closeAll sync.Once
}

// NewGateway starts a gateway over the lease at a loopback port.
func NewGateway(leasePort int, username, password string, mapURIs bool) *Gateway {
	g := &Gateway{
		lease:   net.JoinHostPort("127.0.0.1", strconv.Itoa(leasePort)),
		auth:    "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password)),
		mapURIs: mapURIs,
		origins: make(map[string]string),
	}
	g.client = &http.Transport{
		DialContext:           g.connect,
		MaxIdleConnsPerHost:   2,
		IdleConnTimeout:       15 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
		DisableCompression:    true,
	}
	return g
}

// connect opens a CONNECT tunnel through the lease. There is no other dialer.
func (g *Gateway) connect(ctx context.Context, _, target string) (net.Conn, error) {
	socket, err := (&net.Dialer{}).DialContext(ctx, "tcp4", g.lease)
	if err != nil {
		g.counts.add("connect-refused", 1)
		return nil, errGateway
	}
	stop := context.AfterFunc(ctx, func() { socket.Close() })
	defer stop()
	io.WriteString(socket, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\nProxy-Authorization: "+g.auth+"\r\n\r\n")
	reader := bufio.NewReader(socket)
	answer, err := http.ReadResponse(reader, &http.Request{Method: http.MethodConnect})
	if err != nil || answer.StatusCode != http.StatusOK {
		socket.Close()
		g.counts.add("connect-failed", 1)
		return nil, errGateway
	}
	return &readerConn{Conn: socket, reader: reader}, nil
}

type readerConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *readerConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

// Local is the loopback address for one upstream URL, or nothing for one the
// gateway does not serve.
func (g *Gateway) Local(upstream string) string {
	address, err := g.address(upstream)
	if err != nil {
		return ""
	}
	return address
}

func (g *Gateway) address(upstream string) (string, error) {
	parsed, err := url.Parse(upstream)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil {
		return "", errGateway
	}
	local, err := g.local(parsed.Scheme, parsed.Host)
	if err != nil {
		return "", err
	}
	parsed.Scheme, parsed.Host = "http", local
	return parsed.String(), nil
}

func (g *Gateway) local(scheme, host string) (string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return "", errGateway
	}
	origin := scheme + "://" + host
	if local, found := g.origins[origin]; found {
		return local, nil
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", errGateway
	}
	server := &http.Server{ReadHeaderTimeout: 15 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { g.serve(w, r, scheme, host) })}
	g.servers = append(g.servers, server)
	g.origins[origin] = listener.Addr().String()
	go server.Serve(listener)
	return g.origins[origin], nil
}

func (g *Gateway) serve(w http.ResponseWriter, r *http.Request, scheme, host string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	g.counts.add("requests", 1)
	upstream := *r.URL
	upstream.Scheme, upstream.Host = scheme, host
	request, err := http.NewRequestWithContext(r.Context(), r.Method, upstream.String(), nil)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	for _, name := range []string{"Accept", "Accept-Language", "Range", "User-Agent"} {
		if value := r.Header.Get(name); value != "" {
			request.Header.Set(name, value)
		}
	}
	answer, err := g.client.RoundTrip(request)
	if err != nil {
		g.counts.add("failed", 1)
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer answer.Body.Close()
	for _, name := range []string{"Accept-Ranges", "Cache-Control", "Content-Range", "Content-Type", "Date", "Expires"} {
		if value := answer.Header.Get(name); value != "" {
			w.Header().Set(name, value)
		}
	}
	// A redirect goes back to the player with the target mapped, so relative
	// URIs after it still resolve against the right origin.
	if location, err := answer.Location(); err == nil {
		mapped, err := g.address(location.String())
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		g.counts.add("redirects", 1)
		w.Header().Set("Location", mapped)
	}
	if g.mapURIs && strings.Contains(answer.Header.Get("Content-Type"), "mpegurl") {
		const limit = 1 << 20
		body, err := io.ReadAll(io.LimitReader(answer.Body, limit+1))
		if err != nil || len(body) > limit {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.WriteHeader(answer.StatusCode)
		io.WriteString(w, g.mapPlaylist(string(body)))
		return
	}
	if answer.ContentLength >= 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(answer.ContentLength, 10))
	}
	w.WriteHeader(answer.StatusCode)
	io.Copy(w, answer.Body)
}

// mapPlaylist maps the absolute URIs of this module's own playlists: URI lines
// and URI="..." attributes.
func (g *Gateway) mapPlaylist(text string) string {
	lines := strings.Split(text, "\n")
	for index, line := range lines {
		switch {
		case strings.HasPrefix(line, "http://"), strings.HasPrefix(line, "https://"):
			lines[index] = g.mapped(line)
		case strings.HasPrefix(line, "#"):
			before, rest, found := strings.Cut(line, `URI="`)
			uri, after, closed := strings.Cut(rest, `"`)
			if found && closed && strings.HasPrefix(uri, "http") {
				lines[index] = before + `URI="` + g.mapped(uri) + `"` + after
			}
		}
	}
	return strings.Join(lines, "\n")
}

func (g *Gateway) mapped(uri string) string {
	local, err := g.address(uri)
	if err != nil {
		return uri
	}
	g.counts.add("mapped-uris", 1)
	return local
}

// Report lists the counts since the last Reset.
func (g *Gateway) Report() string { return g.counts.report() }

// Reset clears the counts.
func (g *Gateway) Reset() { g.counts.reset() }

// Close stops every loopback server.
func (g *Gateway) Close() {
	g.closeAll.Do(func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.closed = true
		for _, server := range g.servers {
			server.Close()
		}
		g.client.CloseIdleConnections()
	})
}
