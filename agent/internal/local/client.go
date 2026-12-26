package local

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"time"
)

// ErrUnreachable says nothing answered at the socket: no agent runs for this
// environment, it runs as another user, or it is older than this endpoint.
var ErrUnreachable = errors.New("the agent is not reachable")

// ErrNoListener, beside ErrUnreachable, says the connection never opened: the request went
// to nobody, and another agent can be asked without it being carried out twice.
var ErrNoListener = errors.New("nothing listens")

// Ask sends one request to the agent listening at path and returns its answer.
// The error is ErrUnreachable (wrapped) when there is no answer to return.
func Ask(ctx context.Context, path string, request Request) (Response, error) {
	ctx, cancel := context.WithTimeout(ctx, ClientTimeout)
	defer cancel()
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", path)
	if err != nil {
		return Response{}, unopened{err}
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		conn.SetDeadline(deadline)
	}
	// A caller that stops (Ctrl-C) does not sit out an answer that is not coming.
	defer context.AfterFunc(ctx, func() { conn.SetDeadline(time.Now()) })()
	raw, err := json.Marshal(request)
	if err != nil {
		return Response{}, err
	}
	if _, err := conn.Write(raw); err != nil {
		// ⚠ A REFUSAL CAN COME BEFORE THE REQUEST IS READ: the agent answers another user, or a
		// caller it cannot name, and closes without reading. A write that then fails (a broken
		// pipe) has an answer waiting behind it, and that answer is what the caller must see.
		if response, readErr := readResponse(conn); readErr == nil {
			return response, nil
		}
		return Response{}, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	// Half-closed: the agent reads one value and needs nothing more, but a reader
	// waiting for the end of the request gets it at once.
	if unix, ok := conn.(*net.UnixConn); ok {
		_ = unix.CloseWrite()
	}
	return readResponse(conn)
}

// unopened is a dial that failed. It reads as ErrUnreachable with the dial's reason.
type unopened struct{ err error }

func (u unopened) Error() string   { return fmt.Sprintf("%v: %v", ErrUnreachable, u.err) }
func (u unopened) Unwrap() []error { return []error{ErrUnreachable, ErrNoListener, u.err} }

// readResponse reads the agent's one answer from conn.
func readResponse(conn net.Conn) (Response, error) {
	var response Response
	if err := json.NewDecoder(io.LimitReader(conn, MaxResponseBytes)).Decode(&response); err != nil {
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			return Response{}, fmt.Errorf("%w: no answer in %s", ErrUnreachable, ClientTimeout.Round(time.Second))
		}
		return Response{}, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	if response.Code == "" {
		return Response{}, fmt.Errorf("%w: an answer without a code", ErrUnreachable)
	}
	return response, nil
}
