package routespike

import (
	"net"
	"net/http"
)

// Sentinel answers direct requests. A public test domain whose names resolve
// to 127.0.0.1 is served by the origin inside the tunnel and by this listener
// outside it, so a request that leaves the route arrives here and is counted
// instead of only failing. Nothing reaches another machine either way.
type Sentinel struct {
	counts   counters
	server   *http.Server
	loopback bool
}

// StartSentinel listens on port 443, the only port the route carries.
func StartSentinel() (*Sentinel, error) {
	s := &Sentinel{loopback: true}
	origin, err := newOrigin(&s.counts, "unused.invalid")
	if err != nil {
		return nil, errPeer
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:443")
	if err != nil {
		// Some systems let an ordinary process have a low port only on every
		// interface. Callers from other machines are dropped below.
		s.loopback = false
		if listener, err = net.Listen("tcp4", "0.0.0.0:443"); err != nil {
			return nil, errPeer
		}
	}
	s.server = origin.server
	go s.server.Serve(&loopbackListener{Listener: listener, counts: &s.counts})
	return s, nil
}

type loopbackListener struct {
	net.Listener
	counts *counters
}

func (l *loopbackListener) Accept() (net.Conn, error) {
	for {
		socket, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if address, ok := socket.RemoteAddr().(*net.TCPAddr); ok && address.IP.IsLoopback() {
			l.counts.add("connections", 1)
			return socket, nil
		}
		socket.Close()
	}
}

// LoopbackOnly reports whether the listener is bound to 127.0.0.1 alone.
func (s *Sentinel) LoopbackOnly() bool { return s.loopback }

// Report lists the direct connections and requests since the last Reset.
func (s *Sentinel) Report() string { return s.counts.report() }

// Detail says who asked directly for what since the last Reset.
func (s *Sentinel) Detail() string { return s.counts.detail() }

// Forms says what each viewer was given directly since the last Reset.
func (s *Sentinel) Forms() string { return s.counts.forms() }

// Reset clears the counts.
func (s *Sentinel) Reset() { s.counts.reset() }

// Close stops the listener.
func (s *Sentinel) Close() { s.server.Close() }
