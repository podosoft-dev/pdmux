package activity

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Rows of the kinds measured in Claude Code 2.1.346 transcripts on 2026-12-14,
// with ids shortened, paths and the message bodies cut down. Every field the
// reader looks at is as the CLI wrote it.
const (
	rowTypedPrompt   = `{"parentUuid":"u0","isSidechain":false,"promptId":"p-typed","type":"user","message":{"role":"user","content":"reply with the single word ok"},"uuid":"u1","timestamp":"2026-12-14T10:55:32.720Z","permissionMode":"auto","promptSource":"typed","turnOrigin":"human","origin":{"kind":"human"},"turnPromptId":"p-typed","userType":"external","entrypoint":"cli","version":"2.1.346"}`
	rowToolResult    = `{"parentUuid":"u2","isSidechain":false,"promptId":"p-typed","type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_0","type":"tool_result","content":"ok"}]},"uuid":"u3","toolUseResult":{"stdout":"ok"},"userType":"external","entrypoint":"cli","version":"2.1.346"}`
	rowNotice        = `{"promptId":"p-notice","type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>b0</task-id>\n</task-notification>"},"promptSource":"system","turnOrigin":"task_notification","origin":{"kind":"task-notification","producer":"session-task"},"turnPromptId":"p-notice","rowSource":"queue","sentAtMs":1797243306617,"version":"2.1.346"}`
	rowWakeup        = `{"promptId":"p-wake","type":"user","message":{"role":"user","content":"reply with the single word woke"},"isMeta":true,"promptSource":"system","turnOrigin":"scheduled","turnPromptId":"p-wake","scheduledTaskId":"s0","wakeupSource":"ScheduleWakeup","version":"2.1.346"}`
	rowPeerCompanion = `{"promptId":"p-peer","type":"user","message":{"role":"user","content":"Another Claude session sent a message:"},"isMeta":true,"turnCompanion":true,"version":"2.1.346"}`
	rowPeer          = `{"promptId":"p-peer","type":"user","message":{"role":"user","content":"<cross-session-message from=\"uds:/tmp/cc-socks/1.sock\">\nping\n</cross-session-message>"},"promptSource":"system","turnOrigin":"peer","origin":{"kind":"peer","from":"uds:/tmp/cc-socks/1.sock"},"turnPromptId":"p-peer","version":"2.1.346"}`
)

// transcriptAt writes rows as a transcript under a projects folder, the root
// the reader is given, and returns the file and the root.
func transcriptAt(t *testing.T, rows ...string) (path string, roots []string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), ".claude", "projects")
	path = filepath.Join(root, "-work-proj", "s0.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	writeRows(t, path, rows...)
	return path, []string{root}
}

