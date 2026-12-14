// Package resumepeer is developer-only: a synthetic WireGuard peer inside the
// iPhone app for its suspend and resume trial (#1640), so that a route can be
// used without any real VPN. Its keys are fresh for every peer and live only
// in memory. It forwards nothing: one small web server answers behind it.
package resumepeer

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"

	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

// Host is the only name the peer knows. Nothing outside it resolves the name,
// so a request that went out directly could not look like success.
const Host = "route-test.ttvnw.net"

var (
	clientAddress = netip.MustParseAddr("10.9.0.2")
	serverAddress = netip.MustParseAddr("10.9.0.1")

	errPeer = errors.New("trial peer failed")
)

// Peer is the far end of a route.
type Peer struct {
	engine   *device.Device
	network  *netstack.Net
	profile  string
	answered atomic.Int64
}

// StartPeer starts a peer on a free loopback UDP port.
func StartPeer() (*Peer, error) {
	client, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, errPeer
	}
	server, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, errPeer
	}
	probe, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		return nil, errPeer
	}
	port := probe.LocalAddr().(*net.UDPAddr).Port
	probe.Close()
	tun, network, err := netstack.CreateNetTUN([]netip.Addr{serverAddress}, nil, 1280)
	if err != nil {
		return nil, errPeer
	}
	p := &Peer{network: network}
	p.engine = device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	if p.engine.IpcSet(fmt.Sprintf("private_key=%s\nlisten_port=%d\npublic_key=%s\nallowed_ip=%s/32\n",
		hex.EncodeToString(server.Bytes()), port, hex.EncodeToString(client.PublicKey().Bytes()), clientAddress)) != nil ||
		p.engine.Up() != nil || p.serve() != nil {
		p.Close()
		return nil, errPeer
	}
	p.profile = fmt.Sprintf(
		"[Interface]\nPrivateKey = %s\nAddress = %s/32\nDNS = %s\nMTU = 1280\n\n[Peer]\nPublicKey = %s\nAllowedIPs = 0.0.0.0/0\nEndpoint = 127.0.0.1:%d\n",
		base64.StdEncoding.EncodeToString(client.Bytes()), clientAddress, serverAddress,
		base64.StdEncoding.EncodeToString(server.PublicKey().Bytes()), port)
	return p, nil
}

// RevealProfile is the client's wg-quick file, with its throwaway key.
func (p *Peer) RevealProfile() string { return p.profile }

// Answered counts the web requests it answered.
func (p *Peer) Answered() int64 { return p.answered.Load() }

// Restart opens the peer's socket again on the same port: iOS may have ended
// this one too while the app was suspended. It keeps its sessions, as a peer
// elsewhere would.
func (p *Peer) Restart() error {
	if p.engine.BindUpdate() != nil {
		return errPeer
	}
	return nil
}

// Close stops the peer.
func (p *Peer) Close() { p.engine.Close() }

func (p *Peer) serve() error {
	names, err := p.network.ListenUDPAddrPort(netip.AddrPortFrom(serverAddress, 53))
	if err != nil {
		return err
	}
	// A route reaches port 443 only. Plain HTTP there needs no certificate.
	web, err := p.network.ListenTCPAddrPort(netip.AddrPortFrom(serverAddress, 443))
	if err != nil {
		return err
	}
	go func() {
		buffer := make([]byte, 1500)
		for {
			n, from, err := names.ReadFrom(buffer)
			if err != nil {
				return
			}
			if reply := resolve(buffer[:n]); reply != nil {
				names.WriteTo(reply, from)
			}
		}
	}()
	go http.Serve(web, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		p.answered.Add(1)
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte("ok"))
	}))
	return nil
}

func resolve(query []byte) []byte {
	var message dnsmessage.Message
	if message.Unpack(query) != nil || len(message.Questions) != 1 {
		return nil
	}
	question := message.Questions[0]
	message.Response, message.RecursionAvailable = true, true
	message.Additionals = nil
	switch name := strings.TrimSuffix(strings.ToLower(question.Name.String()), "."); {
	case name != Host:
		message.RCode = dnsmessage.RCodeNameError
	case question.Type == dnsmessage.TypeA:
		message.Answers = []dnsmessage.Resource{{
			Header: dnsmessage.ResourceHeader{Name: question.Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 1},
			Body:   &dnsmessage.AResource{A: serverAddress.As4()},
		}}
	}
	reply, err := message.Pack()
	if err != nil {
		return nil
	}
	return reply
}
