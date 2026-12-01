//go:build windows

package routebridge

import (
	"bytes"
	"net/netip"
	"testing"
	"time"
)

func pipePair(t *testing.T) (*pipePacketConn, *pipePacketConn) {
	t.Helper()
	server, client, err := newPipePacketPair(65536)
	if err != nil {
		t.Fatal("Pipe pair unavailable:", err)
	}
	t.Cleanup(func() { server.Close(); client.Close() })
	return server, client
}

func TestPipePairKeepsOnePacketPerMessageBothWays(t *testing.T) {
	server, client := pipePair(t)
	for _, direction := range []struct{ from, to *pipePacketConn }{{client, server}, {server, client}} {
		for _, packet := range [][]byte{bytes.Repeat([]byte{1}, 9000), {2, 3}, bytes.Repeat([]byte{4}, 576)} {
			if n, err := direction.from.WritePacket(packet); err != nil || n != len(packet) {
				t.Fatal("Write failed:", n, err)
			}
			buffer := make([]byte, 9000)
			n, truncated, err := direction.to.ReadPacket(buffer)
			if err != nil || truncated || !bytes.Equal(buffer[:n], packet) {
				t.Fatal("Message boundary not kept:", n, truncated, err)
			}
		}
	}
}

func TestPipeReportsAMessageThatDoesNotFit(t *testing.T) {
	server, client := pipePair(t)
	if _, err := client.WritePacket(bytes.Repeat([]byte{7}, 100)); err != nil {
		t.Fatal(err)
	}
	n, truncated, err := server.ReadPacket(make([]byte, 50))
	if err != nil || !truncated || n != 50 {
		t.Fatal("Oversized message not reported:", n, truncated, err)
	}
}

func TestPipeCloseReleasesABlockedRead(t *testing.T) {
	server, _ := pipePair(t)
	done := make(chan error, 1)
	go func() { _, _, err := server.ReadPacket(make([]byte, 100)); done <- err }()
	time.Sleep(50 * time.Millisecond)
	server.Close()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("A read after close succeeded")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Close did not release the blocked read")
	}
	if _, _, err := server.ReadPacket(make([]byte, 10)); err != errPipeClosed {
		t.Fatal("Read after close was not refused:", err)
	}
}

func TestBridgeOverAPipeStopsOnAMessageThatIsNotAnIPPacket(t *testing.T) {
	server, client := pipePair(t)
	bridge, err := newPacketBridgeConn(server, []netip.Addr{netip.MustParseAddr("10.50.0.2")}, nil, 1280)
	if err != nil {
		t.Fatal("Bridge refused a valid pipe:", err)
	}
	if _, err := client.WritePacket([]byte{0x45, 0, 0, 1}); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan struct{})
	go func() { bridge.Close(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("The bridge did not stop")
	}
	if _, _, err := server.ReadPacket(make([]byte, 10)); err != errPipeClosed {
		t.Fatal("The bridge did not close its pipe:", err)
	}
}
