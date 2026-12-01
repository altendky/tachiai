//go:build cgo && openvpn_validation

package main

import (
	"context"

	"net.fstab.tachiai/routebridge"
)

// OpenVPN, in builds linked with the native OpenVPN3 adapter.
func init() {
	constructors["openvpn"] = func(ctx context.Context, profile, username, password, realm, allowedHosts string) (*routebridge.Route, error) {
		return prepared(ctx, func(preparation *routebridge.RoutePreparation) (*routebridge.Route, int) {
			result := routebridge.NewOpenVPNPrepared(profile, username, password, realm, allowedHosts, preparation)
			return result.GetRoute(), result.GetCode()
		})
	}
}
