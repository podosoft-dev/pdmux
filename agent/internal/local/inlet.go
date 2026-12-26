package local

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"sync"
	"time"
)

// The way in for a person's words: a helper beside an AI CLI (`pdmux-agent hook <cli> inlet`)
// keeps one connection open, and the agent writes the prompts of its session on it.
//
// ⚠ ONLY FROM THE AGENT TO THE CLI. Nothing a caller sends here becomes a prompt: a helper says
// which CLI it stands beside, and later what became of a prompt it was given.

const (
	// OpInlet opens the connection; it stays open until one side ends.
	OpInlet = "inlet"
	// OpInletAck says what became of a prompt, on a connection of its own, so that a helper
	// that died or an agent that restarted in between does not lose the answer.
	OpInletAck = "inletAck"
	// CodeInletReplaced ends a helper whose CLI has a newer one.
	CodeInletReplaced = "LOCAL_INLET_REPLACED"
	// InletLines is how many helpers one agent holds: one for each open AI CLI.
	InletLines = 256
)

// What a CLI's side says became of a prompt.
const (
	InletTaken  = "taken"
	InletLater  = "later"
	InletGone   = "gone"
	InletUnsure = "unsure"
)

// Inlet is what a helper says of itself (OpInlet: CLI and PID), and of a prompt (OpInletAck:
// ID and Outcome).
type Inlet struct {
	CLI     string `json:"cli,omitempty"`
	PID     int    `json:"pid,omitempty"`
	ID      string `json:"id,omitempty"`
	Outcome string `json:"outcome,omitempty"`
}

// InletPrompt is one prompt on its way to the CLI, a line of JSON. Conversation is the one it
// was written in; a CLI that has moved on does not take it.
type InletPrompt struct {
	ID           string `json:"id"`
	Conversation string `json:"conversation"`
	Text         string `json:"text"`
}

// Holder serves a connection that stays open, for a caller the server has checked is this
// agent's own user. ctx ends when the caller hangs up or the server stops. send writes one
// line; after an error nothing more can be sent.
type Holder func(ctx context.Context, peer Peer, request Request, send func(any) error)

const inletWriteWait = 2 * time.Second

func (s *Server) hold(ctx context.Context, conn *net.UnixConn, peer Peer, request Request) {
	select {
	case s.lines <- struct{}{}:
		defer func() { <-s.lines }()
	default:
		conn.SetWriteDeadline(time.Now().Add(time.Second))
		write(conn, Refuse(CodeBusy, "The agent holds as many of these as it can."))
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	conn.SetDeadline(time.Time{})
	go func() {
		// The caller says nothing more: a read ends when it hangs up, or when this returns.
		defer cancel()
		var rest [64]byte
		for {
			if _, err := conn.Read(rest[:]); err != nil {
				return
			}
		}
	}()
	var mu sync.Mutex
	s.holder(ctx, peer, request, func(line any) error {
		raw, err := json.Marshal(line)
		if err != nil {
			return err
		}
		mu.Lock()
		defer mu.Unlock()
		if err := ctx.Err(); err != nil {
			return err
		}
		conn.SetWriteDeadline(time.Now().Add(inletWriteWait))
		if _, err := conn.Write(append(raw, '\n')); err != nil {
			// The rest of a line cut here must never follow it.
			cancel()
			return err
		}
		return nil
	})
}

// OpenInlet opens the way in for the CLI at the agent listening at path and calls each with
// every prompt until the connection ends. The response is the agent's word on why it ended:
// CodeOK when it was open and the agent went away. The error is each's own, or ErrUnreachable
// (wrapped) when no agent answered.
func OpenInlet(ctx context.Context, path string, hello Inlet, each func(InletPrompt) error) (Response, error) {
	dialer := net.Dialer{Timeout: ClientTimeout}
	conn, err := dialer.DialContext(ctx, "unix", path)
	if err != nil {
		return Response{}, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	raw, err := json.Marshal(Request{Op: OpInlet, Inlet: &hello})
	if err != nil {
		return Response{}, err
	}
	conn.SetDeadline(time.Now().Add(ClientTimeout))
	if _, err := conn.Write(raw); err != nil {
		if response, readErr := readResponse(conn); readErr == nil {
			return response, nil
		}
		return Response{}, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	lines := json.NewDecoder(conn)
	var response Response
	if err := lines.Decode(&response); err != nil {
		return Response{}, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	if response.Code != CodeOK {
		return response, nil
	}
	conn.SetDeadline(time.Time{})
	for {
		var line struct {
			InletPrompt
			Code string `json:"code"`
		}
		if err := lines.Decode(&line); err != nil {
			return response, nil
		}
		if line.Code != "" {
			return Response{Code: line.Code}, nil
		}
		if line.ID != "" && line.Text != "" {
			if err := each(line.InletPrompt); err != nil {
				return response, err
			}
		}
	}
}
