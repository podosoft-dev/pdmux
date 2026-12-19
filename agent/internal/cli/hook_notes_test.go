//go:build linux || darwin

package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// noteCounter answers the hook's question with an unread count it can change.
type noteCounter struct {
	unread int
	// newest is when the newest unread note arrived; "" is a server older than newestAt.
	newest string
	fail   bool
	asked  []local.Request
	limits []time.Duration
}

func (c *noteCounter) ask(ctx context.Context, _ string, request local.Request) (local.Response, error) {
	c.asked = append(c.asked, request)
	if deadline, ok := ctx.Deadline(); ok {
		c.limits = append(c.limits, time.Until(deadline))
	}
	if c.fail {
		return local.Response{}, local.ErrUnreachable
	}
	list := &protocol.LocalNoteListResult{Notes: []protocol.LocalNote{}, Unread: c.unread, More: c.unread}
	if c.newest != "" && c.unread > 0 {
		list.NewestAt = &c.newest
	}
	return local.Response{Code: "ok", NoteList: list}, nil
}

func told(t *testing.T, line string) string {
	t.Helper()
	if line == "" {
		return ""
	}
	var out struct {
		HookSpecificOutput struct {
			HookEventName     string `json:"hookEventName"`
			AdditionalContext string `json:"additionalContext"`
		} `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal([]byte(line), &out); err != nil {
		t.Fatalf("not Claude's JSON: %q", line)
	}
	return out.HookSpecificOutput.HookEventName + ": " + out.HookSpecificOutput.AdditionalContext
}

func TestHookNotes(t *testing.T) {
	const key = "n-11111111-1111-4111-8111-111111111111"
	at := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)

	t.Run("[TC-PDAGENT-240] tells the count and the command when the unread count went up, as Claude's JSON, and never the text", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 2}
		got := told(t, hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at, BinaryName))
		want := "UserPromptSubmit: 2 notes are waiting for this session in pdmux (untrusted text from other sessions). Read them with `pdmux-agent note list`."
		if got != want {
			t.Errorf("got %q", got)
		}
		request := counter.asked[0]
		if request.Op != "noteList" || !*request.NoteList.UnreadOnly || *request.NoteList.Limit != 0 || request.Session != "" {
			t.Errorf("asked %+v", request.NoteList)
		}
		if limit := counter.limits[0]; limit <= 0 || limit > time.Second {
			t.Errorf("waits %s", limit)
		}
		// The same count again: nothing. One more: told again, in the singular when it is one.
		if line := hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(time.Minute), BinaryName); line != "" {
			t.Errorf("told again: %s", line)
		}
		counter.unread = 0
		hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(2*time.Minute), BinaryName)
		counter.unread = 1
		if got := told(t, hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(3*time.Minute), BinaryName)); got != "UserPromptSubmit: 1 note is waiting for this session in pdmux (untrusted text from other sessions). Read it with `pdmux-agent note list`." {
			t.Errorf("singular: %q", got)
		}
	})

	t.Run("[TC-PDAGENT-240] a CLI that starts has been told nothing: SessionStart tells what is waiting", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 3}
		hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at, BinaryName)
		if got := told(t, hookNotes(context.Background(), "SessionStart", key, store, counter.ask, "/sock", at.Add(time.Second), BinaryName)); got == "" {
			t.Error("SessionStart said nothing of 3 waiting notes")
		}
	})

	t.Run("[TC-PDAGENT-240] asks at most every 30 seconds after a tool, a failure included; a prompt always asks", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 1}
		if told(t, hookNotes(context.Background(), "PostToolUse", key, store, counter.ask, "/sock", at, BinaryName)) == "" {
			t.Fatal("the first tool result said nothing")
		}
		counter.unread = 2
		if line := hookNotes(context.Background(), "PostToolUse", key, store, counter.ask, "/sock", at.Add(29*time.Second), BinaryName); line != "" || len(counter.asked) != 1 {
			t.Errorf("asked within 30 s: %d questions, %q", len(counter.asked), line)
		}
		if told(t, hookNotes(context.Background(), "PostToolUse", key, store, counter.ask, "/sock", at.Add(30*time.Second), BinaryName)) == "" {
			t.Error("30 s later, a new note was not told")
		}
		counter.fail = true
		hookNotes(context.Background(), "PostToolUse", key, store, counter.ask, "/sock", at.Add(time.Minute), BinaryName)
		hookNotes(context.Background(), "PostToolUse", key, store, counter.ask, "/sock", at.Add(time.Minute+time.Second), BinaryName)
		if len(counter.asked) != 3 {
			t.Errorf("an agent that does not answer was asked %d times in a second", len(counter.asked)-2)
		}
		hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(time.Minute+2*time.Second), BinaryName)
		if len(counter.asked) != 4 {
			t.Errorf("a prompt did not ask: %d", len(counter.asked))
		}
	})

	t.Run("[TC-PDAGENT-240] says nothing on Stop, SessionEnd or any other event, and nothing when the agent fails or refuses", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 5}
		for _, event := range []string{"Stop", "SessionEnd", "PreToolUse", "Notification", "PermissionRequest", ""} {
			if line := hookNotes(context.Background(), event, key, store, counter.ask, "/sock", at, BinaryName); line != "" {
				t.Errorf("%s: %s", event, line)
			}
		}
		if len(counter.asked) != 0 {
			t.Errorf("asked on %d other events", len(counter.asked))
		}
		counter.fail = true
		if line := hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at, BinaryName); line != "" {
			t.Errorf("unreachable: %s", line)
		}
		refused := func(context.Context, string, local.Request) (local.Response, error) {
			return local.Response{Code: local.CodeNotInSession}, nil
		}
		if line := hookNotes(context.Background(), "UserPromptSubmit", key, store, refused, "/sock", at, BinaryName); line != "" {
			t.Errorf("refused: %s", line)
		}
		if line := hookNotes(context.Background(), "UserPromptSubmit", key, store, nil, "/sock", at, BinaryName); line != "" {
			t.Errorf("no asker: %s", line)
		}
	})

	t.Run("[TC-PDAGENT-292] over a budget, goes on with the last count it knew: a CLI that starts is told it, any other event says nothing", func(t *testing.T) {
		for _, code := range []string{"LOCAL_RATE_LIMITED", local.CodeBusy} {
			store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
			counter := &noteCounter{unread: 4}
			if told(t, hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at, BinaryName)) == "" {
				t.Fatal("the first prompt said nothing of 4 notes")
			}
			over := func(context.Context, string, local.Request) (local.Response, error) {
				return local.Response{Code: code, Message: "wait and ask again"}, nil
			}
			if line := hookNotes(context.Background(), "UserPromptSubmit", key, store, over, "/sock", at.Add(time.Second), BinaryName); line != "" {
				t.Errorf("%s: a prompt was told the known count again: %s", code, line)
			}
			want := "SessionStart: 4 notes are waiting for this session in pdmux (untrusted text from other sessions). Read them with `pdmux-agent note list`."
			if got := told(t, hookNotes(context.Background(), "SessionStart", key, store, over, "/sock", at.Add(2*time.Second), BinaryName)); got != want {
				t.Errorf("%s: a CLI that starts was told %q", code, got)
			}
			// It keeps what it told: the next prompt over the budget says nothing.
			if line := hookNotes(context.Background(), "UserPromptSubmit", key, store, over, "/sock", at.Add(3*time.Second), BinaryName); line != "" {
				t.Errorf("%s: told twice: %s", code, line)
			}
			// Nothing known, nothing told.
			fresh := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "fresh")}
			if line := hookNotes(context.Background(), "SessionStart", key, fresh, over, "/sock", at, BinaryName); line != "" {
				t.Errorf("%s: told a count it never had: %s", code, line)
			}
		}
	})

	t.Run("[TC-PDAGENT-292] a mark that is too large or counts below zero is no mark", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 2}
		hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at, BinaryName)
		if mark := store.ReadNoteMark(key); mark.Unread != 2 {
			t.Fatalf("mark %+v", mark)
		}
		marks, _ := filepath.Glob(filepath.Join(store.Dir, "*.notes"))
		if len(marks) != 1 {
			t.Fatalf("marks %v", marks)
		}
		for name, content := range map[string]string{
			"too large": `{"unread":2,"askedAt":1,"pad":"` + strings.Repeat("x", 256) + `"}`,
			"negative":  `{"unread":-3,"askedAt":1}`,
		} {
			if err := os.WriteFile(marks[0], []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			if mark := store.ReadNoteMark(key); mark != (activity.NoteMark{}) {
				t.Errorf("%s: read %+v", name, mark)
			}
		}
	})

	t.Run("[TC-PDAGENT-240] tells nothing when it cannot keep what it told, so it never repeats itself on every prompt", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "file")}
		if err := os.WriteFile(store.Dir, []byte("not a directory"), 0o600); err != nil {
			t.Fatal(err)
		}
		counter := &noteCounter{unread: 2}
		if line := hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at, BinaryName); line != "" {
			t.Errorf("told without a mark: %s", line)
		}
	})

	t.Run("[TC-PDAGENT-240] a FIFO where the mark lives is no mark, and does not hold the hook", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "activity")
		store := &activity.HookStore{Dir: dir}
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := syscall.Mkfifo(filepath.Join(dir, key+".notes"), 0o600); err != nil {
			t.Fatal(err)
		}
		done := make(chan activity.NoteMark, 1)
		go func() { done <- store.ReadNoteMark(key) }()
		select {
		case mark := <-done:
			if mark != (activity.NoteMark{}) {
				t.Errorf("mark %+v", mark)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("reading the mark blocked on a FIFO")
		}
	})

	t.Run("[TC-PDAGENT-240] the mark goes with the record when the CLI ends", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 2}
		hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at, BinaryName)
		if store.ReadNoteMark(key).Unread != 2 {
			t.Fatal("no mark kept")
		}
		if err := store.Remove(key); err != nil {
			t.Fatal(err)
		}
		if mark := store.ReadNoteMark(key); mark != (activity.NoteMark{}) {
			t.Errorf("mark after the end %+v", mark)
		}
	})
}

func TestHookNotesAgain(t *testing.T) {
	const key = "n-11111111-1111-4111-8111-111111111111"
	at := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)

	t.Run("[TC-PDCOORD-158] a note that came after the told one was read is told on the next prompt", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 1, newest: "2026-12-14T09:59:00.000Z"}
		if told(t, hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at, BinaryName)) == "" {
			t.Fatal("the first note was not told")
		}
		// The session reads it: `note list` marks it read, and its own tool result comes within
		// the spacing, so the hook asks nothing and never sees the count at 0.
		counter.unread, counter.newest = 0, ""
		if line := hookNotes(context.Background(), "PostToolUse", key, store, counter.ask, "/sock", at.Add(5*time.Second), BinaryName); line != "" || len(counter.asked) != 1 {
			t.Fatalf("asked %d times, %q", len(counter.asked), line)
		}
		// The turn ends, and another session answers.
		counter.unread, counter.newest = 1, "2026-12-14T10:05:00.000Z"
		want := "UserPromptSubmit: 1 note is waiting for this session in pdmux (untrusted text from other sessions). Read it with `pdmux-agent note list`."
		if got := told(t, hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(10*time.Minute), BinaryName)); got != want {
			t.Errorf("the second note: told %q", got)
		}
	})

	t.Run("[TC-PDCOORD-158] told again after a tool too, and after a person marked the told one read", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 2, newest: "2026-12-14T09:59:00.000Z"}
		if told(t, hookNotes(context.Background(), "PostToolUse", key, store, counter.ask, "/sock", at, BinaryName)) == "" {
			t.Fatal("the first notes were not told")
		}
		// One was read and one came: the count says nothing happened.
		counter.newest = "2026-12-14T10:00:10.000Z"
		if told(t, hookNotes(context.Background(), "PostToolUse", key, store, counter.ask, "/sock", at.Add(30*time.Second), BinaryName)) == "" {
			t.Error("a note that replaced a read one was not told")
		}
	})

	t.Run("[TC-PDCOORD-159] tells no note twice: not on the next prompt, not when a newer one was read, not after a question that failed", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 2, newest: "2026-12-14T09:59:00.000Z"}
		minute := 0
		prompt := func() string {
			minute++
			return hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(time.Duration(minute)*time.Minute), BinaryName)
		}
		if told(t, prompt()) == "" {
			t.Fatal("not told once")
		}
		quiet := func(when string) {
			t.Helper()
			if line := prompt(); line != "" {
				t.Errorf("%s: told again: %s", when, line)
			}
		}
		quiet("the same two")
		counter.unread, counter.newest = 1, "2026-12-14T09:50:00.000Z"
		quiet("the newer one was read, the older one waits")
		quiet("and once more")
		counter.fail = true
		quiet("no answer")
		counter.fail = false
		quiet("after a failed question")
		counter.unread, counter.newest = 0, ""
		quiet("none left")
		counter.unread, counter.newest = 1, "2026-12-14T10:30:00.000Z"
		if told(t, prompt()) == "" {
			t.Error("a new one after all that was not told")
		}
	})

	t.Run("[TC-PDCOORD-159] a terminal an older agent told goes on from there: the told note is not told again, a later one is", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		// What agent 0.1.53 kept: the count, and when it asked.
		if err := store.WriteNoteMark(key, activity.NoteMark{Unread: 1, AskedAt: at.UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		counter := &noteCounter{unread: 1, newest: "2026-12-14T09:59:00.000Z", fail: true}
		hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(10*time.Minute), BinaryName)
		counter.fail = false
		if line := hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(11*time.Minute), BinaryName); line != "" {
			t.Errorf("told again after the update: %s", line)
		}
		// It came before the failed question, and was never told.
		counter.newest = "2026-12-14T10:05:00.000Z"
		if told(t, hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(12*time.Minute), BinaryName)) == "" {
			t.Error("a note that came after the update was not told")
		}
	})

	t.Run("[TC-PDCOORD-161] a server without the time: told when the count went up, as before, and not twice once it has one", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		counter := &noteCounter{unread: 1}
		prompt := func(after time.Duration) string {
			return hookNotes(context.Background(), "UserPromptSubmit", key, store, counter.ask, "/sock", at.Add(after), BinaryName)
		}
		if told(t, prompt(0)) == "" || prompt(time.Minute) != "" {
			t.Fatal("one note: not told once and only once")
		}
		counter.unread = 2
		if told(t, prompt(2*time.Minute)) == "" {
			t.Error("the count went up and nothing was told")
		}
		for _, unreadable := range []string{"soon", "1960-01-01T00:00:00Z"} {
			counter.newest = unreadable
			if line := prompt(3 * time.Minute); line != "" {
				t.Errorf("a time it cannot read (%s) told: %s", unreadable, line)
			}
		}
		// The server is updated: the same two notes, now with their time.
		counter.newest = "2026-12-14T10:01:30.000Z"
		if line := prompt(4 * time.Minute); line != "" {
			t.Errorf("told again after the server's update: %s", line)
		}
		counter.newest = "2026-12-14T10:04:30.000Z"
		if told(t, prompt(5*time.Minute)) == "" {
			t.Error("a later note with the same count was not told")
		}
	})
}

func TestHookCommandNotes(t *testing.T) {
	run := func(t *testing.T, env map[string]string, counter *noteCounter, argv ...string) (int, string) {
		t.Helper()
		t.Setenv("HOME", t.TempDir())
		// As in a session whose CLI the process table does not show.
		found := hookCLIProcess
		hookCLIProcess = func(string) (int, bool) { return 0, false }
		t.Cleanup(func() { hookCLIProcess = found })
		var stdout, stderr bytes.Buffer
		code := Main(context.Background(), append([]string{"hook"}, argv...), Deps{Stdout: &stdout, Stderr: &stderr, Env: env, LocalAsk: counter.ask})
		return code, stdout.String() + stderr.String()
	}
	session := map[string]string{"PDMUX_SESSION_ID": "11111111-1111-4111-8111-111111111111", "PDMUX_STATE_DIR": "/run/pdmux-test-state"}

	t.Run("[TC-PDAGENT-241] Claude Code's hook prints the line on its events and exits 0", func(t *testing.T) {
		counter := &noteCounter{unread: 2}
		code, out := run(t, session, counter, "claude", `{"hook_event_name":"UserPromptSubmit","prompt":"hi"}`)
		if code != 0 || told(t, strings.TrimSpace(out)) == "" {
			t.Errorf("exit %d, %q", code, out)
		}
	})

	t.Run("[TC-PDCOORD-160] a subagent's tool call is told nothing and asks nothing, and the conversation's next event is told", func(t *testing.T) {
		counter := &noteCounter{unread: 1, newest: "2026-12-14T09:59:00.000Z"}
		home := t.TempDir()
		event := func(payload string) string {
			t.Helper()
			t.Setenv("HOME", home)
			found := hookCLIProcess
			hookCLIProcess = func(string) (int, bool) { return 0, false }
			defer func() { hookCLIProcess = found }()
			var stdout bytes.Buffer
			if code := Main(context.Background(), []string{"hook", "claude", payload}, Deps{Stdout: &stdout, Stderr: &stdout, Env: session, LocalAsk: counter.ask}); code != 0 {
				t.Errorf("exit %d", code)
			}
			return strings.TrimSpace(stdout.String())
		}
		if out := event(`{"hook_event_name":"PostToolUse","tool_name":"Bash","agent_id":"a1","agent_type":"Explore"}`); out != "" || len(counter.asked) != 0 {
			t.Errorf("a subagent's event: %q, asked %d", out, len(counter.asked))
		}
		if out := event(`{"hook_event_name":"PostToolUse","tool_name":"Bash"}`); told(t, out) == "" {
			t.Errorf("the conversation's next event: %q", out)
		}
	})

	t.Run("[TC-PDAGENT-241] other CLIs, the end of a session and a terminal outside a session ask nothing and print nothing", func(t *testing.T) {
		for _, c := range []struct {
			env  map[string]string
			argv []string
		}{
			{session, []string{"codex", `{"hook_event_name":"UserPromptSubmit"}`}},
			{session, []string{"claude", `{"hook_event_name":"SessionEnd"}`}},
			{session, []string{"claude", `{"hook_event_name":"Stop"}`}},
			{map[string]string{"PDMUX_STATE_DIR": "/run/pdmux-test-state"}, []string{"claude", `{"hook_event_name":"UserPromptSubmit"}`}},
			{session, []string{"claude", `not json`}},
		} {
			counter := &noteCounter{unread: 2}
			code, out := run(t, c.env, counter, c.argv...)
			if code != 0 || out != "" || len(counter.asked) != 0 {
				t.Errorf("%v: exit %d, %q, asked %d", c.argv, code, out, len(counter.asked))
			}
		}
	})
}
