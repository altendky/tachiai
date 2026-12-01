//go:build cgo && openconnect_validation

package main

import (
	"context"
	"os"

	"net.fstab.tachiai/routebridge"
)

// OpenConnect, in builds linked with the native OpenConnect adapter.
func init() {
	constructors["openconnect"] = func(ctx context.Context, profile, username, password, realm, allowedHosts string) (*routebridge.Route, error) {
		fields, ok := parseOpenConnectProfile(profile)
		if !ok {
			return nil, os.ErrInvalid
		}
		return prepared(ctx, func(preparation *routebridge.RoutePreparation) (*routebridge.Route, int) {
			result := routebridge.NewOpenConnectPrepared(fields.server, fields.bootstrap, fields.ca, fields.certificate, fields.key,
				username, password, realm, allowedHosts, preparation)
			return result.GetRoute(), result.GetCode()
		})
	}
}
