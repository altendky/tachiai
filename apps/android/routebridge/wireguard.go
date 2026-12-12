package routebridge

import (
	"context"
	"encoding/hex"
	"net"
	"net/netip"
	"strconv"
	"strings"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"

	"net.fstab.tachiai/routebridge/internal/routetransport"
	"net.fstab.tachiai/routebridge/internal/transportlimits"
)

type wgConfig struct {
	addresses, dns []netip.Addr
	mtu            int
	ipc            string
	endpoint       string
}

// keyHex admits only a 32-byte key in the model's lowercase hex, so it can
// enter a UAPI line unchanged.
func keyHex(value string) (string, error) {
	key, err := hex.DecodeString(value)
	if err != nil || len(key) != 32 || hex.EncodeToString(key) != value {
		return "", errConfig
	}
	return value, nil
}

// wireGuardValues converts the shared model's WireGuard transport values
// (reveal_route_transport). The model parsed and admitted the route's text,
// including its DNS rule; nothing here reads route text. A value that does
// not convert fails closed.
func wireGuardValues(document string) (wgConfig, error) {
	var values routetransport.WireGuard
	var result wgConfig
	if routetransport.Decode(document, &values) != nil || values.MTU < 1 || values.EndpointPort < 1 || values.EndpointPort > 65535 {
		return result, errConfig
	}
	result.mtu = values.MTU
	private, err := keyHex(values.PrivateKey)
	if err != nil {
		return result, errConfig
	}
	public, err := keyHex(values.PublicKey)
	if err != nil {
		return result, errConfig
	}
	for _, list := range []struct {
		from []string
		to   *[]netip.Addr
	}{{values.Addresses, &result.addresses}, {values.DNS, &result.dns}} {
		for _, value := range list.from {
			address, err := netip.ParseAddr(value)
			if err != nil {
				return result, errConfig
			}
			*list.to = append(*list.to, address)
		}
	}
	// A name resolves on the outer network at start; a literal is used as is.
	host := values.EndpointHost
	if _, err := netip.ParseAddr(host); err != nil && !validHost(host) {
		return result, errConfig
	}
	endpoint := net.JoinHostPort(host, strconv.Itoa(values.EndpointPort))
	var ipc strings.Builder
	ipc.WriteString("private_key=" + private + "\nreplace_peers=true\npublic_key=" + public + "\n")
	if values.PresharedKey != nil {
		key, err := keyHex(*values.PresharedKey)
		if err != nil {
			return result, errConfig
		}
		ipc.WriteString("preshared_key=" + key + "\n")
	}
	ipc.WriteString("endpoint=" + endpoint + "\nreplace_allowed_ips=true\n")
	for _, value := range values.AllowedIPs {
		prefix, err := netip.ParsePrefix(value)
		if err != nil {
			return result, errConfig
		}
		ipc.WriteString("allowed_ip=" + prefix.String() + "\n")
	}
	if keepalive := values.PersistentKeepalive; keepalive != nil {
		if *keepalive < 0 || *keepalive > 65535 {
			return result, errConfig
		}
		ipc.WriteString("persistent_keepalive_interval=" + strconv.Itoa(*keepalive) + "\n")
	}
	result.ipc = ipc.String()
	result.endpoint = endpoint
	return result, nil
}

// NewWireGuard creates an in-memory IP/TCP/DNS stack: no Android VpnService,
// root, OS routes or packet interception. Outer endpoint DNS/UDP uses the
// system connection; destination DNS and TCP use only the selected peer.
// transport is the model's WireGuard transport values.
func NewWireGuard(transport, username, password, realm, allowedHosts string) (*Route, error) {
	dial, cleanup, err := wireGuardTransport(transport)
	if err != nil {
		return nil, err
	}
	route, err := newRoute(username, password, realm, allowedHosts, dial, cleanup)
	if err != nil {
		cleanup()
		return nil, err
	}
	return route, nil
}

// NewWireGuardEngine starts one device for a saved identity and lends it to
// leases. Leases of one identity must share it: two devices with the same key
// displace each other's session at the peer.
func NewWireGuardEngine(transport string) (*Engine, error) {
	dial, cleanup, err := wireGuardTransport(transport)
	if err != nil {
		return nil, err
	}
	return newEngine(dial, func() error { cleanup(); return nil }), nil
}

func wireGuardTransport(transport string) (dialFunc, func(), error) {
	parsed, err := wireGuardValues(transport)
	if err != nil {
		return nil, nil, errConfig
	}
	// Upstream UAPI accepts numeric endpoint addresses, not hostnames. Only the
	// outer tunnel endpoint is resolved on the system path, under a deadline.
	host, port, _ := net.SplitHostPort(parsed.endpoint)
	if _, err := netip.ParseAddr(host); err != nil {
		ctx, cancel := context.WithTimeout(context.Background(), transportlimits.Duration(transportlimits.Current().EndpointDnsMs))
		addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		cancel()
		if err != nil || len(addresses) == 0 {
			return nil, nil, errConnect
		}
		endpoint := net.JoinHostPort(addresses[0].Unmap().String(), port)
		parsed.ipc = strings.Replace(parsed.ipc, "endpoint="+parsed.endpoint+"\n", "endpoint="+endpoint+"\n", 1)
	}
	tun, network, err := netstack.CreateNetTUN(parsed.addresses, parsed.dns, parsed.mtu)
	if err != nil {
		return nil, nil, errConnect
	}
	logger := device.NewLogger(device.LogLevelSilent, "")
	logger.Verbosef = func(string, ...any) {}
	logger.Errorf = func(string, ...any) {}
	engine := device.NewDevice(tun, conn.NewDefaultBind(), logger)
	if engine.IpcSet(parsed.ipc) != nil || engine.Up() != nil {
		engine.Close()
		return nil, nil, errConnect
	}
	return func(ctx context.Context, target string) (net.Conn, error) {
		return network.DialContext(ctx, "tcp", target)
	}, engine.Close, nil
}
