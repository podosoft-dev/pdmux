package agent

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// recordedDialog reads a dialog recorded from Claude Code 2.1.347.
func recordedDialog(t *testing.T, name string) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "activity", "testdata", "screens", "cl347-answer-"+name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
}

// dialogLook is a waiting look whose ask is the occurrence id, showing lines.
func dialogLook(kind, id string, lines []string) dispatchLook {
	look := at("waiting", "claude")
	ask := protocol.NewMuxAsk()
	ask.Kind, ask.Text, ask.ID = kind, "./test.sh", &id
	if kind == "permission" {
		tool := "Bash"
		ask.Tool = &tool
	}
	if kind == "question" {
		ask.Questions = []protocol.MuxAskQuestion{{Text: "Which name should the new function use: sum_all or total?", Options: []protocol.MuxAskOption{{Label: "sum_all"}, {Label: "total"}}}}
	}
	look.activity.Ask = &ask
	look.screen.Lines = lines
	return look
}

func answerOf(act string, set func(*protocol.AgentDispatch)) protocol.AgentDispatch {
	id := "occ-1"
	command := protocol.AgentDispatch{Action: "keys", AskID: &id, Answer: &protocol.DispatchAnswer{Act: act}}
	if set != nil {
		set(&command)
	}
	return command
}

func TestAskID(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	open := func(id string) dispatchLook { return dialogLook("question", id, nil) }

	t.Run("[TC-PDAGENT-362] the open occurrence is answered", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{open("A"), open("A"), at("busy", "claude")}}
		_, err := quick().keysAsked(ctx, session, []string{"1"}, "", true, "claude", "A")
		codeIs(t, err, "ok")
		if strings.Join(session.writes, "|") != "key:1" {
			t.Fatalf("writes %q", session.writes)
		}
	})

	t.Run("[TC-PDAGENT-362] the same question asked again is another occurrence: nothing is pressed", func(t *testing.T) {
		// Equal content, a new id: only the id tells them apart.
		again := &scripted{looks: []dispatchLook{open("B")}}
		_, err := quick().keysAsked(ctx, again, []string{"1"}, "text", true, "claude", "A")
		codeIs(t, err, "ASK_CHANGED")
		bare := &scripted{looks: []dispatchLook{at("waiting", "claude")}}
		_, err2 := quick().keysAsked(ctx, bare, []string{"1"}, "", true, "claude", "A")
		codeIs(t, err2, "ASK_CHANGED")
		if len(again.writes)+len(bare.writes) != 0 {
			t.Fatalf("pressed %q %q", again.writes, bare.writes)
		}
	})

	t.Run("[TC-PDAGENT-362] text is not typed into the next occurrence", func(t *testing.T) {
		moved := &scripted{looks: []dispatchLook{open("A"), open("A"), open("B"), open("B")}}
		_, err := quick().keysAsked(ctx, moved, []string{"down"}, "use the cache", true, "claude", "A")
		if err == nil {
			t.Fatal("text went into another occurrence")
		}
		if strings.Join(moved.writes, "|") != "key:down" {
			t.Fatalf("writes %q", moved.writes)
		}
	})
}

func TestAnswerRows(t *testing.T) {
	answers := quick().answersOf("claude")
	if answers == nil || answers.ReadOn != "2.1.353" {
		t.Fatalf("the claude profile has no answer words: %+v", answers)
	}
	aim := func(t *testing.T, kind, screen string, answer protocol.DispatchAnswer) (answerTarget, error) {
		t.Helper()
		rows, ok := readRows(recordedDialog(t, screen), answers.Cursor)
		if !ok {
			t.Fatalf("%s: no dialog read", screen)
		}
		return answerRow(answer, dialogLook(kind, "occ-1", nil).activity.Ask, rows, answers)
	}
	label := func(text string) *string { return &text }
	approve := func(kind string) protocol.DispatchAnswer {
		return protocol.DispatchAnswer{Act: "approve", Approve: &kind}
	}

	t.Run("[TC-PDAGENT-365] rows are found by their words on the recorded dialogs", func(t *testing.T) {
		cases := []struct {
			kind, screen string
			answer       protocol.DispatchAnswer
			key          string
			field        bool
		}{
			{"permission", "x1-dialog", protocol.DispatchAnswer{Act: "allow"}, "1", false},
			{"permission", "x1-dialog", protocol.DispatchAnswer{Act: "refuse"}, "escape", false},
			{"permission", "x4-dialog", protocol.DispatchAnswer{Act: "allow"}, "1", false},
			{"permission", "x5-dialog", protocol.DispatchAnswer{Act: "allow"}, "1", false},
			{"question", "q-dialog", protocol.DispatchAnswer{Act: "choose", Label: label("total")}, "2", false},
			{"question", "q-dialog", protocol.DispatchAnswer{Act: "own"}, "3", true},
			{"plan", "x8-dialog", approve("manual"), "2", false},
			{"plan", "x8-dialog", approve("auto"), "1", false},
			{"plan", "x8-dialog", protocol.DispatchAnswer{Act: "revise"}, "3", true},
		}
		for _, c := range cases {
			got, err := aim(t, c.kind, c.screen, c.answer)
			if err != nil || got.key != c.key || got.field != c.field {
				t.Fatalf("%s %s: %+v %v, want key %s field %v", c.screen, c.answer.Act, got, err, c.key, c.field)
			}
		}
	})

	t.Run("[TC-PDAGENT-365] what is not recognised is not pressed", func(t *testing.T) {
		for _, c := range []struct {
			kind, screen string
			answer       protocol.DispatchAnswer
		}{
			{"plan", "x8-dialog", approve("bypass")},      // its rows were never read
			{"plan", "x8-dialog", approve("acceptEdits")}, // the same
			{"question", "q-dialog", protocol.DispatchAnswer{Act: "choose", Label: label("Type something else")}},
			{"question", "q-dialog", protocol.DispatchAnswer{Act: "choose", Label: label("sum")}},
			{"question", "x1-dialog", protocol.DispatchAnswer{Act: "own"}}, // a permission's rows for a question
			{"permission", "q-dialog", protocol.DispatchAnswer{Act: "allow"}},
		} {
			if got, err := aim(t, c.kind, c.screen, c.answer); err == nil {
				t.Fatalf("%s %s %+v pressed %+v", c.screen, c.answer.Act, c.answer, got)
			}
		}
		lines := recordedDialog(t, "x8-dialog")
		for i, line := range lines {
			lines[i] = strings.Replace(line, "2. Yes, manually approve edits", "2. Yes, and auto-accept edits", 1)
		}
		rows, _ := readRows(lines, answers.Cursor)
		if _, err := answerRow(approve("auto"), dialogLook("plan", "x", nil).activity.Ask, rows, answers); err == nil {
			t.Fatal("a plan dialog with an unknown row was answered")
		}
	})

	t.Run("[TC-PDAGENT-365] the cursor is read where it is", func(t *testing.T) {
		for screen, want := range map[string]int{"x1-dialog": 0, "e1-bash-after-down": 1, "q-after-down": 1, "x7b-after-digit": 2, "x8-dialog": 0} {
			rows, ok := readRows(recordedDialog(t, screen), answers.Cursor)
			if !ok || rows.cursor != want {
				t.Fatalf("%s: cursor %d ok %v, want %d", screen, rows.cursor, ok, want)
			}
		}
	})
}

