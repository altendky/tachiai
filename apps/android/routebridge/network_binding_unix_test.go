//go:build unix

package routebridge

// These tests inspect the raw socket the platform binding receives, so they
// need Unix socket calls.

import (
	"context"
	"fmt"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"

	"golang.org/x/sys/unix"
)

func TestNetworkSystemBindsBeforeNumericConnectAndKeepsOldFactoryUnchanged(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal("Owned TCP listener unavailable")
	}
	defer listener.Close()
	b := networkFixture()
	var connected atomic.Bool
	b.bind = func(fd int32) error {
		if _, err := unix.Getpeername(int(fd)); err != unix.ENOTCONN {
			t.Error("Socket already connected at bind callback")
		}
		connected.Store(true)
		return nil
	}
	accepted := make(chan bool, 1)
	go func() {
		c, err := listener.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		accepted <- connected.Load()
		io.Copy(c, c)
	}()
	r, err := NewSystemBound(localUser, localPassword, localRealm, "owned-route.test", b)
	if err != nil {
		t.Fatal("Bound System creation failed")
	}
	defer r.Close()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	c, err := r.dial(context.Background(), net.JoinHostPort("owned-route.test", port))
	if err != nil {
		t.Fatal("Bound System owned dial failed")
	}
	defer c.Close()
	if !awaitNetwork(t, accepted) || b.binds.Load() != 1 || strings.Join(b.resolved(), ",") != "owned-route.test" {
		t.Fatal("Network resolution/binding order failed")
	}
	io.WriteString(c, "owned-opaque")
	data := make([]byte, len("owned-opaque"))
	if _, err := io.ReadFull(c, data); err != nil || string(data) != "owned-opaque" {
		t.Fatal("Opaque System bytes changed")
	}
	if r.Close() != nil || b.IsActive() {
		t.Fatal("Bound System did not retire its capability")
	}
	if _, err := r.dial(context.Background(), net.JoinHostPort("owned-route.test", port)); err != errConnect {
		t.Fatal("Retired capability redialed")
	}
	old, err := NewSystem(localUser, localPassword, localRealm, "owned-route.test")
	if err != nil {
		t.Fatal("Original System constructor changed")
	}
	if old.Close() != nil {
		t.Fatal("Original System close changed")
	}
}
func TestNetworkCloseDoesNotReleaseBorrowedTCPFDWhileBinding(t *testing.T) {
	b := networkFixture()
	started, release := make(chan int32, 1), make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	b.bind = func(fd int32) error { started <- fd; <-release; return nil }
	r, err := NewSystemBound(localUser, localPassword, localRealm, "owned-route.test", b)
	if err != nil {
		t.Fatal("Owned binding setup failed")
	}
	defer r.Close()
	c, err := net.Dial("tcp4", fmt.Sprintf("127.0.0.1:%d", r.Port()))
	if err != nil {
		t.Fatal("Owned local proxy unavailable")
	}
	defer c.Close()
	io.WriteString(c, "CONNECT owned-route.test:443 HTTP/1.1\r\nHost: owned-route.test:443\r\n"+localAuth()+"\r\n")
	fd := awaitNetwork(t, started)
	closed := make(chan error, 1)
	go func() { closed <- r.Close() }()
	awaitNetwork(t, b.cancelled)
	if _, err := unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_TYPE); err != nil {
		t.Fatal("Borrowed fd closed while callback remained active")
	}
	select {
	case <-closed:
		t.Fatal("Close reported completion before synchronous binding finished")
	default:
	}
	close(release)
	if awaitNetwork(t, closed) != nil {
		t.Fatal("Actual completed binding cleanup was not confirmed")
	}
}
func TestNetworkSystemAcceptsPlatformIPv6AndBindsBeforeConnect(t *testing.T) {
	listener, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Fatal("Owned IPv6 listener unavailable")
	}
	defer listener.Close()
	b := networkFixture()
	b.resolve = func(string, int64) (string, error) { return "0:0:0:0:0:0:0:1", nil }
	var bound atomic.Bool
	b.bind = func(fd int32) error {
		address, err := unix.Getsockname(int(fd))
		if err != nil {
			return errConnect
		}
		if _, ok := address.(*unix.SockaddrInet6); !ok {
			return errConnect
		}
		bound.Store(true)
		return nil
	}
	accepted := make(chan bool, 1)
	go func() {
		c, err := listener.Accept()
		if err != nil {
			return
		}
		accepted <- bound.Load()
		c.Close()
	}()
	r, err := NewSystemBound(localUser, localPassword, localRealm, "owned-ipv6.test", b)
	if err != nil {
		t.Fatal("Owned bound IPv6 route unavailable")
	}
	defer r.Close()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	connection, err := r.dial(context.Background(), net.JoinHostPort("owned-ipv6.test", port))
	if err != nil {
		t.Fatal("Platform IPv6 result could not dial")
	}
	connection.Close()
	if !awaitNetwork(t, accepted) || b.binds.Load() != 1 {
		t.Fatal("IPv6 connect preceded binding")
	}
}
