package routebridge

import (
	"testing"
	"time"
)

func waitPacketClosed(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Packet bridge did not stop")
	}
}