func writeRows(t *testing.T, path string, rows ...string) {
	t.Helper()
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	for _, row := range rows {
		if _, err := file.WriteString(row + "\n"); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPromptRows(t *testing.T) {
	t.Run("[TC-PDAGENT-221] the prompt's own row says who submitted it; a tool result of the same prompt is not that row", func(t *testing.T) {
		filler := `{"type":"assistant","message":{"content":"` + strings.Repeat("x", 300) + `"}}`
		rows := []string{rowTypedPrompt, rowNotice, rowWakeup, rowPeerCompanion, rowPeer}
		for range 400 {
			rows = append(rows, filler)
		}
		rows = append(rows, rowToolResult)
		path, roots := transcriptAt(t, rows...)
		for _, want := range []struct{ id, origin string }{{"p-notice", rowSystem}, {"p-wake", rowSystem}, {"p-peer", rowSystem}} {
			// These lie further back than the tail: written early, then 120 KB of turn.
			if _, found, ok := readPromptRow(path, want.id, roots); found || !ok {
				t.Fatalf("%s: found %v ok %v; a row before the last 64 KiB is not read", want.id, found, ok)
			}
		}
		path, roots = transcriptAt(t, rowNotice, rowWakeup, rowPeerCompanion, rowPeer, rowTypedPrompt, rowToolResult)
		for _, want := range []struct{ id, origin string }{{"p-typed", rowTyped}, {"p-notice", rowSystem}, {"p-wake", rowSystem}, {"p-peer", rowSystem}} {
			origin, found, ok := readPromptRow(path, want.id, roots)
			if !ok || !found || origin != want.origin {
				t.Errorf("%s: origin %q found %v ok %v, want %q", want.id, origin, found, ok, want.origin)
			}
		}
		if _, found, ok := readPromptRow(path, "p-other", roots); found || !ok {
			t.Fatalf("a prompt with no row: found %v ok %v", found, ok)
		}
		// Only the tool result names the prompt: that is not its row.
		path, roots = transcriptAt(t, rowToolResult)
		if _, found, _ := readPromptRow(path, "p-typed", roots); found {
			t.Fatal("a tool result was read as the prompt's row")
		}
	})

	t.Run("[TC-PDAGENT-222] a record cannot point the agent at a file outside the CLI's transcripts", func(t *testing.T) {
		path, roots := transcriptAt(t, rowWakeup)
		outside := filepath.Join(t.TempDir(), "s1.jsonl")
		writeRows(t, outside, rowWakeup)
		link := filepath.Join(filepath.Dir(path), "s2.jsonl")
		if err := os.Symlink(outside, link); err != nil {
			t.Fatal(err)
		}
		other := filepath.Join(filepath.Dir(path), "s3.txt")
		writeRows(t, other, rowWakeup)
		folder := filepath.Join(filepath.Dir(path), "s4.jsonl")
		if err := os.Mkdir(folder, 0o700); err != nil {
			t.Fatal(err)
		}
		for name, refused := range map[string]string{
			"a file outside":                    outside,
			"a link out of the folder":          link,
			"not a transcript":                  other,
			"a folder":                          folder,
			"relative":                          filepath.Join("projects", "-work-proj", "s0.jsonl"),
			"climbing out":                      filepath.Join(roots[0], "..", "..", filepath.Base(outside)),
			"the folder itself, named as jsonl": roots[0] + ".jsonl",
		} {
			if _, found, ok := readPromptRow(refused, "p-wake", roots); found || ok {
				t.Errorf("%s: found %v ok %v, want refused", name, found, ok)
			}
		}
		if _, found, ok := readPromptRow(path, "p-wake", nil); found || ok {
			t.Error("with no roots a transcript was read")
		}
		if origin, found, ok := readPromptRow(path, "p-wake", roots); !ok || !found || origin != rowSystem {
			t.Fatalf("the transcript itself: %q %v %v", origin, found, ok)
		}
	})
}

func TestPromptRowReads(t *testing.T) {
	t.Run("[TC-PDAGENT-277] a tail that begins exactly at a line keeps that line", func(t *testing.T) {
		filler := `{"type":"assistant","message":{"content":"` + strings.Repeat("x", 200) + `"}}`
		// After the prompt's row, lines that fill the tail but for the row itself.
		line := func(size int) string { // a row of size bytes with its newline
			return `{"type":"assistant","x":"` + strings.Repeat("y", size-1-len(`{"type":"assistant","x":""}`)) + `"}`
		}
		rest := transcriptTail - (len(rowTypedPrompt) + 1)
		var after []string
		for ; rest >= 2000; rest -= 1000 {
			after = append(after, line(1000))
		}
		after = append(after, line(rest))
		rows := append([]string{filler, filler, rowTypedPrompt}, after...)
		path, roots := transcriptAt(t, rows...)
		info, _ := os.Stat(path)
		data, _ := os.ReadFile(path)
		if offset := info.Size() - transcriptTail; offset <= 0 || data[offset-1] != '\n' || !strings.HasPrefix(string(data[offset:]), rowTypedPrompt) {
			t.Fatalf("the tail does not begin at the row (size %d)", info.Size())
		}
		if origin, found, ok := readPromptRow(path, "p-typed", roots); !ok || !found || origin != rowTyped {
			t.Fatalf("the row the tail begins with: %q %v %v", origin, found, ok)
		}
		// One byte more, and the row is cut short: it is not read.
		writeRows(t, path, "")
		if _, found, ok := readPromptRow(path, "p-typed", roots); found || !ok {
			t.Fatalf("a row cut short was read: found %v ok %v", found, ok)
		}
	})

	t.Run("[TC-PDAGENT-278] of the rows that share a prompt's id, its own decides, and the first of two", func(t *testing.T) {
		systemAgain := strings.Replace(rowTypedPrompt, `"promptSource":"typed"`, `"promptSource":"system"`, 1)
		listed := strings.Replace(systemAgain, `"content":"reply with the single word ok"`, `"content":[{"type":"text","text":"ok"}]`, 1)
		result := strings.Replace(systemAgain, `"uuid":"u1"`, `"uuid":"u9","toolUseResult":{"stdout":"ok"}`, 1)
		assistant := strings.Replace(systemAgain, `"type":"user"`, `"type":"assistant"`, 1)
		for name, c := range map[string]struct {
			rows []string
			want string
		}{
			"typed, then system":                      {[]string{rowTypedPrompt, systemAgain}, rowTyped},
			"system, then typed":                      {[]string{systemAgain, rowTypedPrompt}, rowSystem},
			"content not text, then typed":            {[]string{listed, rowTypedPrompt}, rowTyped},
			"a tool result with a source, then typed": {[]string{result, rowTypedPrompt}, rowTyped},
			"the assistant's, then typed":             {[]string{assistant, rowTypedPrompt}, rowTyped},
			"a meta row, then typed":                  {[]string{strings.ReplaceAll(rowPeerCompanion, "p-peer", "p-typed"), rowTypedPrompt}, rowTyped},
		} {
			path, roots := transcriptAt(t, c.rows...)
			if origin, found, ok := readPromptRow(path, "p-typed", roots); !ok || !found || origin != c.want {
				t.Errorf("%s: %q %v %v, want %q", name, origin, found, ok, c.want)
			}
		}
	})

	t.Run("[TC-PDAGENT-279] one deadline covers the whole read, and a read still out is not joined by another", func(t *testing.T) {
		path, roots := transcriptAt(t, rowTypedPrompt)
		release := make(chan struct{})
		var mu sync.Mutex
		calls := 0
		reader := newTranscriptReader()
		reader.step = func(step, _ string) {
			if step != "resolving" {
				return
			}
			mu.Lock()
			calls++
			first := calls == 1
			mu.Unlock()
			if first {
				<-release // a home that does not answer
			}
		}
		began := time.Now()
		if _, found, ok := reader.read(path, "p-typed", roots); found || ok {
			t.Fatalf("a read that hung: found %v ok %v", found, ok)
		}
		if took := time.Since(began); took > rowReadLimit+150*time.Millisecond {
			t.Fatalf("a hung read held the pass %v", took)
		}
		began = time.Now()
		if _, found, ok := reader.read(path, "p-typed", roots); found || !ok {
			t.Fatalf("while one is out: found %v ok %v, want not yet", found, ok)
		}
		if took := time.Since(began); took > 50*time.Millisecond {
			t.Fatalf("while one is out, a read took %v", took)
		}
		mu.Lock()
		if calls != 1 {
			t.Fatalf("%d reads ran at once", calls)
		}
		mu.Unlock()
		close(release)
		// Reads one after another each read: the one before is not "still out".
		fresh := newTranscriptReader()
		for i := range 300 {
			if _, found, ok := fresh.read(path, "p-typed", roots); !found || !ok {
				t.Fatalf("read %d right after the one before: found %v ok %v", i, found, ok)
			}
		}
		deadline := time.Now().Add(2 * time.Second)
		for {
			origin, found, ok := reader.read(path, "p-typed", roots)
			if found && ok && origin == rowTyped {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("after the stuck read ended: %q %v %v", origin, found, ok)
			}
			time.Sleep(10 * time.Millisecond)
		}
	})
}

func TestTranscriptRoots(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CLAUDE_CONFIG_DIR", "")
	if got := TranscriptRoots(); len(got) != 1 || got[0] != filepath.Join(home, ".claude", "projects") {
		t.Fatalf("roots %v", got)
	}
	t.Setenv("CLAUDE_CONFIG_DIR", "/srv/claude")
	if got := TranscriptRoots(); len(got) != 2 || got[0] != "/srv/claude/projects" {
		t.Fatalf("roots with CLAUDE_CONFIG_DIR %v", got)
	}
	t.Setenv("CLAUDE_CONFIG_DIR", "relative")
	if got := TranscriptRoots(); len(got) != 1 {
		t.Fatalf("a relative CLAUDE_CONFIG_DIR became a root: %v", got)
	}
}

func TestPromptRowTiming(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}
	claude := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
	table := fakeTable{procs: []Proc{shell, claude}}
	unknown := Screen{Lines: []string{"compacting the conversation"}}
	setup := func(t *testing.T, key string) (*time.Time, *Observer, *HookStore, string, Target) {
		t.Helper()
		clock := now
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		path, roots := transcriptAt(t, rowTypedPrompt)
		observer := NewObserver(Options{Snapshot: table.snapshot, Hooks: store, Now: func() time.Time { return clock }, TranscriptRoots: roots})
		return &clock, observer, store, path, Target{Key: key, ShellPID: 100, Screen: func() (Screen, bool) { return unknown, true }}
	}
	hook := func(t *testing.T, store *HookStore, key, prompt, path, id string, at time.Time) {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{"hook_event_name": "UserPromptSubmit", "prompt": prompt, "prompt_id": id, "transcript_path": path})
		update, ok := ParseHook("claude", payload)
		if !ok {
			t.Fatal("not parsed")
		}
		if err := store.Apply(key, "claude", update, 600, at.UnixMilli()); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("[TC-PDAGENT-223] a scheduled prompt whose row comes 300 ms late is never a person's", func(t *testing.T) {
		clock, observer, store, path, target := setup(t, "n-s")
		clock2 := clock.Add(10 * time.Second)
		*clock = clock2
		hook(t, store, "n-s", "reply with the single word woke", path, "p-wake", clock2)
		for _, step := range []time.Duration{50 * time.Millisecond, 200 * time.Millisecond} {
			*clock = clock2.Add(step)
			if got := observer.Begin().Observe(target); got.HumanInputAt != nil {
				t.Fatalf("at +%v, before its row: reported as a person's", step)
			}
			if !rowsHeld(observer) {
				t.Fatalf("at +%v the prompt is not held", step)
			}
		}
		writeRows(t, path, rowWakeup)
		for _, step := range []time.Duration{400 * time.Millisecond, 1500 * time.Millisecond, time.Minute} {
			*clock = clock2.Add(step)
			if got := observer.Begin().Observe(target); got.HumanInputAt != nil || got.HumanInputBy != nil {
				t.Fatalf("at +%v, its row says the CLI: reported as a person's", step)
			}
		}
		if rowsHeld(observer) {
			t.Fatal("still held after its row was read")
		}
	})

	t.Run("[TC-PDAGENT-224] a typed prompt is reported when its row says so, or a second after the hook when no row comes", func(t *testing.T) {
		clock, observer, store, path, target := setup(t, "n-t")
		start := clock.Add(10 * time.Second)
		*clock = start
		hook(t, store, "n-t", "reply with the single word ok", path, "p-typed", start)
		*clock = start.Add(100 * time.Millisecond)
		got := observer.Begin().Observe(target)
		if got.HumanInputAt == nil || *got.HumanInputAt != start.Unix() || got.HumanInputBy == nil || got.HumanInputBy.Origin == nil || *got.HumanInputBy.Origin != rowTyped {
			t.Fatalf("its row is there: %+v %+v", got.HumanInputAt, got.HumanInputBy)
		}
		// A row that never comes (a field renamed in another CLI version).
		later := start.Add(time.Minute)
		*clock = later
		hook(t, store, "n-t", "and another", path, "p-renamed", later)
		writeRows(t, path, strings.Replace(strings.Replace(rowTypedPrompt, `"promptSource"`, `"inputSource"`, 1), "p-typed", "p-renamed", -1))
		*clock = later.Add(900 * time.Millisecond)
		if got := observer.Begin().Observe(target); *got.HumanInputAt != start.Unix() {
			t.Fatalf("within the second: %d, want the earlier prompt still", *got.HumanInputAt)
		}
		*clock = later.Add(rowWait)
		got = observer.Begin().Observe(target)
		if got.HumanInputAt == nil || *got.HumanInputAt != later.Unix() || got.HumanInputBy.Origin != nil {
			t.Fatalf("a second after the hook with no row: %+v %+v", got.HumanInputAt, got.HumanInputBy)
		}
	})

	t.Run("[TC-PDAGENT-225] the hook keeps where the row is, never the prompt, and only for a prompt the tag rule leaves to a person", func(t *testing.T) {
		_, _, store, path, _ := setup(t, "n-h")
		secret := "deploy with token abc123"
		hook(t, store, "n-h", secret, path, "p-typed", now)
		record, _ := store.Read("n-h")
		if record.Transcript != path || record.PromptID != "p-typed" {
			t.Fatalf("record %+v", record)
		}
		raw, _ := os.ReadFile(filepath.Join(store.Dir, "n-h.json"))
		if strings.Contains(string(raw), "abc123") {
			t.Fatalf("the prompt is in the record: %s", raw)
		}
		for name, payload := range map[string]string{
			"a known tag":   `{"hook_event_name":"UserPromptSubmit","prompt":"<task-notification>\n</task-notification>","prompt_id":"p1","transcript_path":"/t.jsonl"}`,
			"an odd id":     `{"hook_event_name":"UserPromptSubmit","prompt":"hi","prompt_id":"../p1","transcript_path":"/t.jsonl"}`,
			"no transcript": `{"hook_event_name":"UserPromptSubmit","prompt":"hi","prompt_id":"p1"}`,
		} {
			if update, _ := ParseHook("claude", []byte(payload)); update.Transcript != "" || update.PromptID != "" || (!update.Prompt && update.PromptTag != "") {
				t.Errorf("%s: %+v", name, update)
			}
		}
		if update, _ := ParseHook("codex", []byte(`{"hook_event_name":"UserPromptSubmit","prompt":"hi","prompt_id":"p1","transcript_path":"/t.jsonl"}`)); update.Transcript != "" || !update.Prompt {
			t.Errorf("codex: %+v", update)
		}
	})

	t.Run("[TC-PDAGENT-226] a prompt the row gives to the CLI leaves the person's earlier prompt standing, until the CLI runs again", func(t *testing.T) {
		clock, observer, store, path, target := setup(t, "n-e")
		first := clock.Add(10 * time.Second)
		*clock = first
		hook(t, store, "n-e", "reply with the single word ok", path, "p-typed", first)
		*clock = first.Add(time.Second)
		observer.Begin().Observe(target)
		woke := first.Add(time.Minute)
		writeRows(t, path, rowWakeup)
		*clock = woke
		hook(t, store, "n-e", "reply with the single word woke", path, "p-wake", woke)
		*clock = woke.Add(500 * time.Millisecond)
		if got := observer.Begin().Observe(target); got.HumanInputAt == nil || *got.HumanInputAt != first.Unix() {
			t.Fatalf("after the CLI's own prompt: %+v, want the person's at %d", got.HumanInputAt, first.Unix())
		}
		// A new run of the CLI (another pid) starts with nothing.
		table2 := fakeTable{procs: []Proc{shell, {PID: 601, PPID: 100, PGID: 601, TPGID: 601, Comm: "claude"}}}
		observer.snapshot = table2.snapshot
		if err := store.Write("n-e", HookRecord{Adapter: "claude", State: StateIdle, PID: 601, At: woke.UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		shell2 := Target{Key: "n-e", ShellPID: 100, ForegroundPgid: 601, Screen: target.Screen}
		if got := observer.Begin().Observe(shell2); got.HumanInputAt != nil {
			t.Fatalf("a new run kept the last run's prompt: %d", *got.HumanInputAt)
		}
	})

	t.Run("[TC-PDAGENT-272] a prompt whose transcript is not written yet waits for it, as for a row not written yet", func(t *testing.T) {
		clock, observer, store, path, target := setup(t, "n-m")
		root := filepath.Dir(filepath.Dir(path))
		// The CLI's first prompt in a folder: neither the file nor its folder exists at the hook.
		fresh := filepath.Join(root, "-work-new", "s9.jsonl")
		at := clock.Add(10 * time.Second)
		*clock = at
		hook(t, store, "n-m", "reply with the single word woke", fresh, "p-wake", at)
		*clock = at.Add(50 * time.Millisecond)
		if got := observer.Begin().Observe(target); got.HumanInputAt != nil {
			t.Fatalf("at +50ms, before its transcript exists: reported as a person's %+v", got.HumanInputBy)
		}
		if !rowsHeld(observer) {
			t.Fatal("the prompt is not held while its transcript does not exist")
		}
		if err := os.MkdirAll(filepath.Dir(fresh), 0o700); err != nil {
			t.Fatal(err)
		}
		writeRows(t, fresh, rowWakeup)
		for _, step := range []time.Duration{300 * time.Millisecond, 2 * time.Second} {
			*clock = at.Add(step)
			if got := observer.Begin().Observe(target); got.HumanInputAt != nil {
				t.Fatalf("at +%v, its row says the CLI: reported as a person's", step)
			}
		}
		// A file that is missing where no root is was never going to be read.
		if _, found, ok := readPromptRow(filepath.Join(t.TempDir(), "x", "s.jsonl"), "p-wake", []string{root}); found || ok {
			t.Fatalf("a missing file outside the roots: found %v ok %v, want refused", found, ok)
		}
	})

	t.Run("[TC-PDAGENT-273] a prompt the CLI submits right after a person's does not hide the person's", func(t *testing.T) {
		clock, observer, store, _, target := setup(t, "n-p")
		path := filepath.Join(filepath.Dir(filepath.Dir(transcriptPathOf(t, observer))), "-work-two", "s1.jsonl")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		writeRows(t, path)
		person := clock.Add(10 * time.Second)
		*clock = person
		hook(t, store, "n-p", "reply with the single word ok", path, "p-typed", person)
		*clock = person.Add(100 * time.Millisecond)
		observer.Begin().Observe(target)
		// A wake-up 300 ms later, before the person's row was read.
		woke := person.Add(300 * time.Millisecond)
		*clock = woke
		hook(t, store, "n-p", "reply with the single word woke", path, "p-wake", woke)
		writeRows(t, path, rowTypedPrompt, rowWakeup)
		*clock = woke.Add(200 * time.Millisecond)
		got := observer.Begin().Observe(target)
		if got.HumanInputAt == nil || *got.HumanInputAt != person.Unix() || got.HumanInputBy == nil || got.HumanInputBy.Origin == nil || *got.HumanInputBy.Origin != rowTyped {
			t.Fatalf("the person's prompt was lost: %+v %+v", got.HumanInputAt, got.HumanInputBy)
		}
	})

	t.Run("[TC-PDAGENT-274] a run's own prompt in that window hides nothing, and a prompt pushed out of the record unread counts by the tag rule", func(t *testing.T) {
		clock, observer, store, _, target := setup(t, "n-r")
		path := filepath.Join(filepath.Dir(filepath.Dir(transcriptPathOf(t, observer))), "-work-run", "s1.jsonl")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		writeRows(t, path)
		person := clock.Add(10 * time.Second)
		*clock = person
		hook(t, store, "n-r", "reply with the single word ok", path, "p-typed", person)
		// The run sends 2.5 s later, beyond the margin around its own prompt, and
		// no pass ran in between (the early beat keeps 2 s between beats).
		*clock = person.Add(2500 * time.Millisecond)
		done := observer.OwnPrompt("n-r")
		*clock = person.Add(2600 * time.Millisecond)
		hook(t, store, "n-r", "the run's prompt", path, "p-run", *clock)
		done()
		writeRows(t, path, rowTypedPrompt, strings.ReplaceAll(rowTypedPrompt, "p-typed", "p-run"))
		*clock = person.Add(2800 * time.Millisecond)
		if got := observer.Begin().Observe(target); got.HumanInputAt == nil || *got.HumanInputAt != person.Unix() {
			t.Fatalf("the run's prompt hid the person's: %+v", got.HumanInputAt)
		}

		// Eight prompts the CLI submitted after a person's whose row was never read,
		// with no pass between: the person's is pushed out, and counts by the tag rule.
		_, observer2, store2, path2, _ := setup(t, "n-o")
		first := now.Add(time.Hour)
		*clock = first
		observer2.now = func() time.Time { return *clock }
		hook(t, store2, "n-o", "reply with the single word ok", path2, "p-lost", first)
		for i := range promptsKept {
			id := fmt.Sprintf("p-w%d", i)
			writeRows(t, path2, strings.ReplaceAll(rowWakeup, "p-wake", id))
			hook(t, store2, "n-o", "reply with the single word woke", path2, id, first.Add(time.Duration(i+1)*10*time.Millisecond))
		}
		record, _ := store2.Read("n-o")
		if len(record.Earlier) != promptsKept-1 || record.Dropped == nil || record.Dropped.ID != "p-lost" {
			t.Fatalf("record keeps %d earlier, dropped %+v", len(record.Earlier), record.Dropped)
		}
		info, err := os.Stat(filepath.Join(store2.Dir, "n-o.json"))
		if err != nil || info.Mode().Perm() != 0o600 || info.Size() > 8<<10 {
			t.Fatalf("record file %v %v", info, err)
		}
		*clock = first.Add(200 * time.Millisecond)
		got := observer2.Begin().Observe(Target{Key: "n-o", ShellPID: 100, Screen: target.Screen})
		if got.HumanInputAt == nil || *got.HumanInputAt != first.Unix() || got.HumanInputBy.Origin != nil {
			t.Fatalf("the prompt pushed out unread: %+v %+v", got.HumanInputAt, got.HumanInputBy)
		}

		// One the agent read before it was pushed out keeps what its row said.
		_, observer3, store3, path3, _ := setup(t, "n-k")
		observer3.now = func() time.Time { return *clock }
		start := now.Add(2 * time.Hour)
		*clock = start
		writeRows(t, path3, strings.ReplaceAll(rowWakeup, "p-wake", "p-first"))
		hook(t, store3, "n-k", "reply with the single word woke", path3, "p-first", start)
		*clock = start.Add(100 * time.Millisecond)
		observer3.Begin().Observe(Target{Key: "n-k", ShellPID: 100, Screen: target.Screen})
		for i := range promptsKept {
			id := fmt.Sprintf("p-k%d", i)
			writeRows(t, path3, strings.ReplaceAll(rowWakeup, "p-wake", id))
			hook(t, store3, "n-k", "reply with the single word woke", path3, id, start.Add(time.Duration(i+2)*100*time.Millisecond))
		}
		*clock = start.Add(2 * time.Second)
		if got := observer3.Begin().Observe(Target{Key: "n-k", ShellPID: 100, Screen: target.Screen}); got.HumanInputAt != nil {
			t.Fatalf("a wake-up read before it was pushed out became a person's: %d", *got.HumanInputAt)
		}
	})
}

func TestPromptRowOrigin(t *testing.T) {
	t.Run("[TC-PDAGENT-282] a source that is not a short word never leaves the host: the prompt is a person's with no origin", func(t *testing.T) {
		shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}
		claude := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
		table := fakeTable{procs: []Proc{shell, claude}}
		long := strings.Repeat("t", 41) // 41 characters: the server takes at most 40
		path, roots := transcriptAt(t,
			strings.ReplaceAll(strings.Replace(rowTypedPrompt, `"promptSource":"typed"`, `"promptSource":"`+long+`"`, 1), "p-typed", "p-long"),
			strings.ReplaceAll(strings.Replace(rowTypedPrompt, `"promptSource":"typed"`, `"promptSource":"Typed!"`, 1), "p-typed", "p-odd"))
		clock := time.Unix(1_784_000_100, 0)
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		observer := NewObserver(Options{Snapshot: table.snapshot, Hooks: store, Now: func() time.Time { return clock }, TranscriptRoots: roots})
		screen := func() (Screen, bool) { return Screen{Lines: []string{"compacting the conversation"}}, true }
		for i, id := range []string{"p-long", "p-odd"} {
			at := clock.Add(time.Duration(i+1) * time.Minute)
			clock = at
			payload, _ := json.Marshal(map[string]string{"hook_event_name": "UserPromptSubmit", "prompt": "hi", "prompt_id": id, "transcript_path": path})
			update, _ := ParseHook("claude", payload)
			if err := store.Apply("n-l", "claude", update, 600, at.UnixMilli()); err != nil {
				t.Fatal(err)
			}
			clock = at.Add(100 * time.Millisecond)
			got := observer.Begin().Observe(Target{Key: "n-l", ShellPID: 100, Screen: screen})
			frame, _ := json.Marshal(got)
			if got.HumanInputAt == nil || *got.HumanInputAt != at.Unix() || got.HumanInputBy == nil || got.HumanInputBy.Origin != nil || strings.Contains(string(frame), long) {
				t.Fatalf("%s: %s", id, frame)
			}
		}
	})
}

// transcriptPathOf is a path in the observer's first root.
func transcriptPathOf(t *testing.T, o *Observer) string {
	t.Helper()
	if len(o.roots) == 0 {
		t.Fatal("no roots")
	}
	return filepath.Join(o.roots[0], "-work-proj", "s0.jsonl")
}

// rowsHeld is whether a prompt is held for its row.
func rowsHeld(o *Observer) bool {
	_, held := o.RowsDue(time.Time{})
	return held
}
