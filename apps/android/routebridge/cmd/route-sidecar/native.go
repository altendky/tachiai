//go:build cgo && (openvpn_validation || openconnect_validation)

package main

import (
	"context"
	"errors"
	"time"

	"net.fstab.tachiai/routebridge"
	"net.fstab.tachiai/routebridge/internal/routeowner"
)

// Native preparation has its own 30 s bound; startup allows for it.
func init() { limits.Startup = 35 * time.Second }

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