func TestDispatchAnswer(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	bash := func(t *testing.T, screen string) dispatchLook {
		return dialogLook("permission", "occ-1", recordedDialog(t, screen))
	}

	t.Run("[TC-PDAGENT-366] allow presses the digit 1 only with the cursor on row 1", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{bash(t, "x1-dialog"), at("busy", "claude")}}
		_, err := quick().run(ctx, session, answerOf("allow", nil))
		codeIs(t, err, "ok")
		if strings.Join(session.writes, "|") != "key:1" {
			t.Fatalf("writes %q", session.writes)
		}
		moved := &scripted{looks: []dispatchLook{bash(t, "e1-bash-after-down")}}
		_, err = quick().run(ctx, moved, answerOf("allow", nil))
		codeIs(t, err, "ANSWER_CURSOR")
		if len(moved.writes) != 0 {
			t.Fatalf("pressed %q with the cursor on the rule's field", moved.writes)
		}
	})

	t.Run("[TC-PDAGENT-366] a dialog still open after the key gets nothing more", func(t *testing.T) {
		stuck := &scripted{looks: []dispatchLook{bash(t, "x1-dialog")}}
		short, stop := context.WithTimeout(ctx, 50*time.Millisecond)
		defer stop()
		_, err := quick().run(short, stuck, answerOf("allow", nil))
		codeIs(t, err, "ANSWER_STILL_OPEN")
		if strings.Join(stuck.writes, "|") != "key:1" {
			t.Fatalf("writes %q", stuck.writes)
		}
	})

	t.Run("[TC-PDAGENT-366] auto mode, a person typing, another occurrence: nothing is pressed", func(t *testing.T) {
		auto := bash(t, "x1-dialog")
		mode := "auto"
		auto.activity.Ask.Mode = &mode
		typing := dialogLook("question", "occ-1", recordedDialog(t, "x7-after-digit1"))
		other := dialogLook("permission", "occ-2", recordedDialog(t, "x1-dialog"))
		for code, look := range map[string]dispatchLook{"ANSWER_AUTO": auto, "PERSON_TYPING": typing, "ASK_CHANGED": other} {
			session := &scripted{looks: []dispatchLook{look}}
			act := "allow"
			if code == "PERSON_TYPING" {
				act = "own"
			}
			_, err := quick().run(ctx, session, answerOf(act, func(c *protocol.AgentDispatch) { c.Text = "x" }))
			if code != "PERSON_TYPING" {
				_, err = quick().run(ctx, session, answerOf(act, nil))
			}
			codeIs(t, err, code)
			if len(session.writes) != 0 {
				t.Fatalf("%s: pressed %q", code, session.writes)
			}
		}
	})

	t.Run("[TC-PDAGENT-366] a refusal is Escape, then one line behind the lead once the box is idle", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{bash(t, "x1-dialog"), at("busy", "claude"), at("idle", "claude"), at("idle", "claude"), at("busy", "claude")}}
		_, _ = quick().run(ctx, session, answerOf("refuse", func(c *protocol.AgentDispatch) { c.Text = "!touch x\n/help \x1b[2J" }))
		if len(session.writes) < 2 || session.writes[0] != "key:escape" {
			t.Fatalf("writes %q", session.writes)
		}
		if session.writes[1] != answerLead+"!touch x /help [2J" {
			t.Fatalf("typed %q", session.writes[1])
		}
		draft := &scripted{looks: []dispatchLook{bash(t, "x1-dialog"), at("draft", "claude")}}
		_, err := quick().run(ctx, draft, answerOf("refuse", func(c *protocol.AgentDispatch) { c.Text = "no" }))
		codeIs(t, err, refusedNoWords)
		if strings.Join(draft.writes, "|") != "key:escape" {
			t.Fatalf("writes %q", draft.writes)
		}
	})
}
