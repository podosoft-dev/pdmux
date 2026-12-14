//go:build darwin

package local

import (
	"net"

	"golang.org/x/sys/unix"
)

// Supported reports whether this platform can name a socket's peer.
func Supported() bool { return true }

// peerOf reads the caller's uid (LOCAL_PEERCRED) and pid (LOCAL_PEERPID) from the
// kernel: the values of the process that connected, not anything it wrote.
func peerOf(conn *net.UnixConn) (Peer, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return Peer{}, err
	}
	var cred *unix.Xucred
	var pid int
	var credErr, pidErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		pid, pidErr = unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
	}); err != nil {
		return Peer{}, err
	}
	if credErr != nil {
		return Peer{}, credErr
	}
	if pidErr != nil {
		return Peer{}, pidErr
	}
	return Peer{UID: int(cred.Uid), PID: pid}, nil
}
