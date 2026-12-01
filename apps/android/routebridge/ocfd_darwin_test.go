//go:build openconnect_validation && cgo && darwin

package routebridge

import (
	"fmt"
	"os"
	"syscall"
	"testing"
)

// This platform can list its open descriptors.
const ocFDInventorySupported = true

// ocFDInventory lists this process's open descriptors with what each refers
// to, so a test can find descriptors a native session left behind. macOS has
// no /proc; /dev/fd lists the descriptors and fstat identifies each.
func ocFDInventory(t *testing.T) map[string]bool {
	t.Helper()
	entries, err := os.ReadDir("/dev/fd")
	if err != nil {
		t.Fatal("Owned descriptor inventory")
	}
	inventory := make(map[string]bool)
	for _, entry := range entries {
		var fd int
		if _, err := fmt.Sscanf(entry.Name(), "%d", &fd); err != nil {
			t.Fatal("Owned descriptor name")
		}
		var info syscall.Stat_t
		if err := syscall.Fstat(fd, &info); err != nil {
			continue // The listing's own descriptor, or a concurrent close.
		}
		inventory[fmt.Sprintf("%d:%d:%d:%o", fd, info.Dev, info.Ino, info.Mode)] = true
	}
	return inventory
}
