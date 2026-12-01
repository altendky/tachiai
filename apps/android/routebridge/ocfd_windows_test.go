//go:build openconnect_validation && cgo && windows

package routebridge

import "testing"

// Windows has no descriptor listing comparable to /proc or /dev/fd, only a
// process-wide handle count that the Go runtime's own threads move, so the
// leak inventory is empty there: the functional tests still run, and the
// descriptor accounting is checked on Linux and macOS.
const ocFDInventorySupported = false

func ocFDInventory(t *testing.T) map[string]bool {
	t.Helper()
	return map[string]bool{}
}
