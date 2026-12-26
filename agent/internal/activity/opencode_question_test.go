package activity

import (
	"path/filepath"
	"testing"
	"time"
)

func TestOpencodeQuestion(t *testing.T) {
	t.Run("[TC-PDCOORD-356] opencode's question is reported with its choices until it is answered, also while a person writes an answer of their own", func(t *testing.T) {
		clock := time.Unix(1_784_000_000, 0)
		shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}
		table := fakeTable{procs: []Proc{shell, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "opencode"}}}
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		observer := NewObserver(Options{Snapshot: table.snapshot, Hooks: store, Now: func() time.Time { return clock }, TranscriptRoots: []string{}})
		typed := loadScreen(t, "oc-question-typed")
		// The dialog as it opens is neither rule's screen; with text in it, it reads like a draft.
		screen := Screen{}
		target := Target{Key: "n-oc", ShellPID: 100, Screen: func() (Screen, bool) { return screen, true }}
		tell := func(payload string) {
			t.Helper()
			clock = clock.Add(time.Second)
			update, ok := ParseHook("opencode", []byte(payload))
			if !ok {
				t.Fatalf("not taken: %s", payload)
			}
			if err := store.Apply("n-oc", "opencode", update, 600, clock.UnixMilli()); err != nil {
				t.Fatal(err)
			}
		}
		tell(`{"event":"question.asked","state":"waiting","id":"que_1","questions":[
			{"question":"Which one?","header":"Pick","options":[{"label":"Red","description":"the warm one"},{"label":"Blue","description":""}]},
			{"question":"Which sizes?","header":"Sizes","multiple":true,"options":[{"label":"S","description":""}]}]}`)
		id := ""
		for name, shown := range map[string]Screen{"open": {Lines: []string{"  ┃  esc dismiss"}}, "typed": typed} {
			screen = shown
			got := observer.Begin().Observe(target)
			if got.State != StateWaiting || got.Ask == nil || got.Ask.Kind != AskQuestion || got.Ask.Text != "Which one?" || len(got.Ask.Questions) != 2 || got.Ask.ID == nil {
				t.Fatalf("%s: %+v", name, got)
			}
			first, second := got.Ask.Questions[0], got.Ask.Questions[1]
			if len(first.Options) != 2 || *first.Options[0].Description != "the warm one" || first.Multi != nil || second.Multi == nil || !*second.Multi {
				t.Errorf("%s: %+v", name, got.Ask.Questions)
			}
			id = *got.Ask.ID
		}
		// A message of the conversation does not take the question away.
		tell(`{"event":"conversation.message","state":"waiting","primary":true,"session_id":"ses_1","role":"user","text":"x"}`)
		if got := observer.Begin().Observe(target); got.State != StateWaiting || got.Ask == nil || *got.Ask.ID != id {
			t.Errorf("after a message: %+v", got)
		}
		tell(`{"event":"question.replied","state":"busy"}`)
		screen = Screen{}
		if got := observer.Begin().Observe(target); got.State != StateBusy || got.Ask != nil {
			t.Errorf("answered: %+v", got)
		}
		// Without a question the text in the box is a draft, whatever the hooks said.
		screen = typed
		tell(`{"event":"permission.asked","state":"waiting"}`)
		if got := observer.Begin().Observe(target); got.State != StateDraft {
			t.Errorf("no question: %+v", got)
		}
	})
}
