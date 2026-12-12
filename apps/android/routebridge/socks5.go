package routebridge

import (
	"context"
	"encoding/base64"
	"net"
	"strconv"
	"strings"

	"golang.org/x/net/proxy"

	"net.fstab.tachiai/routebridge/internal/routetransport"
)

// proxyEndpoint is a proxy's host and port, as the model gives them.
func proxyEndpoint(host string, port int) (string, error) {
	if host == "" || port < 1 || port > 65535 {
		return "", errConfig
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), nil
}

// socks5Values converts the shared model's SOCKS5 transport values
// (reveal_route_transport): the proxy endpoint and its decoded RFC1929
// credentials. The model parsed the route's text; nothing here reads it.
func socks5Values(document string) (string, *proxy.Auth, error) {
	var values routetransport.Socks5
	if routetransport.Decode(document, &values) != nil || (values.Username == nil) != (values.Password == nil) {
		return "", nil, errConfig
	}
	endpoint, err := proxyEndpoint(values.Host, values.Port)
	if err != nil {
		return "", nil, errConfig
	}
	var auth *proxy.Auth
	if values.Username != nil {
		auth = &proxy.Auth{User: *values.Username, Password: *values.Password}
	}
	return endpoint, auth, nil
}

// httpProxyValues converts the shared model's HTTP CONNECT transport values
// (reveal_route_transport): the proxy endpoint and its own
// Proxy-Authorization value, which must stay one header line.
func httpProxyValues(document string) (string, string, error) {
	var values routetransport.HTTPConnect
	if routetransport.Decode(document, &values) != nil {
		return "", "", errConfig
	}
	endpoint, err := proxyEndpoint(values.Host, values.Port)
	if err != nil {
		return "", "", errConfig
	}
	authorization := ""
	if values.Authorization != nil {
		authorization = *values.Authorization
		// The decoder skips CR and LF; refuse them before it.
		credentials, ok := strings.CutPrefix(authorization, "Basic ")
		if _, err := base64.StdEncoding.DecodeString(credentials); !ok || err != nil || credentials == "" || strings.ContainsAny(credentials, "\r\n") {
			return "", "", errConfig
		}
	}
	return endpoint, authorization, nil
}

// The upstream client advertises no-auth even with credentials and does not
// check the selected method for anonymous sessions. Require the profile's
// method before it sends authentication or CONNECT; never accept a downgrade.
type socksMethodConn struct {
	net.Conn
	method byte
	reply  [2]byte
	read   int
}

func (c *socksMethodConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	for i := 0; i < n && c.read < len(c.reply); i++ {
		c.reply[c.read] = p[i]
		c.read++
	}
	if c.read == len(c.reply) && (c.reply[0] != 5 || c.reply[1] != c.method) {
		return 0, errConnect
	}
	return n, err
}

type socksForward struct {
	net.Dialer
	method byte
}

func (d *socksForward) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	c, err := d.Dialer.DialContext(ctx, network, address)
	if err != nil {
		return nil, errConnect
	}
	return &socksMethodConn{Conn: c, method: d.method}, nil
}

// NewSocks5 owns an independent TCP-only SOCKS5 route. Destination hostnames
// reach the configured proxy unchanged; only proxy bootstrap uses system DNS.
// RFC1929 credentials go solely to the proxy and are not encrypted by SOCKS5.
// transport is the model's SOCKS5 transport values.
func NewSocks5(transport, username, password, realm, allowedHosts string) (*Route, error) {
	endpoint, auth, err := socks5Values(transport)
	if err != nil {
		return nil, errConfig
	}
	method := byte(0)
	if auth != nil {
		method = 2
	}
	dialer, err := proxy.SOCKS5("tcp", endpoint, auth, &socksForward{method: method})
	if err != nil {
		return nil, errConfig
	}
	contextDialer, ok := dialer.(proxy.ContextDialer)
	if !ok {
		return nil, errConfig
	}
	return newRoute(username, password, realm, allowedHosts, func(ctx context.Context, target string) (net.Conn, error) {
		connection, err := contextDialer.DialContext(ctx, "tcp", target)
		if err != nil {
			return nil, errConnect // Upstream errors may contain endpoint metadata.
		}
		return connection, nil
	}, nil)
}
