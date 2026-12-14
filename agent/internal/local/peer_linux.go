//go:build linux

package local

import (
	"net"

	"golang.org/x/sys/unix"
)

// Supported reports whether this platform can name a socket's peer.
func Supported() bool { return true }

// peerOf reads the caller's uid and pid from the kernel (SO_PEERCRED): the values
// of the process that connected, not anything it wrote.
func peerOf(conn *net.UnixConn) (Peer, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return Peer{}, err
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return Peer{}, err
	}
	if credErr != nil {
		return Peer{}, credErr
	}
	return Peer{UID: int(cred.Uid), PID: int(cred.Pid)}, nil
}
