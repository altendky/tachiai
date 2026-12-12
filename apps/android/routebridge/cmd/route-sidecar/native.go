//go:build cgo && (openvpn_validation || openconnect_validation)

package main

import (
	"context"
	"errors"

	"net.fstab.tachiai/routebridge"
	"net.fstab.tachiai/routebridge/internal/routeowner"
	"net.fstab.tachiai/routebridge/internal/transportlimits"
)

// Native preparation has its own bound; startup allows for it.
func init() {
	nativeStartup = true
	limits.Startup = transportlimits.Duration(transportlimits.Default.NativeStartupMs)
}

var errNativePreparation = errors.New("native route preparation failed")

// prepared runs one native preparation, cancelling it as soon as startup is
// abandoned. Android's result codes: 0 ready, 6 cleanup unconfirmed, anything
// else a failure whose own cleanup completed.
func prepared(ctx context.Context, build func(*routebridge.RoutePreparation) (*routebridge.Route, int)) (*routebridge.Route, error) {
	preparation := routebridge.NewRoutePreparation()
	stop := context.AfterFunc(ctx, preparation.Cancel)
	defer stop()
	route, code := build(preparation)
	switch {
	case code == 0 && route != nil:
		return route, nil
	case code == 6:
		return nil, routeowner.ErrCleanupUnconfirmed
	default:
		return nil, errNativePreparation
	}
}
