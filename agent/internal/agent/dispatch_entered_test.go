package agent

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// The guards' codes say that nothing was typed, and a caller may send the same again on them.
func TestRefusedAfterAPartWentIn(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	refusing := func(index int, code string) *scripted {
		return &scripted{looks: []dispatchLook{asking("claude", "Which?")}, refuse: map[int]error{index: errors.New(code)}}
	}

	t.Run("[TC-PDAUTO-690] a refusal behind a key that went in does not say that nothing went in", func(t *testing.T) {
		for _, c := range []struct {
			index  int
			code   string
			want   string
			writes []string
		}{
			{0, "SEND_INPUT_CHANGED", "SEND_INPUT_CHANGED", nil},
			{1, "SEND_INPUT_CHANGED", "KEYS_NO_EFFECT", []string{"key:3"}},
			{2, "SEND_INPUT_CHANGED", "KEYS_NO_EFFECT", []string{"key:3", "use the cache"}},
			{2, "SEND_FOREGROUND_CHANGED", "KEYS_NO_EFFECT", []string{"key:3", "use the cache"}},
			{2, "SESSION_CONNECTION_LOST", "KEYS_NO_EFFECT", []string{"key:3", "use the cache"}},
			{2, "SESSION_NOT_FOUND", "SESSION_NOT_FOUND", []string{"key:3", "use the cache"}},
		} {
			target := refusing(c.index, c.code)
			_, err := quick().keysAsked(ctx, target, []string{"3"}, "use the cache", true, "claude", "")
			codeIs(t, err, c.want)
			if !slices.Equal(target.writes, c.writes) {
				t.Errorf("%s at %d: pressed %q", c.code, c.index, target.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-690] a paste alone counts when Enter is refused", func(t *testing.T) {
		target := refusing(1, "SEND_INPUT_CHANGED")
		_, err := quick().keysAsked(ctx, target, nil, "use the cache", true, "claude", "")
		codeIs(t, err, "KEYS_NO_EFFECT")
		if !slices.Equal(target.writes, []string{"use the cache"}) {
			t.Errorf("wrote %q", target.writes)
		}
	})

	t.Run("[TC-PDAUTO-690] neither does one of an answer the AI judged", func(t *testing.T) {
		look := dialogLook("question", "occ-1", recordedDialog(t, "q-dialog"))
		field := dialogLook("question", "occ-1", recordedDialog(t, "x7b-after-digit"))
		for _, c := range []struct{ index int }{{0}, {1}} {
			target := &scripted{looks: []dispatchLook{look, field}, refuse: map[int]error{c.index: errors.New("SEND_INPUT_CHANGED")}}
			_, err := quick().answer(ctx, target, answerOf("own", func(command *protocol.AgentDispatch) { command.Text = "use the cache" }))
			want := "SEND_INPUT_CHANGED"
			if len(target.writes) > 0 {
				want = "ANSWER_STILL_OPEN"
			}
			codeIs(t, err, want)
			if len(target.writes) != c.index {
				t.Errorf("pressed %q", target.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-690] what a caller already takes for half an answer keeps its code", func(t *testing.T) {
		entered := &enteredTarget{some: true}
		for _, code := range []string{"KEYS_NO_EFFECT", "KEYS_TEXT_UNWRITTEN", "SUBMIT_UNCONFIRMED", "PASTE_UNCONFIRMED", "DISPATCH_TIMEOUT", "DISPATCH_FAILED", "REFUSED_NO_WORDS", "PERSON_TYPING"} {
			codeIs(t, entered.half(refuse(code, "x"), "KEYS_TEXT_UNWRITTEN", "KEYS_NO_EFFECT"), code)
		}
		codeIs(t, entered.half(refuse("NOT_WAITING", "x"), "KEYS_TEXT_UNWRITTEN", "KEYS_NO_EFFECT"), "KEYS_TEXT_UNWRITTEN")
		codeIs(t, entered.half(refuse("ASK_CHANGED", "x"), "KEYS_TEXT_UNWRITTEN", "KEYS_NO_EFFECT"), "KEYS_TEXT_UNWRITTEN")
		codeIs(t, entered.half(refuse("NOT_WAITING", "x"), "ASK_CHANGED", "ANSWER_STILL_OPEN"), "ASK_CHANGED")
		codeIs(t, (&enteredTarget{}).half(refuse("NOT_WAITING", "x"), "ASK_CHANGED", "ANSWER_STILL_OPEN"), "NOT_WAITING")
	})
}
