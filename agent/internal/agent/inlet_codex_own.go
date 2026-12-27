package agent

import (
	"context"
	"encoding/json"
	"time"

	"github.com/coder/websocket"

	"github.com/podosoft-dev/pdmux/agent/internal/codexown"
)

// codexDials is how long the server of a Codex may take to accept a connection.
const codexDials = 3 * time.Second

// codexLine writes each line as one message.
type codexLine struct {
	ctx  context.Context
	conn *websocket.Conn
}

func (l codexLine) Write(line []byte) (int, error) {
	return len(line), l.conn.Write(l.ctx, websocket.MessageText, line)
}

func (l codexLine) Close() error { return l.conn.CloseNow() }

// dialCodexServer connects to the server at socket (internal/codexown), which runs on after stop.
//
// ⚠ IT IS THE SERVER THAT HOLDS THE CONVERSATION, and that is what makes an idle Codex take a
// text at once: it is told by its own queue. One added by any other app-server waits for the
// timer, up to ten seconds.
func dialCodexServer(socket string) (server *codexServer, stop func(ctx context.Context, answers bool), err error) {
	dialing, cancel := context.WithTimeout(context.Background(), codexDials)
	defer cancel()
	conn, err := codexown.Dial(dialing, socket)
	if err != nil {
		return nil, nil, err
	}
	ctx, end := context.WithCancel(context.Background())
	server = &codexServer{in: codexLine{ctx, conn}, answers: make(chan codexAnswered)}
	go func() {
		defer close(server.answers)
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var answer codexAnswered
			if json.Unmarshal(data, &answer) != nil {
				// Something of Codex's own; an answer has the number that was asked with.
				continue
			}
			select {
			case server.answers <- answer:
			case <-ctx.Done():
				return
			}
		}
	}()
	return server, func(context.Context, bool) {
		end()
		_ = conn.CloseNow()
	}, nil
}
