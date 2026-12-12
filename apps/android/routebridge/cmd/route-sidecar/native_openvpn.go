//go:build cgo && openvpn_validation

package main

import (
	"context"
	"os"

	"net.fstab.tachiai/routebridge"
	"net.fstab.tachiai/routebridge/internal/routetransport"
)

// OpenVPN, in builds linked with the native OpenVPN3 adapter. The model's
// transport values carry the canonical profile the native client reads.
func init() {
	constructors["openvpn"] = func(ctx context.Context, transport, username, password, realm, allowedHosts string) (*routebridge.Route, error) {
		var values routetransport.OpenVPN
		if routetransport.Decode(transport, &values) != nil {
			return nil, os.ErrInvalid
		}
		return prepared(ctx, func(preparation *routebridge.RoutePreparation) (*routebridge.Route, int) {
			result := routebridge.NewOpenVPNPrepared(values.Profile, username, password, realm, allowedHosts, preparation)
			return result.GetRoute(), result.GetCode()
		})
	}
}
