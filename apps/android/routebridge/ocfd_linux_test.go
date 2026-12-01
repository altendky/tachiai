//go:build openconnect_validation && cgo && linux

package routebridge

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"testing"
)

// This platform can list its open descriptors.
const ocFDInventorySupported = true

// ocFDInventory lists this process's open descriptors with what each refers
// to, so a test can find descriptors a native session left behind.
func ocFDInventory(t *testing.T) map[string]bool {
	t.Helper()
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal("Owned descriptor inventory")
	}
	inventory := make(map[string]bool)
	for _, entry := range entries {
		path := "/proc/self/fd/" + entry.Name()
		target, err := os.Readlink(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		} // Closed scan FD or concurrent close.
		if err != nil {
			t.Fatal("Owned descriptor target")
		}
		info, err := os.Stat(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			t.Fatal("Owned descriptor inode")
		}
		inventory[fmt.Sprintf("%s:%d:%s", entry.Name(), info.Sys().(*syscall.Stat_t).Ino, target)] = true
	}
	return inventory
}
