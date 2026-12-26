package local

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

// Handler answers one request from a caller the server has already checked is
// this agent's own user. It must return by the time ctx ends.
type Handler func(ctx context.Context, peer Peer, request Request) Response

// Server is the listening endpoint.
type Server struct {
	listener *net.UnixListener
	handler  Handler
	// uid is the only user answered: the agent's own.
	uid   int
	slots chan struct{}
	// quick are read while the slots are full, for OpConversationReport alone.
	quick chan struct{}
	// holder serves OpInlet, outside the slots: those connections stay open.
	holder Holder
	lines  chan struct{}
	// readTimeout and handleTimeout are ReadTimeout and HandleTimeout; a spec
	// shortens them.
	readTimeout, handleTimeout time.Duration
	conns                      sync.WaitGroup
}

// Options adjust a server for a spec; the zero value is the real one.
type Options struct {
	// UID is the user answered; nil is this process's.
	UID           *int
	ReadTimeout   time.Duration
	HandleTimeout time.Duration
	// Holder serves the connections that stay open (OpInlet); nil has none.
	Holder Holder
}

// Listen opens the socket at path: its folder 0700, the socket 0600.
//
// A socket left by an agent that died is replaced. One that answers belongs to an
// agent that is running, and is left alone: two agents sharing a state directory
// (an update's candidate, a second instance set up by hand) must not take each
// other's callers, so the second one has no endpoint and says so. Anything at the
// path that is not a socket is never deleted.
func Listen(path string, handler Handler, options Options) (*Server, error) {
	if !Supported() {
		return nil, ErrUnsupported
	}
	if err := state.EnsureDir(filepath.Dir(path)); err != nil {
		return nil, err
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("%s exists and is not a socket", path)
		}
		if conn, err := net.DialTimeout("unix", path, 500*time.Millisecond); err == nil {
			conn.Close()
			return nil, fmt.Errorf("another agent already listens at %s", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	// The folder is already 0700, so nobody else could reach the socket while its
	// mode was still the umask's; this states the mode we mean on the file itself.
	if err := os.Chmod(path, 0o600); err != nil {
		listener.Close()
		return nil, err
	}
	uid := os.Getuid()
	if options.UID != nil {
		uid = *options.UID
	}
	s := &Server{
		listener: listener, handler: handler, uid: uid, slots: make(chan struct{}, Slots), quick: make(chan struct{}, QuickSlots),
		holder: options.Holder, lines: make(chan struct{}, InletLines),
		readTimeout: ReadTimeout, handleTimeout: HandleTimeout,
	}
	if options.ReadTimeout > 0 {
		s.readTimeout = options.ReadTimeout
	}
	if options.HandleTimeout > 0 {
		s.handleTimeout = options.HandleTimeout
	}
	return s, nil
}

// Serve answers callers until ctx ends, then closes the socket (removing it) and
// waits for the callers in flight.
func (s *Server) Serve(ctx context.Context) {
	go func() { <-ctx.Done(); s.listener.Close() }()
	for {
		conn, err := s.listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				break
			}
			// A transient accept failure (too many open files) must not spin.
			time.Sleep(50 * time.Millisecond)
			continue
		}
		select {
		case s.slots <- struct{}{}:
			s.conns.Add(1)
			go func() {
				defer s.conns.Done()
				free := sync.OnceFunc(func() { <-s.slots })
				defer free()
				s.answer(ctx, conn, free, false)
			}()
			continue
		default:
		}
		select {
		case s.quick <- struct{}{}:
			s.conns.Add(1)
			go func() {
				defer s.conns.Done()
				defer func() { <-s.quick }()
				s.answer(ctx, conn, func() {}, true)
			}()
		default:
			// Answered in line and briefly: the caller learns to retry instead of waiting.
			conn.SetWriteDeadline(time.Now().Add(time.Second))
			write(conn, busy)
			conn.Close()
		}
	}
	s.conns.Wait()
}

// Close stops listening; Serve returns once its callers are answered.
func (s *Server) Close() { s.listener.Close() }

// Path is the socket's path.
func (s *Server) Path() string { return s.listener.Addr().String() }

var busy = Refuse(CodeBusy, "The agent is answering other requests; try again.")

// answer answers one caller; free gives its slot back early, for one that stays. full: the slots
// were taken, and only a request that needs none is handled.
func (s *Server) answer(ctx context.Context, conn *net.UnixConn, free func(), full bool) {
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(s.readTimeout + s.handleTimeout + time.Second))
	peer, err := peerOf(conn)
	if err != nil {
		write(conn, Refuse(CodePeerRefused, "The agent could not tell who is calling."))
		return
	}
	if peer.UID != s.uid {
		write(conn, Refuse(CodePeerRefused, "Only the user the agent runs as can ask it."))
		return
	}
	conn.SetReadDeadline(time.Now().Add(s.readTimeout))
	request, refusal := readRequest(conn)
	if refusal != nil {
		write(conn, *refusal)
		return
	}
	if full && request.Op != OpConversationReport {
		write(conn, busy)
		return
	}
	if request.Op == OpInlet && s.holder != nil {
		free()
		s.hold(ctx, conn, peer, request)
		return
	}
	handled, cancel := context.WithTimeout(ctx, s.handleTimeout)
	defer cancel()
	answered := make(chan Response, 1)
	go func() { answered <- s.handler(handled, peer, request) }()
	var response Response
	select {
	case response = <-answered:
	case <-handled.Done():
		response = Refuse(CodeTimeout, "The agent did not answer in time.")
	}
	conn.SetWriteDeadline(time.Now().Add(time.Second))
	write(conn, response)
}

// counted counts what a reader has handed out, so a request cut at the size cap
// can be told from a malformed one.
type counted struct {
	reader io.Reader
	n      int
}

func (c *counted) Read(p []byte) (int, error) {
	n, err := c.reader.Read(p)
	c.n += n
	return n, err
}

func readRequest(conn net.Conn) (Request, *Response) {
	source := &counted{reader: io.LimitReader(conn, MaxRequestBytes+1)}
	var request Request
	err := json.NewDecoder(source).Decode(&request)
	switch {
	case source.n > MaxRequestBytes:
		refusal := Refuse(CodeRequestTooLarge, fmt.Sprintf("A request is at most %d bytes.", MaxRequestBytes))
		return request, &refusal
	case err != nil && isTimeout(err):
		refusal := Refuse(CodeRequestTimeout, "The request did not arrive in time.")
		return request, &refusal
	case err != nil:
		refusal := Refuse(CodeRequestInvalid, "The request is not JSON the agent can read.")
		return request, &refusal
	case !ValidOp(request.Op):
		refusal := Refuse(CodeRequestInvalid, "The request names no operation.")
		return request, &refusal
	}
	return request, nil
}

func isTimeout(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func write(conn net.Conn, response Response) {
	raw, err := json.Marshal(response)
	if err != nil {
		raw, _ = json.Marshal(Refuse(CodeTimeout, "The agent could not write its answer."))
	}
	_, _ = conn.Write(append(raw, '\n'))
}
