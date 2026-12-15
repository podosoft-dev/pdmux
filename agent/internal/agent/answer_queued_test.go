package agent

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// queuedCLI is Claude Code 2.1.347 asking about two Bash calls of one message,
// as recorded on 2026-12-15: the first dialog (`1 of 2`, ./calc.sh), and as
// soon as a digit answers it the second (`2 of 2`, ./test.sh), then the turn
// goes on. Each change of the screen counts as the program's output, and a
// guarded key is refused when the output moved since the look it was judged on,
// as the session engine does (SEND_OUTPUT_CHANGED).
type queuedCLI struct {
	t  *testing.T
	mu sync.Mutex
	// open is the dialog on the screen: 0 the first, 1 the second, 2 none.
	open, output int
	// recordLags keeps the record on the first ask while the screen already
	// shows the second (the hook's report is later than the screen).
	recordLags bool
	// closeAfter closes the first dialog by itself right after that many looks.
	closeAfter, looked int
	// keys are the keys that reached a dialog, as "<dialog>:<key>".
	keys []string
}

var queuedDialogs = []struct{ screen, text, id string }{{"q1-first", "./calc.sh", "occ-1"}, {"q1-second", "./test.sh", "occ-2"}}

func (c *queuedCLI) look(context.Context) (dispatchLook, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.looked++
	var look dispatchLook
	if c.open >= len(queuedDialogs) {
		look = at("busy", "claude")
	} else {
		shown := queuedDialogs[c.open]
		look = askLook(c.t, shown.screen, "Bash", shown.text)
		record := shown
		if c.recordLags {
			record = queuedDialogs[0]
		}
		look.activity.Ask.Text, look.activity.Ask.ID = record.text, &record.id
	}
	look.pgid, look.outputSeq = 1, uint64(c.output)
	if c.looked == c.closeAfter {
		c.open++
		c.output++
	}
	return look, nil
}

func (c *queuedCLI) press(_ context.Context, seen dispatchLook, key string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if seen.guardOutput && seen.outputSeq != uint64(c.output) {
		return fmt.Errorf("SEND_OUTPUT_CHANGED")
	}
	c.keys = append(c.keys, fmt.Sprintf("%d:%s", c.open, key))
	if c.open < len(queuedDialogs) && key == "1" {
		// The digit answers, and the next dialog is drawn at once.
		c.open++
		c.output++
	}
	return nil
}

func (c *queuedCLI) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.keys = append(c.keys, fmt.Sprintf("%d:write:%q", c.open, text))
	return nil
}

func allowFor(id string) protocol.AgentDispatch {
	return answerOf("allow", func(c *protocol.AgentDispatch) { c.AskID = &id })
}

func TestAnswerQueued(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	t.Run("[TC-PDFLOW-715] two calls of one message that both ask: each is allowed on its own dialog, one by one", func(t *testing.T) {
		cli := &queuedCLI{t: t}
		if _, err := quick().run(ctx, cli, allowFor("occ-1")); err != nil {
			t.Fatalf("first: %v", err)
		}
		if fmt.Sprint(cli.keys) != "[0:1]" {
			t.Fatalf("after the first answer the keys were %q", cli.keys)
		}
		// The second is judged on its own and answered on its own dialog.
		if _, err := quick().run(ctx, cli, allowFor("occ-2")); err != nil {
			t.Fatalf("second: %v", err)
		}
		if fmt.Sprint(cli.keys) != "[0:1 1:1]" {
			t.Fatalf("keys %q", cli.keys)
		}
	})

	t.Run("[TC-PDAGENT-386] the first dialog closes by itself between the look and the key: nothing reaches the second", func(t *testing.T) {
		for _, lags := range []bool{false, true} {
			cli := &queuedCLI{t: t, closeAfter: 1, recordLags: lags}
			_, err := quick().run(ctx, cli, allowFor("occ-1"))
			want := "ASK_CHANGED"
			if lags {
				want = "ANSWER_SUBJECT"
			}
			codeIs(t, err, want)
			if len(cli.keys) != 0 {
				t.Fatalf("record lags %v: keys %q reached the second dialog", lags, cli.keys)
			}
		}
	})

	t.Run("[TC-PDAGENT-386] a queued dialog takes one key: an answer of more keys goes to a person", func(t *testing.T) {
		for _, act := range []string{"refuse", "own"} {
			cli := &queuedCLI{t: t}
			_, err := quick().run(ctx, cli, answerOf(act, func(c *protocol.AgentDispatch) { c.Text = "no" }))
			if err == nil || len(cli.keys) != 0 {
				t.Fatalf("%s: keys %q (err %v)", act, cli.keys, err)
			}
		}
	})

	t.Run("[TC-PDAGENT-386] the record holds the second while the first is shown: nothing is pressed", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{askLook(t, "q1-first", "Bash", "./test.sh"), at("busy", "claude")}}
		_, err := quick().run(ctx, session, allowFor("occ-1"))
		codeIs(t, err, "ANSWER_SUBJECT")
		if len(session.writes) != 0 {
			t.Fatalf("pressed %q", session.writes)
		}
	})
}
