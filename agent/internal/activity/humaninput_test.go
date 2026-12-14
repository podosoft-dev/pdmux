package activity

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHumanInputBy(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}
	claude := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
	table := fakeTable{procs: []Proc{shell, claude}}
	unknown := Screen{Lines: []string{"compacting the conversation"}}
	setup := func(t *testing.T) (*time.Time, *Observer, *HookStore) {
		t.Helper()
		clock := now.Add(10 * time.Second)
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		return &clock, NewObserver(Options{Snapshot: table.snapshot, Hooks: store, Now: func() time.Time { return clock }, TranscriptRoots: []string{}}), store
	}
	prompt := func(t *testing.T, store *HookStore, key, text string, at time.Time) {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{"hook_event_name": "UserPromptSubmit", "prompt": text})
		update, _ := ParseHook("claude", payload)
		if err := store.Apply(key, "claude", update, 600, at.UnixMilli()); err != nil {
			t.Fatal(err)
		}
	}
	target := func(key string, keysAt time.Time) Target {
		at := int64(0)
		if !keysAt.IsZero() {
			at = keysAt.UnixMilli()
		}
		return Target{Key: key, ShellPID: 100, HumanInputAt: at, Screen: func() (Screen, bool) { return unknown, true }}
	}

	t.Run("[TC-PDAGENT-231] a prompt that begins with a tag the CLI is not known to submit says its tag, and nothing else of the prompt", func(t *testing.T) {
		clock, observer, store := setup(t)
		for _, c := range []struct{ prompt, tag string }{
			{"<scheduled-run id=\"7\">\nrelease the lock\n</scheduled-run>", "scheduled-run"},
			{"<relay-next>", "relay-next"},
			{"<relay-v2>", ""},
			{"<x>", "x"},
			{"<Upper>ship it", ""},
			{"<snake_case>", ""},
			{"<" + strings.Repeat("a", 41) + ">", ""},
			{" <space-first>", ""},
			{"ship it <later-tag>", ""},
			{"<a1>", ""},
		} {
			*clock = clock.Add(time.Minute)
			prompt(t, store, "n-g", c.prompt, *clock)
			got := observer.Begin().Observe(target("n-g", time.Time{}))
			if got.HumanInputBy == nil || got.HumanInputBy.Source != HumanPrompt {
				t.Fatalf("%q: %+v", c.prompt, got.HumanInputBy)
			}
			tag := ""
			if got.HumanInputBy.Tag != nil {
				tag = *got.HumanInputBy.Tag
			}
			if tag != c.tag {
				t.Errorf("%q: tag %q, want %q", c.prompt, tag, c.tag)
			}
		}
		// A prompt the CLI is known to submit is no person's: no tag to say.
		*clock = clock.Add(time.Minute)
		before := *observer.Begin().Observe(target("n-g", time.Time{})).HumanInputAt
		prompt(t, store, "n-g", "<task-notification>\n</task-notification>", *clock)
		if got := observer.Begin().Observe(target("n-g", time.Time{})); *got.HumanInputAt != before {
			t.Fatalf("a notice moved the person's input to %d", *got.HumanInputAt)
		}
	})

	t.Run("[TC-PDAGENT-232] the later of a key typed in pdmux and a prompt submitted in the CLI says what it was", func(t *testing.T) {
		clock, observer, store := setup(t)
		*clock = clock.Add(time.Minute)
		keys := clock.Add(-time.Second)
		if got := observer.Begin().Observe(target("n-k", keys)); got.HumanInputBy == nil || got.HumanInputBy.Source != HumanKeys || got.HumanInputBy.Tag != nil || *got.HumanInputAt != keys.Unix() {
			t.Fatalf("keys only: %+v", got.HumanInputBy)
		}
		// Enter on a prompt typed in pdmux: the key comes first, then the hook.
		prompt(t, store, "n-k", "ship it", *clock)
		if got := observer.Begin().Observe(target("n-k", keys)); got.HumanInputBy.Source != HumanPrompt {
			t.Fatalf("a prompt after the key: %+v", got.HumanInputBy)
		}
		if got := observer.Begin().Observe(target("n-k", clock.Add(2*time.Second))); got.HumanInputBy.Source != HumanKeys {
			t.Fatalf("a key after the prompt: %+v", got.HumanInputBy)
		}
		if got := observer.Begin().Observe(target("n-none", time.Time{})); got.HumanInputAt != nil || got.HumanInputBy != nil {
			t.Fatalf("no input: %+v %+v", got.HumanInputAt, got.HumanInputBy)
		}
	})

	t.Run("[TC-PDAGENT-233] the activity frame never carries the prompt's text", func(t *testing.T) {
		clock, observer, store := setup(t)
		*clock = clock.Add(time.Minute)
		text := "<deploy-now> use token sk-test-0042 on prod"
		prompt(t, store, "n-x", text, *clock)
		frame, _ := json.Marshal(observer.Begin().Observe(target("n-x", time.Time{})))
		if !strings.Contains(string(frame), `"humanInputBy":{"source":"prompt","tag":"deploy-now"}`) {
			t.Fatalf("frame %s", frame)
		}
		for _, part := range []string{"sk-test-0042", "prod", "use token"} {
			if strings.Contains(string(frame), part) {
				t.Fatalf("the frame carries %q: %s", part, frame)
			}
		}
	})

	t.Run("[TC-PDAGENT-234] a record an older agent wrote, with only the prompt's time, says a prompt and no more", func(t *testing.T) {
		clock, observer, store := setup(t)
		*clock = clock.Add(time.Minute)
		if err := store.Write("n-o", HookRecord{Adapter: "claude", State: StateBusy, PID: 600, PromptAt: clock.UnixMilli(), At: clock.UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		got := observer.Begin().Observe(target("n-o", time.Time{}))
		if got.HumanInputBy == nil || got.HumanInputBy.Source != HumanPrompt || got.HumanInputBy.Tag != nil || got.HumanInputBy.Origin != nil {
			t.Fatalf("%+v", got.HumanInputBy)
		}
	})
}

func TestHumanInputContract(t *testing.T) {
	t.Run("[TC-PDAGENT-235] humanInputBy is left out with humanInputAt, and its tag and origin when unknown", func(t *testing.T) {
		shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}
		claude := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
		table := fakeTable{procs: []Proc{shell, claude}}
		clock := time.Unix(1_784_000_100, 0)
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		observer := NewObserver(Options{Snapshot: table.snapshot, Hooks: store, Now: func() time.Time { return clock }, TranscriptRoots: []string{}})
		clock = clock.Add(time.Minute)
		frame := func(key string, keysAt int64) string {
			t.Helper()
			screen := func() (Screen, bool) { return Screen{Lines: []string{"compacting the conversation"}}, true }
			data, err := json.Marshal(observer.Begin().Observe(Target{Key: key, ShellPID: 100, HumanInputAt: keysAt, Screen: screen}))
			if err != nil {
				t.Fatal(err)
			}
			return string(data)
		}
		// Nobody typed: neither key is in the frame.
		if got := frame("n-none", 0); strings.Contains(got, "humanInput") {
			t.Fatalf("nothing typed: %s", got)
		}
		// Keys only: the source and nothing else.
		if got := frame("n-keys", clock.UnixMilli()); !strings.Contains(got, `"humanInputBy":{"source":"keys"}`) {
			t.Fatalf("keys: %s", got)
		}
		// A prompt with no tag and no row: the source, and no empty tag or origin.
		payload, _ := json.Marshal(map[string]string{"hook_event_name": "UserPromptSubmit", "prompt": "hi"})
		update, _ := ParseHook("claude", payload)
		if err := store.Apply("n-prompt", "claude", update, 600, clock.UnixMilli()); err != nil {
			t.Fatal(err)
		}
		if got := frame("n-prompt", 0); !strings.Contains(got, `"humanInputBy":{"source":"prompt"}`) || !strings.Contains(got, `"humanInputAt":`) {
			t.Fatalf("a prompt: %s", got)
		}
	})
}
