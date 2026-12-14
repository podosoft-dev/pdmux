//go:build !linux && !darwin

package local

import "net"

// Supported reports whether this platform can name a socket's peer. Not here: an
// endpoint that cannot tell who is calling has no way to tell one session from
// another, so there is none.
func Supported() bool { return false }

func peerOf(*net.UnixConn) (Peer, error) { return Peer{}, ErrUnsupported }
