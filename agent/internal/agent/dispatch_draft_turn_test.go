package agent

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// typedUnderTurn is a CLI whose hooks say a turn runs, with box in its input box and no
// mark of work on the screen.
func typedUnderTurn(box string) dispatchLook {
	look := boxed(box)
	busy := *look.activity
	busy.State, busy.Source = activity.StateBusy, activity.SourceHook
	look.activity = &busy
	return look
}

// swallowed is a CLI that drops the first Enter, while the hook of a subagent says busy:
// the text stays in the box until a second one.
type swallowed struct {
	scripted
	text string
}

func (s *swallowed) look(ctx context.Context) (dispatchLook, error) {
	s.mu.Lock()
	enters, pasted := 0, false
	for _, write := range s.writes {
		if write == "\r" {
			enters++
		}
		pasted = pasted || write == s.text
	}
	s.mu.Unlock()
	switch {
	case !pasted:
		return at("idle", "claude"), nil
	case enters < 2:
		return typedUnderTurn(s.text), nil
	}
	return at("busy", "claude"), nil
}

func TestDispatchDraftUnderTurn(t *testing.T) {
	ctx := context.Background()

	t.Run("[TC-PDAUTO-572] a text still in the input box is not a prompt the CLI took, whatever its hooks say", func(t *testing.T) {
		target := &swallowed{text: "go on"}
		seen, err := quick().send(ctx, target, "go on", true)
		codeIs(t, err, "ok")
		if !slices.Equal(target.writes, []string{"go on", "\r", "\r"}) || seen.state() != activity.StateBusy {
			t.Fatalf("wrote %q and ended %s", target.writes, seen.state())
		}
	})

	t.Run("[TC-PDAUTO-572] a person's text in the box of a running turn gets nothing typed over it", func(t *testing.T) {
		target := &scripted{looks: []dispatchLook{typedUnderTurn("half a thought")}}
		_, err := quick().send(ctx, target, "go on", true)
		codeIs(t, err, "NOT_READY")
		_, err = quick().keys(ctx, target, []string{"1"}, "", false, "claude")
		codeIs(t, err, "NOT_WAITING")
		if len(target.writes) != 0 {
			t.Fatalf("wrote %q", target.writes)
		}
	})

	t.Run("[TC-PDAUTO-572] the words of a refusal do not go into a person's text in the box, and the answer says so at once", func(t *testing.T) {
		target := &scripted{looks: []dispatchLook{typedUnderTurn("half a thought")}}
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		_, err := quick().answerRefused(ctx, target, dispatchLook{}, "use another file", func(dispatchLook) bool { return false })
		codeIs(t, err, refusedNoWords)
		if _, message := codeOf(err); !strings.Contains(message, "a person's text") || len(target.writes) != 0 {
			t.Fatalf("%s; wrote %q", message, target.writes)
		}
	})

	t.Run("[TC-PDAUTO-572] a stop of a turn that runs under a person's text presses the stop key and nothing else", func(t *testing.T) {
		target := &scripted{looks: []dispatchLook{typedUnderTurn("half a thought"), typedUnderTurn("half a thought"), boxed("half a thought")}}
		seen, err := quick().interrupt(ctx, target, "claude", true)
		codeIs(t, err, "ok")
		if !slices.Equal(target.writes, []string{"key:escape"}) || seen.state() != activity.StateDraft {
			t.Fatalf("wrote %q and ended %s", target.writes, seen.state())
		}
	})
}
