package routebridge

import (
	"encoding/binary"
	"net/netip"
	"sync"
)

// packetConn carries one complete raw IP packet per message between the
// native tunnel peer and the bridge: a datagram socket on Unix, a
// message-mode named pipe on Windows.
type packetConn interface {
	// ReadPacket reads one packet; truncated reports that it did not fit.
	ReadPacket(buffer []byte) (n int, truncated bool, err error)
	WritePacket(packet []byte) (int, error)
	Close() error
}

// packetBridge is an unregistered userspace packet transport. Its packet
// connection is owned here; it installs no device, system routes or DNS
// resolver. The native tunnel peer must preserve one complete raw IP packet
// per message.
type packetBridge struct {
	network                         *packetNetwork
	packets                         packetConn
	stopOnce                        sync.Once
	inboundDone, outboundDone, done chan struct{}
}

// newPacketBridgeConn consumes packets even when configuration is rejected.
// DNS is explicit; an empty list is useful for numeric-only peers, never host
// fallback.
func newPacketBridgeConn(packets packetConn, addresses, dns []netip.Addr, mtu int) (*packetBridge, error) {
	if packets == nil {
		return nil, errConfig
	}
	valid := mtu >= 576 && mtu <= 9000 && len(addresses) > 0 && len(addresses) <= 16 && len(dns) <= 16
	seen := make(map[netip.Addr]bool)
	for _, address := range addresses {
		valid = valid && !seen[address]
		seen[address] = true
	}
	for _, address := range append(append([]netip.Addr(nil), addresses...), dns...) {
		valid = valid && address.IsValid() && !address.IsUnspecified() && !address.Is4In6() && address.Zone() == "" && (!address.Is6() || mtu >= 1280)
	}
	for _, resolver := range dns {
		family := false
		for _, address := range addresses {
			family = family || address.Is4() == resolver.Is4()
		}
		valid = valid && family
	}
	if !valid {
		packets.Close()
		return nil, errConfig
	}
	network, err := newPacketNetwork(addresses, dns, mtu)
	if err != nil {
		packets.Close()
		return nil, errConnect
	}
	b := &packetBridge{network: network, packets: packets, inboundDone: make(chan struct{}), outboundDone: make(chan struct{}), done: make(chan struct{})}
	go b.receive(mtu)
	go b.send(mtu)
	return b, nil
}

// Truncation and malformed framing are fatal. Feeding an incomplete datagram
// to the IP stack, or concatenating packets, would hide transport corruption.
func completeIPPacket(packet []byte) bool {
	if len(packet) == 0 {
		return false
	}
	switch packet[0] >> 4 {
	case 4:
		return len(packet) >= 20 && int(packet[0]&15)*4 >= 20 && int(packet[0]&15)*4 <= len(packet) && int(binary.BigEndian.Uint16(packet[2:4])) == len(packet)
	case 6:
		return len(packet) >= 40 && int(binary.BigEndian.Uint16(packet[4:6]))+40 == len(packet)
	default:
		return false
	}
}

func (b *packetBridge) receive(mtu int) {
	defer close(b.inboundDone)
	defer b.stop()
	buffer := make([]byte, mtu)
	for {
		n, truncated, err := b.packets.ReadPacket(buffer)
		if err != nil || truncated || !completeIPPacket(buffer[:n]) {
			return
		}
		b.network.writePacket(buffer[:n])
	}
}

func (b *packetBridge) send(mtu int) {
	defer close(b.outboundDone)
	defer b.stop()
	buffer := make([]byte, mtu)
	for {
		count, err := b.network.readPacket(buffer)
		if err != nil {
			return
		}
		if !completeIPPacket(buffer[:count]) {
			return
		}
		n, err := b.packets.WritePacket(buffer[:count])
		if err != nil || n != count {
			return
		}
	}
}

func (b *packetBridge) stop() {
	b.stopOnce.Do(func() {
		b.packets.Close() // Interrupt blocked reads and backpressured writes.
		go func() {
			<-b.inboundDone // No packet injection can race device teardown.
			b.network.Close()
			<-b.outboundDone
			close(b.done)
		}()
	})
}

func (b *packetBridge) Close() { b.stop(); <-b.done }
