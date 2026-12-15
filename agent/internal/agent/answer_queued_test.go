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
	// As measured (answer_queued.go): an Escape drops the whole message and the
	// input box comes back (dropped); words typed there show (typed) until an
	// Enter submits them (submitted). escapeShowsNext opens the next dialog
	// instead, as No with words does.
	dropped, submitted, escapeShowsNext bool
	typed                               string
	// asksAgain are the looks after the words went in: the CLI's next message.
	asksAgain []dispatchLook
}

var queuedDialogs = []struct{ screen, text, id string }{{"q1-first", "./calc.sh", "occ-1"}, {"q1-second", "./test.sh", "occ-2"}}

func (c *queuedCLI) look(context.Context) (dispatchLook, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.looked++
	var look dispatchLook
	switch {
	case c.submitted && len(c.asksAgain) > 0:
		look = c.asksAgain[0]
	case c.submitted:
		look = at("busy", "claude")
	case c.dropped && c.typed != "":
		look = at("draft", "claude")
	case c.dropped:
		look = at("idle", "claude")
	case c.open >= len(queuedDialogs):
		look = at("busy", "claude")
	default:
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
	switch {
	case c.submitted && len(c.asksAgain) > 0 && key == "1":
		c.asksAgain = c.asksAgain[1:]
	case c.open < len(queuedDialogs) && key == "1":
		// The digit answers, and the next dialog is drawn at once.
		c.open++
		c.output++
	case c.open < len(queuedDialogs) && key == "escape" && c.escapeShowsNext && c.open == 0:
		c.open++
		c.output++
	case c.open < len(queuedDialogs) && key == "escape":
		c.open, c.dropped = len(queuedDialogs), true
		c.output++
	}
	return nil
}

func (c *queuedCLI) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.keys = append(c.keys, fmt.Sprintf("%d:write:%q", c.open, text))
	if c.dropped && text == "\r" && c.typed != "" {
		c.submitted = true
	} else if c.dropped {
		c.typed = text
	}
	c.output++
	return nil
}

func refuseFor(id, words string) protocol.AgentDispatch {
	return answerOf("refuse", func(c *protocol.AgentDispatch) { c.AskID, c.Text = &id, words })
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
		for _, act := range []string{"own"} {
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

	lead := fmt.Sprintf("%q", answerLead+"no")

	t.Run("[TC-PDAGENT-387] 2 of 2 is refused as a lone dialog: Escape, then its words once the input box is back", func(t *testing.T) {
		cli := &queuedCLI{t: t, open: 1}
		if _, err := quick().run(ctx, cli, refuseFor("occ-2", "no")); err != nil {
			t.Fatalf("refuse: %v (keys %q)", err, cli.keys)
		}
		if want := "[1:escape 2:write:" + lead + " 2:write:\"\\r\"]"; fmt.Sprint(cli.keys) != want {
			t.Fatalf("keys %q, want %s", cli.keys, want)
		}
	})

	t.Run("[TC-PDAGENT-387] 1 of 2: one Escape, a look, and the words only because the input box is back", func(t *testing.T) {
		cli := &queuedCLI{t: t}
		if _, err := quick().run(ctx, cli, refuseFor("occ-1", "no")); err != nil {
			t.Fatalf("refuse: %v (keys %q)", err, cli.keys)
		}
		if want := "[0:escape 2:write:" + lead + " 2:write:\"\\r\"]"; fmt.Sprint(cli.keys) != want {
			t.Fatalf("keys %q, want %s", cli.keys, want)
		}
	})

	t.Run("[TC-PDAGENT-387] the next dialog is up after the Escape: nothing more is pressed, the refusal is said to have gone in", func(t *testing.T) {
		for _, lags := range []bool{false, true} {
			cli := &queuedCLI{t: t, escapeShowsNext: true, recordLags: lags}
			_, err := quick().run(ctx, cli, refuseFor("occ-1", "no"))
			codeIs(t, err, refusedNoWords)
			if fmt.Sprint(cli.keys) != "[0:escape]" {
				t.Fatalf("record lags %v: keys %q", lags, cli.keys)
			}
		}
	})

	t.Run("[TC-PDAGENT-387] the dialog closes by itself between the look and the Escape: nothing reaches the next", func(t *testing.T) {
		for _, lags := range []bool{false, true} {
			cli := &queuedCLI{t: t, closeAfter: 1, recordLags: lags}
			_, err := quick().run(ctx, cli, refuseFor("occ-1", "no"))
			if err == nil || len(cli.keys) != 0 {
				t.Fatalf("record lags %v: keys %q (err %v)", lags, cli.keys, err)
			}
		}
	})

	t.Run("[TC-PDFLOW-717] one of two calls refused: the run goes on without a person, and the next question is judged on its own", func(t *testing.T) {
		// The first allowed, the second refused: the turn goes on.
		cli := &queuedCLI{t: t}
		if _, err := quick().run(ctx, cli, allowFor("occ-1")); err != nil {
			t.Fatalf("allow: %v", err)
		}
		if _, err := quick().run(ctx, cli, refuseFor("occ-2", "no")); err != nil {
			t.Fatalf("refuse: %v (keys %q)", err, cli.keys)
		}
		if look, _ := cli.look(ctx); look.state() != "busy" || cli.keys[1] != "1:escape" {
			t.Fatalf("after the refusal: %s, keys %q", look.state(), cli.keys)
		}
		// The first refused: the message is dropped, the words go in, and the
		// CLI's next message asks again; that question is judged on its own.
		again := askLook(t, "x1-dialog", "Bash", "./test.sh")
		id := "occ-3"
		again.activity.Ask.ID = &id
		cli = &queuedCLI{t: t, asksAgain: []dispatchLook{again}}
		if _, err := quick().run(ctx, cli, refuseFor("occ-1", "no")); err != nil {
			t.Fatalf("refuse: %v (keys %q)", err, cli.keys)
		}
		if _, err := quick().run(ctx, cli, allowFor("occ-3")); err != nil {
			t.Fatalf("the next question: %v (keys %q)", err, cli.keys)
		}
		if want := "[0:escape 2:write:" + lead + " 2:write:\"\\r\" 2:1]"; fmt.Sprint(cli.keys) != want {
			t.Fatalf("keys %q, want %s", cli.keys, want)
		}
		for _, key := range cli.keys {
			if key == "0:1" || key == "1:1" {
				t.Fatalf("the refused call was allowed: %q", cli.keys)
			}
		}
	})
}
