//go:build windows

package routebridge

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// pipePacketConn is one end of a message-mode named pipe. Windows has no
// datagram socket pair; a message pipe likewise keeps one packet per message,
// applies backpressure, and reports a message that did not fit
// (ERROR_MORE_DATA), which the bridge treats as fatal like a truncated
// datagram. I/O is overlapped so Close can cancel a blocked read or write.
type pipePacketConn struct {
	handle windows.Handle
	mu     sync.Mutex
	closed bool
	active int
}

var errPipeClosed = errors.New("packet pipe closed")

func newPipePacketConn(handle windows.Handle) *pipePacketConn {
	return &pipePacketConn{handle: handle}
}

// nativePacketConn takes ownership of a native tunnel peer's pipe end
// (packet_pipe.c), which arrives through the C int ABI.
func nativePacketConn(fd int) (packetConn, error) {
	if fd <= 0 {
		return nil, errConnect
	}
	return newPipePacketConn(windows.Handle(uintptr(fd))), nil
}

func (p *pipePacketConn) begin() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return false
	}
	p.active++
	return true
}

func (p *pipePacketConn) end() {
	p.mu.Lock()
	p.active--
	p.mu.Unlock()
}

// overlapped runs one I/O operation and waits for it.
func (p *pipePacketConn) overlapped(operation func(done *uint32, overlapped *windows.Overlapped) error) (uint32, error) {
	if !p.begin() {
		return 0, errPipeClosed
	}
	defer p.end()
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(event)
	// Heap-allocated and referenced until the operation completes.
	request := &windows.Overlapped{HEvent: event}
	var done uint32
	err = operation(&done, request)
	// An overlapped request reports its count through the overlapped result,
	// also when it completes at once with ERROR_MORE_DATA.
	if err == windows.ERROR_IO_PENDING || err == windows.ERROR_MORE_DATA {
		err = windows.GetOverlappedResult(p.handle, request, &done, true)
	}
	return done, err
}

func (p *pipePacketConn) ReadPacket(buffer []byte) (int, bool, error) {
	n, err := p.overlapped(func(done *uint32, request *windows.Overlapped) error {
		return windows.ReadFile(p.handle, buffer, done, request)
	})
	if err == windows.ERROR_MORE_DATA {
		return int(n), true, nil
	}
	return int(n), false, err
}

func (p *pipePacketConn) WritePacket(packet []byte) (int, error) {
	n, err := p.overlapped(func(done *uint32, request *windows.Overlapped) error {
		return windows.WriteFile(p.handle, packet, done, request)
	})
	return int(n), err
}

// Close cancels in-flight I/O and closes the handle once none remains. An
// operation that began just before Close may issue its request after a cancel,
// so cancellation repeats until every operation has returned.
func (p *pipePacketConn) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	p.mu.Unlock()
	for {
		p.mu.Lock()
		active := p.active
		p.mu.Unlock()
		if active == 0 {
			break
		}
		windows.CancelIoEx(p.handle, nil)
		time.Sleep(2 * time.Millisecond)
	}
	return windows.CloseHandle(p.handle)
}

// newPipePacketPair creates a connected pair of message-mode pipe ends for one
// native packet peer. The pipe has a random name, one instance, refuses
// remote clients and grants access only to this user; both ends are opened
// here before anything else can connect.
func newPipePacketPair(size uint32) (server, client *pipePacketConn, err error) {
	var token [16]byte
	if _, err := rand.Read(token[:]); err != nil {
		return nil, nil, err
	}
	name, err := windows.UTF16PtrFromString(`\\.\pipe\tachiai-packets-` + hex.EncodeToString(token[:]))
	if err != nil {
		return nil, nil, err
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, nil, err
	}
	descriptor, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		return nil, nil, err
	}
	attributes := &windows.SecurityAttributes{SecurityDescriptor: descriptor}
	attributes.Length = uint32(unsafe.Sizeof(*attributes))
	serverHandle, err := windows.CreateNamedPipe(name,
		windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_OVERLAPPED|windows.FILE_FLAG_FIRST_PIPE_INSTANCE,
		windows.PIPE_TYPE_MESSAGE|windows.PIPE_READMODE_MESSAGE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS,
		1, size, size, 0, attributes)
	if err != nil {
		return nil, nil, err
	}
	clientHandle, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_ANONYMOUS, 0)
	if err != nil {
		windows.CloseHandle(serverHandle)
		return nil, nil, err
	}
	server, client = newPipePacketConn(serverHandle), newPipePacketConn(clientHandle)
	mode := uint32(windows.PIPE_READMODE_MESSAGE)
	if err := windows.SetNamedPipeHandleState(clientHandle, &mode, nil, nil); err != nil {
		server.Close()
		client.Close()
		return nil, nil, err
	}
	// The client is already connected; this confirms it.
	if _, err := server.overlapped(func(_ *uint32, request *windows.Overlapped) error {
		return windows.ConnectNamedPipe(serverHandle, request)
	}); err != nil && err != windows.ERROR_PIPE_CONNECTED {
		server.Close()
		client.Close()
		return nil, nil, err
	}
	return server, client, nil
}
