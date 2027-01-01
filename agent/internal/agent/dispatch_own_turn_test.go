package agent

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// underTurn is a CLI that works, by its screen, with box in its input box.
func underTurn(box string) dispatchLook {
	look := boxed(box)
	busy := *look.activity
	busy.State = activity.StateBusy
	look.activity = &busy
	look.screen.Lines = append([]string{"✻ Brewing… (3s · esc to interrupt)"}, look.screen.Lines...)
	look.screen.CursorY++
	return look
}

func TestDispatchTurnOfItsOwnAfterThePaste(t *testing.T) {
	ctx := context.Background()
	idle, working, drawn := at("idle", "claude"), at("busy", "claude"), underTurn("go on")

	// A command the CLI ran in the background ended, and the CLI wakes by itself: its hook
	// says so before it has drawn the paste.
	t.Run("[TC-PDCOORD-409] a CLI that starts a turn of its own right after the paste still gets its Enter once the text shows", func(t *testing.T) {
		for late := range 4 {
			looks := []dispatchLook{idle}
			for range late {
				looks = append(looks, working)
			}
			target := &scripted{looks: append(looks, drawn, working)}
			_, err := quick().send(ctx, target, "go on", true)
			codeIs(t, err, "ok")
			if !slices.Equal(target.writes, []string{"go on", "\r"}) {
				t.Fatalf("%d looks before the text showed: wrote %q", late, target.writes)
			}
		}
	})

	t.Run("[TC-PDCOORD-409] an Enter dropped under that turn is pressed once more, and then the sentence is said to stand there", func(t *testing.T) {
		once := &scripted{looks: []dispatchLook{idle, drawn}}
		_, err := quick().send(ctx, once, "go on", true)
		codeIs(t, err, "SUBMIT_UNCONFIRMED")
		if !slices.Equal(once.writes, []string{"go on", "\r", "\r"}) {
			t.Fatalf("wrote %q", once.writes)
		}
	})

	// The same box as the CLI shows it in a turn, in one of which only its hooks tell yet, and idle.
	for name, shown := range map[string]func(string) dispatchLook{"under that turn": underTurn, "before that turn is drawn": typedUnderTurn, "of an idle CLI": boxed} {
		t.Run("[TC-PDCOORD-409] a box "+name+" with one character more is a person's too, and gets no Enter", func(t *testing.T) {
			for _, box := range []string{"go on!", "ngo on", "go o", "half a thought", "go on and delete it", "[Pasted text #1 +40 lines]"} {
				target := &scripted{looks: []dispatchLook{idle, working, shown(box)}}
				_, err := quick().send(ctx, target, "go on", true)
				codeIs(t, err, "PASTE_UNCONFIRMED")
				if !slices.Equal(target.writes, []string{"go on"}) {
					t.Fatalf("%q in the box: wrote %q", box, target.writes)
				}
			}
			// What a folded paste holds cannot be seen: an idle CLI shows the one that was sent, and a turn
			// leaves no doubt open.
			folded := &scripted{looks: []dispatchLook{idle, shown("[Pasted text #1 +3 lines]"), working}}
			_, err := quick().send(ctx, folded, "one\ntwo\nthree", true)
			codeIs(t, err, map[bool]string{true: "ok", false: "PASTE_UNCONFIRMED"}[shown("").state() == activity.StateDraft])
			target := &scripted{looks: []dispatchLook{idle, working, shown("go on"), working}}
			_, err = quick().send(ctx, target, "go on", true)
			codeIs(t, err, "ok")
		})
	}

	t.Run("[TC-PDCOORD-409] a turn with another text in the box after the Enter does not say that the CLI took the prompt", func(t *testing.T) {
		for _, after := range []dispatchLook{underTurn("rm the"), typedUnderTurn("rm the"), underTurn("go on!")} {
			target := &scripted{looks: []dispatchLook{idle, drawn, after}}
			_, err := quick().send(ctx, target, "go on", true)
			codeIs(t, err, "SUBMIT_UNCONFIRMED")
			if !slices.Equal(target.writes, []string{"go on", "\r"}) {
				t.Fatalf("wrote %q", target.writes)
			}
		}
	})

	t.Run("[TC-PDCOORD-409] what came into the box or over it in the pause before Enter keeps the Enter away", func(t *testing.T) {
		slow := quick()
		for i := range slow.profiles {
			if slow.profiles[i].Launch != nil {
				slow.profiles[i].Launch.EnterDelay = time.Millisecond
			}
		}
		for _, first := range []dispatchLook{drawn, boxed("go on")} {
			for name, c := range map[string]struct {
				then dispatchLook
				code string
			}{
				"a question":     {at("waiting", "claude"), "PASTE_UNCONFIRMED"},
				"another text":   {underTurn("half a thought"), "PASTE_UNCONFIRMED"},
				"more behind it": {underTurn("go on!"), "PASTE_UNCONFIRMED"},
				"a turn alone":   {drawn, "ok"},
			} {
				target := &scripted{looks: []dispatchLook{idle, first, c.then, c.then, working}}
				if c.code != "ok" {
					target.looks = target.looks[:3]
				}
				_, err := slow.send(ctx, target, "go on", true)
				codeIs(t, err, c.code)
				if c.code != "ok" && !slices.Equal(target.writes, []string{"go on"}) {
					t.Errorf("%s: wrote %q", name, target.writes)
				}
			}
		}
	})

	t.Run("[TC-PDCOORD-409] a text that never shows under that turn gets no Enter, and a question gets none at all", func(t *testing.T) {
		never := &scripted{looks: []dispatchLook{idle, working}}
		_, err := quick().send(ctx, never, "go on", true)
		codeIs(t, err, "PASTE_UNCONFIRMED")
		asks := &scripted{looks: []dispatchLook{idle, working, at("waiting", "claude"), drawn}}
		_, err = quick().send(ctx, asks, "go on", true)
		codeIs(t, err, "PASTE_UNCONFIRMED")
		for _, target := range []*scripted{never, asks} {
			if !slices.Equal(target.writes, []string{"go on"}) {
				t.Fatalf("wrote %q", target.writes)
			}
		}
	})

	t.Run("[TC-PDCOORD-409] a CLI that works before the paste gets nothing typed", func(t *testing.T) {
		target := &scripted{looks: []dispatchLook{working}}
		_, err := quick().send(ctx, target, "go on", true)
		codeIs(t, err, "NOT_READY")
		if len(target.writes) != 0 {
			t.Fatalf("wrote %q", target.writes)
		}
	})
}
