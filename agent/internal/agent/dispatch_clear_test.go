package agent

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestFreshRow(t *testing.T) {
	row := func(text string, x int) activity.Screen {
		return activity.Screen{Lines: []string{"before", text}, CursorX: x, CursorY: 1}
	}
	for _, c := range []struct {
		name       string
		old, now   string
		oldX, nowX int
		fresh      bool
	}{
		{name: "a prompt whose text is gone", old: "me:~$ rm -rf x", oldX: 14, now: "me:~$", nowX: 6, fresh: true},
		{name: "an empty line again", old: "$", oldX: 2, now: "$", nowX: 2, fresh: true},
		{name: "a clock that went on", old: "12:04:59 $ rm x", oldX: 15, now: "12:05:00 $", nowX: 11, fresh: true},
		{name: "a prompt at the right as well", old: "% rm -rf x          12:04", oldX: 10, now: "% " + "                  12:05", nowX: 2, fresh: true},
		{name: "the key drawn and no new prompt yet", old: "$ rm -rf x", oldX: 10, now: "$ rm -rf x^C", nowX: 12},
		{name: "the line behind a history search", old: "(reverse-i-search)`rm': rm -rf x", oldX: 20, now: "$ rm -rf x", nowX: 10},
		{name: "another text at the same prompt", old: "$ rm", oldX: 4, now: "$ rm -rf x", nowX: 10},
		{name: "the rest of a text right of the cursor", old: "$ rm -rf x", oldX: 2, now: "$ ls -la y", nowX: 2},
	} {
		t.Run("[TC-PDAUTO-544] "+c.name, func(t *testing.T) {
			if got := freshRow(row(c.old, c.oldX), row(c.now, c.nowX)); got != c.fresh {
				t.Errorf("fresh %v, want %v", got, c.fresh)
			}
		})
	}
}

// refusingShell is a session whose shell never shows a fresh line.
type refusingShell struct{ scripted }

func (*refusingShell) clear(context.Context) (dispatchLook, error) {
	return at("shell", ""), refuse("NOT_SHELL", "The shell's line could not be cleared")
}

func TestStartNeedsAFreshLine(t *testing.T) {
	t.Run("[TC-PDAUTO-544] a start whose shell shows no fresh line writes nothing and says why", func(t *testing.T) {
		session := &refusingShell{scripted{looks: []dispatchLook{at("shell", ""), at("idle", "claude")}}}
		_, err := quick().start(context.Background(), session, "claude", "", "", "default", "", startConsent{})
		if err == nil {
			t.Fatalf("it started, and wrote %q", session.writes)
		}
		if code, message := codeOf(err); code != "NOT_SHELL" || message == "" || len(session.writes) != 0 {
			t.Fatalf("%s %q, wrote %q", code, message, session.writes)
		}
	})

	t.Run("[TC-PDAUTO-544] output since the line was cleared has it cleared again before the command goes in", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{at("shell", ""), at("idle", "claude")}, refuse: map[int]error{0: errors.New("SEND_OUTPUT_CHANGED")}}
		if _, err := quick().start(context.Background(), session, "claude", "", "", "default", "", startConsent{}); err != nil {
			t.Fatal(err)
		}
		if want := []string{"claude --permission-mode default", "\r"}; !slices.Equal(session.writes, want) {
			t.Fatalf("wrote %q, want %q", session.writes, want)
		}
	})

	t.Run("[TC-PDAUTO-544] the hello says that a start clears the line, and nothing where dispatch is off", func(t *testing.T) {
		for _, off := range []bool{false, true} {
			h := start(t, func(o *Options) {
				o.Activity, o.DispatchOff = activity.NewObserver(activity.Options{}), off
			})
			var hello *protocol.HelloFrame
			waitUntil(t, "the hello", func() bool {
				if frames := framesOf[*protocol.HelloFrame](h); len(frames) > 0 {
					hello = frames[0]
				}
				return hello != nil
			})
			if got := hello.Hello.Terminal.StartClearsLine; off != (got == nil) || got != nil && !*got {
				t.Errorf("dispatch off %v: startClearsLine %v", off, got)
			}
		}
	})
}
