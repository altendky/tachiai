// Package routespike is developer-only feasibility code for #1563: a synthetic
// WireGuard peer that runs inside the iPhone spike app (or a Go test) with a
// small origin behind it, so an app-contained route can be exercised without
// any real VPN. Keys are fresh for every peer and live only in memory. Reports
// carry counts and test host names, never URLs or keys.
package routespike

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

// The origin's names exist only in the peer's DNS: a direct request for one
// cannot resolve, so it cannot look like success.
const (
	MediaHost   = "media.spike.test"
	SegmentHost = "seg.spike.test"
	KeyHost     = "key.spike.test"
)

var (
	clientAddress = netip.MustParseAddr("10.9.0.2")
	originAddress = netip.MustParseAddr("10.9.0.1")
	dnsAddress    = netip.MustParseAddr("10.9.0.53")
)

var errPeer = errors.New("spike peer failed")

// counters is a set of named counts, reported in name order. It also pairs
// each redirected segment with the request that followed it, which tells a
// repeated request from a redirect nobody followed here.
type counters struct {
	mu        sync.Mutex
	counts    map[string]int64
	redirects map[string]bool
	askers    map[string]map[string]bool
	served    map[string]*served
}

// served is what one viewer (one form of the clip) was given here.
type served struct {
	kinds   map[string]int
	agents  map[string]bool
	sockets map[string]bool
}

// forms lists what each viewer was given here, and on how many sockets: which
// listener counted it says which way it came.
func (c *counters) forms() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var parts []string
	for _, form := range slices.Sorted(maps.Keys(c.served)) {
		one := c.served[form]
		var kinds []string
		for _, kind := range []string{"playlist", "key", "redirect", "segment"} {
			if one.kinds[kind] > 0 {
				kinds = append(kinds, fmt.Sprintf("%s %d", kind, one.kinds[kind]))
			}
		}
		parts = append(parts, fmt.Sprintf("%s: %s, %d socket(s), by %s", form, strings.Join(kinds, " "), len(one.sockets),
			strings.Join(slices.Sorted(maps.Keys(one.agents)), "+")))
	}
	return strings.Join(parts, "; ")
}

// asked records who asked for one kind of thing: the first word of the user
// agent, the socket it came on and the names of its headers, never a value.
func (c *counters) asked(kind string, r *http.Request) {
	agent := r.UserAgent()
	if end := strings.IndexFunc(agent, func(letter rune) bool {
		return letter != '.' && letter != '-' && letter != '%' && (letter < '0' || letter > '9') &&
			(letter < 'A' || letter > 'Z') && (letter < 'a' || letter > 'z')
	}); end >= 0 {
		agent = agent[:end]
	}
	if agent == "" {
		agent = "none"
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.askers == nil {
		c.askers = make(map[string]map[string]bool)
	}
	seen := func(name string) {
		if c.askers[kind] == nil {
			c.askers[kind] = make(map[string]bool)
		}
		c.askers[kind][name] = true
	}
	if form := r.PathValue("form"); form != "" {
		if c.served == nil {
			c.served = make(map[string]*served)
		}
		one := c.served[form]
		if one == nil {
			one = &served{kinds: make(map[string]int), agents: make(map[string]bool), sockets: make(map[string]bool)}
			c.served[form] = one
		}
		one.kinds[kind]++
		one.agents[agent] = true
		one.sockets[r.RemoteAddr] = true
	}
	seen("agent " + agent)
	seen("socket " + r.RemoteAddr)
	for name := range r.Header {
		seen("header " + name)
	}
}

// detail lists who asked for what: agents, how many sockets and, for a key,
// the header names.
func (c *counters) detail() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var parts []string
	for _, kind := range slices.Sorted(maps.Keys(c.askers)) {
		sockets := 0
		var agents, headers []string
		for _, name := range slices.Sorted(maps.Keys(c.askers[kind])) {
			what, value, _ := strings.Cut(name, " ")
			switch what {
			case "agent":
				agents = append(agents, value)
			case "header":
				headers = append(headers, value)
			default:
				sockets++
			}
		}
		text := fmt.Sprintf("%s by %s on %d socket(s)", kind, strings.Join(agents, "+"), sockets)
		if kind == "key" {
			text += " with " + strings.Join(headers, ",")
		}
		parts = append(parts, text)
	}
	return strings.Join(parts, "; ")
}

func (c *counters) redirected(form string, sequence int) { c.redirect(form, sequence, false) }
func (c *counters) followed(form string, sequence int)   { c.redirect(form, sequence, true) }

