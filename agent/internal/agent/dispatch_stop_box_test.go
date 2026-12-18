package agent

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// boxed is Claude Code 2.1.351 idle with box in its input box (the screen of
// 2026-12-17 09:51:42.815, where the stop key put the run's prompt back).
func boxed(box string) dispatchLook {
	rule := strings.Repeat("─", 120)
	look := at("draft", "claude")
	look.key = refusedKey
	look.screen = activity.Screen{Lines: []string{" ▐▛███▛█   Claude Code v2.1.351", rule, "❯ " + box, rule, "  ⏸ manual mode on"}, CursorX: 2 + len(box), CursorY: 2}
	return look
}

func TestInterruptDraftIsLastSent(t *testing.T) {
	ctx := context.Background()
	const sent = "LAB:race-claude DLY=0.6"
	// sentThen sends the prompt through a dispatch, then presses the stop key on a
	// turn that leaves after in the input box.
	sentThen := func(t *testing.T, after dispatchLook) dispatchLook {
		t.Helper()
		d := quick()
		d.observer = activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})
		idle := at("idle", "claude")
		idle.key = refusedKey
		_, err := d.send(ctx, &scripted{looks: []dispatchLook{idle, idle, boxed(sent), at("busy", "claude")}}, sent, true)
		codeIs(t, err, "ok")
		busy := at("busy", "claude")
		busy.key = refusedKey
		seen, err := d.interrupt(ctx, &scripted{looks: []dispatchLook{busy, after}}, "claude", true)
		codeIs(t, err, "ok")
		return seen
	}

	t.Run("[TC-PDAUTO-301] the box after the key holds the prompt the agent sent: it says so", func(t *testing.T) {
		seen := sentThen(t, boxed(sent))
		if same := seen.activity.DraftIsLastSent; same == nil || !*same {
			t.Fatalf("draftIsLastSent %v", same)
		}
	})

	t.Run("[TC-PDAUTO-301] one character more in the box: it says it is not", func(t *testing.T) {
		seen := sentThen(t, boxed(sent+"9"))
		if same := seen.activity.DraftIsLastSent; same == nil || *same {
			t.Fatalf("draftIsLastSent %v", same)
		}
	})

	t.Run("[TC-PDAUTO-301] no text sent here, or an idle box: nothing is said", func(t *testing.T) {
		d := quick()
		d.observer = activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})
		busy := at("busy", "claude")
		busy.key = refusedKey
		seen, err := d.interrupt(ctx, &scripted{looks: []dispatchLook{busy, boxed(sent)}}, "claude", true)
		codeIs(t, err, "ok")
		if seen.activity.DraftIsLastSent != nil {
			t.Fatal("said something of a text it never sent")
		}
		idle := at("idle", "claude")
		idle.key = refusedKey
		if seen := sentThen(t, idle); seen.activity.DraftIsLastSent != nil {
			t.Fatal("said something of an empty box")
		}
	})
}
