//go:build cgo && openconnect_validation

package main

import (
	"context"
	"os"

	"net.fstab.tachiai/routebridge"
	"net.fstab.tachiai/routebridge/internal/routetransport"
)

// OpenConnect, in builds linked with the native OpenConnect adapter. The
// model's transport values carry the server, bootstrap address and PEM
// blocks it parsed from the saved text, as Android passes them.
func init() {
	constructors["openconnect"] = func(ctx context.Context, transport, username, password, realm, allowedHosts string) (*routebridge.Route, error) {
		var fields routetransport.OpenConnect
		if routetransport.Decode(transport, &fields) != nil {
			return nil, os.ErrInvalid
		}
		return prepared(ctx, func(preparation *routebridge.RoutePreparation) (*routebridge.Route, int) {
			result := routebridge.NewOpenConnectPrepared(fields.Server, fields.Bootstrap, fields.CA, fields.Cert, fields.Key,
				username, password, realm, allowedHosts, preparation)
			return result.GetRoute(), result.GetCode()
		})
	}
}
