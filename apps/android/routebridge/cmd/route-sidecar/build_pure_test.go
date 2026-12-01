//go:build !(cgo && openvpn_validation && openconnect_validation)

package main

// This test build has only the pure-Go kinds.
const nativeBuild = false