func (c *counters) redirect(form string, sequence int, followed bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.redirects == nil {
		c.redirects = make(map[string]bool)
	}
	name := fmt.Sprintf("%s/%d", form, sequence)
	c.redirects[name] = c.redirects[name] || followed
}

func (c *counters) add(name string, n int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.counts == nil {
		c.counts = make(map[string]int64)
	}
	c.counts[name] += n
}

func (c *counters) get(name string) int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.counts[name]
}

func (c *counters) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.counts, c.redirects, c.askers, c.served = nil, nil, nil, nil
}

func (c *counters) report() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	names := make([]string, 0, len(c.counts))
	for name := range c.counts {
		names = append(names, name)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, name := range names {
		parts = append(parts, fmt.Sprintf("%s=%d", name, c.counts[name]))
	}
	if len(c.redirects) > 0 {
		unfollowed := 0
		for _, followed := range c.redirects {
			if !followed {
				unfollowed++
			}
		}
		parts = append(parts, fmt.Sprintf("redirected-segments=%d never-followed=%d", len(c.redirects), unfollowed))
	}
	return strings.Join(parts, " ")
}

// Peer is the far end of the route: a userspace WireGuard device, a DNS
// server, the test origin, and a relay to the named public test hosts.
type Peer struct {
	engine    *device.Device
	network   *netstack.Net
	origin    *origin
	counts    counters
	names     map[string]netip.Addr
	profile   string
	ctx       context.Context
	cancel    context.CancelFunc
	closeOnce sync.Once
}

func newKey() (private, public []byte, err error) {
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	return key.Bytes(), key.PublicKey().Bytes(), nil
}

// StartPeer starts a peer on a free loopback UDP port. relayHosts is a
// comma-separated list of public names the peer relays on port 443; it dials
// them over the ordinary network, as a real exit would. originDomains, when
// given, are further comma-separated domains the origin answers for inside the
// tunnel; the first one holds the keys that a form moves to another host.
func StartPeer(relayHosts, originDomains string) (*Peer, error) {
	clientPrivate, clientPublic, err := newKey()
	if err != nil {
		return nil, errPeer
	}
	peerPrivate, peerPublic, err := newKey()
	if err != nil {
		return nil, errPeer
	}
	p := &Peer{names: map[string]netip.Addr{
		MediaHost: originAddress, SegmentHost: originAddress, KeyHost: originAddress, PublicKeyHost: originAddress,
	}}
	originDomain, _, _ := strings.Cut(originDomains, ",")
	for _, domain := range strings.Split(originDomains, ",") {
		for _, name := range []string{"media.", "seg.", "key.", "keyblock."} {
			if domain != "" {
				p.names[name+domain] = originAddress
			}
		}
	}
	addresses := []netip.Addr{originAddress, dnsAddress}
	relays := make(map[string]netip.Addr)
	next := netip.MustParseAddr("198.18.0.1")
	for _, host := range strings.Split(relayHosts, ",") {
		if host == "" {
			continue
		}
		p.names[host], relays[host] = next, next
		addresses = append(addresses, next)
		next = next.Next()
	}
	port, err := freePort()
	if err != nil {
		return nil, errPeer
	}
	tun, network, err := netstack.CreateNetTUN(addresses, nil, 1280)
	if err != nil {
		return nil, errPeer
	}
	logger := device.NewLogger(device.LogLevelSilent, "")
	p.network = network
	p.engine = device.NewDevice(tun, conn.NewDefaultBind(), logger)
	p.ctx, p.cancel = context.WithCancel(context.Background())
	if p.engine.IpcSet(fmt.Sprintf("private_key=%s\nlisten_port=%d\npublic_key=%s\nallowed_ip=%s/32\n",
		hex.EncodeToString(peerPrivate), port, hex.EncodeToString(clientPublic), clientAddress)) != nil || p.engine.Up() != nil {
		p.Close()
		return nil, errPeer
	}
	p.profile = fmt.Sprintf("[Interface]\nPrivateKey = %s\nAddress = %s/32\nDNS = %s\nMTU = 1280\n\n[Peer]\nPublicKey = %s\nAllowedIPs = 0.0.0.0/0\nEndpoint = 127.0.0.1:%d\n",
		base64.StdEncoding.EncodeToString(clientPrivate), clientAddress, dnsAddress,
		base64.StdEncoding.EncodeToString(peerPublic), port)
	if p.origin, err = newOrigin(&p.counts, originDomain); err != nil {
		p.Close()
		return nil, errPeer
	}
	if p.serveDNS() != nil || p.serveOrigin() != nil {
		p.Close()
		return nil, errPeer
	}
	for host, address := range relays {
		if p.relay(host, address) != nil {
			p.Close()
			return nil, errPeer
		}
	}
	return p, nil
}

