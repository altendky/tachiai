//go:build unix

package routebridge

import (
	"net"
	"net/netip"

	"golang.org/x/sys/unix"
)

// unixPacketConn is a datagram socket: one packet per datagram, and the
// kernel reports a datagram that did not fit.
type unixPacketConn struct{ conn *net.UnixConn }

func (c unixPacketConn) ReadPacket(buffer []byte) (int, bool, error) {
	n, _, flags, _, err := c.conn.ReadMsgUnix(buffer, nil)
	return n, flags&unix.MSG_TRUNC != 0, err
}

func (c unixPacketConn) WritePacket(packet []byte) (int, error) { return c.conn.Write(packet) }
func (c unixPacketConn) Close() error                           { return c.conn.Close() }

// newPacketBridge bridges a native peer's datagram socket. It consumes packets
// even when configuration is rejected.
func newPacketBridge(packets *net.UnixConn, addresses, dns []netip.Addr, mtu int) (*packetBridge, error) {
	if packets == nil {
		return nil, errConfig
	}
	datagram := false
	if raw, err := packets.SyscallConn(); err == nil {
		raw.Control(func(fd uintptr) {
			kind, err := unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_TYPE)
			datagram = err == nil && kind == unix.SOCK_DGRAM
		})
	}
	if !datagram {
		packets.Close()
		return nil, errConfig
	}
	return newPacketBridgeConn(unixPacketConn{packets}, addresses, dns, mtu)
}
