//go:build cgo && openvpn_validation && openconnect_validation

package main

// This test build also links OpenVPN and OpenConnect.
const nativeBuild = true