func freePort() (int, error) {
	socket, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer socket.Close()
	return socket.LocalAddr().(*net.UDPAddr).Port, nil
}

// RevealProfile is the client's synthetic profile in wg-quick form, for the
// shared model to admit. It holds a throwaway private key.
func (p *Peer) RevealProfile() string { return p.profile }

// Report lists the counts since the last Reset.
func (p *Peer) Report() string { return p.counts.report() }

// Detail says who asked the origin for what since the last Reset.
func (p *Peer) Detail() string { return p.counts.detail() }

// Forms says what each viewer was given through the route since the last
// Reset.
func (p *Peer) Forms() string { return p.counts.forms() }

// Count is one count from the report.
func (p *Peer) Count(name string) int64 { return p.counts.get(name) }

// Reset clears the counts.
func (p *Peer) Reset() { p.counts.reset() }

// SetUp takes the peer off the network, or brings it back on the same port:
// the route's loopback listener stays up while its tunnel goes dark.
func (p *Peer) SetUp(up bool) error {
	if up {
		return p.engine.Up()
	}
	return p.engine.Down()
}

// Close stops the peer and everything behind it.
func (p *Peer) Close() {
	p.closeOnce.Do(func() {
		p.cancel()
		p.engine.Close()
	})
}

func (p *Peer) serveDNS() error {
	socket, err := p.network.ListenUDPAddrPort(netip.AddrPortFrom(dnsAddress, 53))
	if err != nil {
		return err
	}
	go func() {
		buffer := make([]byte, 1500)
		for {
			n, from, err := socket.ReadFrom(buffer)
			if err != nil {
				return
			}
			if answer := p.answer(buffer[:n]); answer != nil {
				socket.WriteTo(answer, from)
			}
		}
	}()
	return nil
}

func (p *Peer) answer(query []byte) []byte {
	var message dnsmessage.Message
	if message.Unpack(query) != nil || len(message.Questions) != 1 {
		return nil
	}
	question := message.Questions[0]
	reply := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: message.ID, Response: true, RecursionDesired: message.RecursionDesired, RecursionAvailable: true},
		Questions: message.Questions,
	}
	address, known := p.names[strings.TrimSuffix(strings.ToLower(question.Name.String()), ".")]
	switch {
	case !known:
		p.counts.add("dns-unknown", 1)
		reply.RCode = dnsmessage.RCodeNameError
	case question.Type == dnsmessage.TypeA:
		p.counts.add("dns", 1)
		reply.Answers = []dnsmessage.Resource{{
			Header: dnsmessage.ResourceHeader{Name: question.Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 1},
			Body:   &dnsmessage.AResource{A: address.As4()},
		}}
	}
	packed, err := reply.Pack()
	if err != nil {
		return nil
	}
	return packed
}

func (p *Peer) serveOrigin() error {
	// The route admits only port 443. The origin speaks plain HTTP there: the
	// WireGuard tunnel is the only link, and no test certificate is needed.
	listener, err := p.network.ListenTCPAddrPort(netip.AddrPortFrom(originAddress, 443))
	if err != nil {
		return err
	}
	go p.origin.server.Serve(listener)
	return nil
}

// relay copies one public host's connections, counting bytes.
func (p *Peer) relay(host string, address netip.Addr) error {
	listener, err := p.network.ListenTCPAddrPort(netip.AddrPortFrom(address, 443))
	if err != nil {
		return err
	}
	go func() {
		for {
			inner, err := listener.Accept()
			if err != nil {
				return
			}
			go p.carry(host, inner)
		}
	}()
	return nil
}

func (p *Peer) carry(host string, inner net.Conn) {
	defer inner.Close()
	ctx, cancel := context.WithTimeout(p.ctx, 15*time.Second)
	outer, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(host, "443"))
	cancel()
	if err != nil {
		p.counts.add("relay-failed", 1)
		return
	}
	defer outer.Close()
	stop := context.AfterFunc(p.ctx, func() { outer.Close(); inner.Close() })
	defer stop()
	p.counts.add("relay-connections", 1)
	go func() {
		defer inner.Close()
		defer outer.Close()
		copyCounted(outer, inner, func(int64) {})
	}()
	copyCounted(inner, outer, func(n int64) { p.counts.add("relay-bytes", n) })
}

func copyCounted(to, from net.Conn, count func(int64)) {
	buffer := make([]byte, 32*1024)
	for {
		n, err := from.Read(buffer)
		if n > 0 {
			count(int64(n))
			if _, err := to.Write(buffer[:n]); err != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}
