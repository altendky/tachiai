//go:build tools

// Package tools builds the Apple TV slices of the route bridge
// (apps/android/routebridge) with SagerNet's gomobile fork, which adds the
// tvos and tvossimulator targets that stock gomobile lacks (#2039). The
// iPhone slices stay on stock gomobile in the bridge's own module, and this
// module keeps the fork out of it. It holds no code: the bindings the fork
// generates import its bind packages, so they and the bridge are required
// here at the exact versions go.mod and go.sum pin.
package tools

import (
	_ "github.com/sagernet/gomobile/bind"
	_ "github.com/sagernet/gomobile/cmd/gobind"
	_ "github.com/sagernet/gomobile/cmd/gomobile"
	_ "net.fstab.tachiai/routebridge"
)
