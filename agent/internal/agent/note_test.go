//go:build !windows

package agent

import (
	"context"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/check"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// noteGit runs git for a fixture, without the GIT_ variables a pre-push hook
// would hand down (they would point it at the repository being pushed).
func noteGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	command := exec.Command("git", append([]string{"-C", dir}, args...)...)
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "GIT_") {
			command.Env = append(command.Env, entry)
		}
	}
	command.Env = append(command.Env, "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, output)
	}
}

// noteRepo is a repository with one commit pushed to a bare one it tracks.
func noteRepo(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	root := t.TempDir()
	noteGit(t, root, "init", "-q", "--bare", "-b", "main", "up.git")
	noteGit(t, root, "init", "-q", "-b", "main", "work")
	work := filepath.Join(root, "work")
	noteGit(t, work, "remote", "add", "origin", filepath.Join(root, "up.git"))
	if err := os.WriteFile(filepath.Join(work, "a.txt"), []byte("a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	noteGit(t, work, "add", "a.txt")
	noteGit(t, work, "commit", "-q", "-m", "a")
	noteGit(t, work, "push", "-q", "-u", "origin", "main")
	resolved, err := filepath.EvalSymlinks(work)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func TestDispatchNotesTheFolder(t *testing.T) {
	noting := func(session *scripted) dispatcher {
		d := quick()
		record := func(entry string) {
			session.mu.Lock()
			defer session.mu.Unlock()
			session.writes = append(session.writes, entry)
		}
		d.mark = func(key, profile string) { record("mark:" + key + ":" + profile) }
		d.note = func(_ context.Context, cwd string) error { record("note:" + cwd); return nil }
		return d
	}
	keyed := func(look dispatchLook) dispatchLook { look.key = "n-s"; return look }

	t.Run("[TC-PDAGENT-269] a start notes its folder before the mark and the command line, a prompt before its mark", func(t *testing.T) {
		started := &scripted{looks: []dispatchLook{keyed(at(activity.StateShell, "")), keyed(at(activity.StateIdle, "claude"))}}
		noting(started).start(context.Background(), started, "claude", "", "", "", "/work", startConsent{})
		if len(started.writes) < 3 || started.writes[0] != "note:/work" || started.writes[1] != "mark:n-s:claude" || !strings.Contains(started.writes[2], "claude") {
			t.Fatalf("start writes = %q", started.writes)
		}
		sent := &scripted{looks: []dispatchLook{keyed(at(activity.StateIdle, "claude")), keyed(at(activity.StateDraft, "claude")), keyed(at(activity.StateBusy, "claude"))}}
		if _, err := noting(sent).send(context.Background(), sent, "run the tests", true); err != nil {
			t.Fatal(err)
		}
		if got := strings.Join(sent.writes, "|"); got != "note:|mark:n-s:claude|run the tests|\r" {
			t.Fatalf("send writes = %q", got)
		}
	})

	t.Run("[TC-PDAGENT-269] nothing is noted where nothing is written", func(t *testing.T) {
		running := &scripted{looks: []dispatchLook{keyed(at(activity.StateIdle, "claude"))}}
		if _, err := noting(running).start(context.Background(), running, "claude", "", "", "", "/work", startConsent{}); err == nil {
			t.Fatal("a start over a waiting CLI was not refused")
		}
		busy := &scripted{looks: []dispatchLook{keyed(at(activity.StateBusy, "claude"))}}
		noting(busy).send(context.Background(), busy, "x", true)
		if len(running.writes)+len(busy.writes) != 0 {
			t.Fatalf("refused dispatches left %q %q", running.writes, busy.writes)
		}
	})

	t.Run("[TC-PDAGENT-269] only a start or a prompt that asks takes a note, kept under its commandId", func(t *testing.T) {
		folder := noteRepo(t)
		store := check.NoteStore{Dir: filepath.Join(t.TempDir(), "run-notes")}
		tmuxID, native := "$4", "5B0C1D2E-3F4A-4B5C-8D6E-7F8091A2B3C4"
		start := protocol.AgentDispatch{CommandID: "0d2f4b6a-8c1e-4f3a-9b7d-5e6f7a8b9c0d", Backend: "tmux", TmuxID: &tmuxID, Action: "start", NoteFolder: true}
		for name, command := range map[string]protocol.AgentDispatch{
			"no flag": func() protocol.AgentDispatch { c := start; c.NoteFolder = false; return c }(),
			"keys":    func() protocol.AgentDispatch { c := start; c.Action = "keys"; return c }(),
		} {
			if runNoter(store, command, nil) != nil {
				t.Errorf("%s: a noter", name)
			}
		}
		if runNoter(check.NoteStore{}, start, nil) != nil {
			t.Error("a noter with nowhere to keep notes")
		}

		runNoter(store, start, nil)(context.Background(), folder)
		note, err := store.Read(start.CommandID)
		if err != nil || note.Backend != "tmux" || note.Session != "$4" || note.Top != folder || !note.Repository {
			t.Fatalf("start note = %v %+v", err, note)
		}

		// A prompt notes the session's own folder, which the resolver answers.
		send := protocol.AgentDispatch{CommandID: "6f0b8c1e-2a1d-4c3b-9e8f-0a1b2c3d4e5f", Backend: "native", SessionID: &native, Action: "send", NoteFolder: true}
		var asked string
		runNoter(store, send, func(_ context.Context, session string) (string, error) { asked = session; return folder, nil })(context.Background(), "")
		note, err = store.Read(send.CommandID)
		if err != nil || asked != strings.ToLower(native) || note.Session != strings.ToLower(native) || note.Top != folder {
			t.Fatalf("send note = %v %+v (asked %q)", err, note, asked)
		}

		// A folder nobody can name: no note, so the check cannot tell.
		lost := send
		lost.CommandID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
		if err := runNoter(store, lost, func(context.Context, string) (string, error) { return "", errNoSession })(context.Background(), ""); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Read(lost.CommandID); err == nil {
			t.Fatal("a note of no folder was kept")
		}
	})
}

func TestSessionCheckerRunScope(t *testing.T) {
	t.Run("[TC-PDAGENT-271] a shell change fails a run rule, a rule with no scope still answers for the whole folder", func(t *testing.T) {
		folder := noteRepo(t)
		if err := os.WriteFile(filepath.Join(folder, "theirs.txt"), []byte("theirs\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		state := t.TempDir()
		store := check.NoteStore{Dir: filepath.Join(state, "run-notes")}
		tmuxID, other := "$4", "$5"
		start := "0d2f4b6a-8c1e-4f3a-9b7d-5e6f7a8b9c0d"
		elsewhere := "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
		runNoter(store, protocol.AgentDispatch{CommandID: start, Backend: "tmux", TmuxID: &tmuxID, Action: "start", NoteFolder: true}, nil)(context.Background(), folder)
		runNoter(store, protocol.AgentDispatch{CommandID: elsewhere, Backend: "tmux", TmuxID: &other, Action: "start", NoteFolder: true}, nil)(context.Background(), folder)

		// The CLI's shell wrote a file, as `printf x >> a.txt` would.
		if err := os.WriteFile(filepath.Join(folder, "a.txt"), []byte("a\nx"), 0o600); err != nil {
			t.Fatal(err)
		}
		server := strconv.Itoa(os.Getpid())
		tmux := func(_ context.Context, args ...string) sys.Result {
			if len(args) > 3 && args[0] == "list-panes" && args[3] == "$4" {
				return sys.Result{Stdout: "$4\t%1\t1\t1\t/tmp/sock\t" + folder + "\t" + server + "\n"}
			}
			return sys.Result{Code: 1}
		}
		records := activity.ToolRecord{Dir: filepath.Join(state, "activity")}
		checker := sessionChecker{records: records, tmux: tmux, notes: store, now: time.Now}
		run, whole := "run", "folder"
		rules := []protocol.SessionCheckRule{
			{ID: "run", Kind: "git", Test: stringPointer("clean"), Scope: &run},
			{ID: "folder", Kind: "git", Test: stringPointer("clean"), Scope: &whole},
			{ID: "plain", Kind: "git", Test: stringPointer("clean")},
		}
		request := protocol.SessionCheck{CommandID: "6f0b8c1e-2a1d-4c3b-9e8f-0a1b2c3d4e5f", Backend: "tmux", TmuxID: &tmuxID, StartNote: &start, TimeoutMs: 20_000, Rules: rules}
		reasons := func(result protocol.SessionCheckResult) string {
			var got []string
			for _, verdict := range result.Verdicts {
				count := -1
				if verdict.Count != nil {
					count = *verdict.Count
				}
				got = append(got, verdict.Reason+":"+strconv.Itoa(count))
			}
			return result.Code + " " + strings.Join(got, ",")
		}
		if got := reasons(checker.run(context.Background(), request)); got != "ok run-uncommitted:1,dirty:2,dirty:2" {
			t.Fatalf("after the change: %s", got)
		}
		// Put back: the run's rule passes, the folder still holds someone's file.
		if err := os.WriteFile(filepath.Join(folder, "a.txt"), []byte("a\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		// A new checker over the same folder, as after a restart.
		restarted := sessionChecker{records: records, tmux: tmux, notes: check.NoteStore{Dir: store.Dir}, now: time.Now}
		if got := reasons(restarted.run(context.Background(), request)); got != "ok run-clean:0,dirty:1,dirty:1" {
			t.Fatalf("put back: %s", got)
		}
		// [TC-PDAUTO-462] A file left in a worktree made since is this run's, also once a
		// start in another session is noted there; what comes after that note is that run's.
		late := filepath.Join(physicalDir(t), "late")
		noteGit(t, folder, "worktree", "add", "-q", "-b", "late", late)
		if err := os.WriteFile(filepath.Join(late, "left.txt"), []byte("left\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := reasons(checker.run(context.Background(), request)); got != "ok run-uncommitted:1,dirty:1,dirty:1" {
			t.Fatalf("a file left in a new worktree: %s", got)
		}
		runNoter(store, protocol.AgentDispatch{CommandID: "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e", Backend: "tmux", TmuxID: &other, Action: "start", NoteFolder: true}, nil)(context.Background(), late)
		if err := os.WriteFile(filepath.Join(late, "theirs.txt"), []byte("theirs\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := reasons(checker.run(context.Background(), request)); got != "ok run-uncommitted:1,dirty:1,dirty:1" {
			t.Fatalf("left before another session's run: %s", got)
		}
		if err := os.Remove(filepath.Join(late, "left.txt")); err != nil {
			t.Fatal(err)
		}
		if got := reasons(checker.run(context.Background(), request)); got != "ok run-clean:0,dirty:1,dirty:1" {
			t.Fatalf("the worktree of another session's run: %s", got)
		}
		// Another session's note, or none: cannot tell.
		for name, note := range map[string]*string{"another session's": &elsewhere, "no": nil} {
			asked := request
			asked.StartNote = note
			if got := reasons(checker.run(context.Background(), asked)); got != "ok run-start-unknown:-1,dirty:1,dirty:1" {
				t.Errorf("%s note: %s", name, got)
			}
		}
	})
}

func TestRunNotesAreNotLogged(t *testing.T) {
	t.Run("[TC-PDAGENT-270] what notes and compares folders cannot log", func(t *testing.T) {
		// The note and the comparison live in internal/check, which has no logger.
		files, _ := filepath.Glob(filepath.Join("..", "check", "*.go"))
		for _, file := range files {
			if strings.HasSuffix(file, "_test.go") {
				continue
			}
			parsed, err := parser.ParseFile(token.NewFileSet(), file, nil, parser.ImportsOnly)
			if err != nil {
				t.Fatal(err)
			}
			for _, spec := range parsed.Imports {
				path := strings.Trim(spec.Path.Value, `"`)
				if path == "log" || path == "log/slog" || strings.HasSuffix(path, "/internal/log") || path == "fmt" {
					t.Errorf("%s imports %s", file, path)
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-270] a start that notes the folder, and the check that reads the note, log no folder and no file", func(t *testing.T) {
		binary, err := exec.LookPath("tmux")
		if err != nil || runtime.GOOS != "linux" {
			t.Skip("a tmux server on Linux is required for this test")
		}
		folder := noteRepo(t)
		secret := "secret-file-name.txt"
		if err := os.WriteFile(filepath.Join(folder, secret), []byte("x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		// A tmux server of this test's own, first on PATH, so the agent's calls
		// reach it and no other (as TC-PDAUTO-077).
		root, err := os.MkdirTemp("/tmp", "pdmux-note-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(root) })
		t.Setenv("TMUX", "")
		socket, bin, empty := filepath.Join(root, "s"), filepath.Join(root, "bin"), filepath.Join(root, "empty")
		for _, dir := range []string{bin, empty} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		wrapper := filepath.Join(bin, "tmux")
		if err := os.WriteFile(wrapper, []byte(fmt.Sprintf("#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", binary, socket)), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
		// An empty shell in the folder whose PATH finds no CLI: the start notes the
		// folder and types its line, and nothing runs.
		shell := fmt.Sprintf("exec env -i PATH=%q HOME=%q /bin/sh", empty, root)
		if output, err := exec.Command(wrapper, "new-session", "-d", "-s", "note", "-x", "100", "-y", "20", "-c", folder, shell).CombinedOutput(); err != nil {
			t.Fatalf("tmux: %v %s", err, output)
		}
		idOut, err := exec.Command(wrapper, "display-message", "-p", "-t", "note", "#{session_id}").Output()
		if err != nil {
			t.Fatal(err)
		}
		tmuxID := strings.TrimSpace(string(idOut))

		var mu sync.Mutex
		var lines []string
		logger := log.New(log.Options{Level: log.LevelDebug, Sink: func(line string) {
			mu.Lock()
			defer mu.Unlock()
			lines = append(lines, line)
		}})
		notes := filepath.Join(t.TempDir(), "run-notes")
		observer := activity.NewObserver(activity.Options{Hooks: &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}})
		h := start(t, func(options *Options) {
			options.Logger = logger
			options.RunNoteDir = notes
			options.Activity = observer
		})
		// After the harness, which puts a tmux that does nothing first on PATH.
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
		h.welcome(nil)
		program, startID := "claude", "0d2f4b6a-8c1e-4f3a-9b7d-5e6f7a8b9c0d"
		dispatch := protocol.NewAgentDispatch()
		dispatch.CommandID, dispatch.Backend, dispatch.TmuxID, dispatch.Action = startID, "tmux", &tmuxID, "start"
		dispatch.Program, dispatch.Cwd, dispatch.NoteFolder, dispatch.TimeoutMs = &program, &folder, true, 3_000
		h.session.send(&protocol.DispatchFrame{Dispatch: dispatch})
		waitUntil(t, "the start's answer", func() bool { return countFrames[*protocol.DispatchResultFrame](h) == 1 })
		note, err := check.NoteStore{Dir: notes}.Read(startID)
		if err != nil || note.Top != folder || note.Session != tmuxID {
			t.Fatalf("the start took no note of the folder: %v %+v; the start answered %+v", err, note, framesOf[*protocol.DispatchResultFrame](h)[0].Result)
		}

		run := "run"
		h.session.send(&protocol.SessionCheckFrame{Check: protocol.SessionCheck{CommandID: "6f0b8c1e-2a1d-4c3b-9e8f-0a1b2c3d4e5f", Backend: "tmux", TmuxID: &tmuxID, StartNote: &startID, TimeoutMs: 5_000,
			Rules: []protocol.SessionCheckRule{{ID: "run", Kind: "git", Test: stringPointer("clean"), Scope: &run}}}})
		waitUntil(t, "the check's answer", func() bool { return countFrames[*protocol.SessionCheckResultFrame](h) == 1 })
		result := framesOf[*protocol.SessionCheckResultFrame](h)[0].Result
		if result.Code != "ok" || len(result.Verdicts) != 1 || result.Verdicts[0].Reason != "run-clean" {
			t.Fatalf("the check did not read the note: %+v", result)
		}
		mu.Lock()
		defer mu.Unlock()
		joined := strings.Join(lines, "\n")
		if !strings.Contains(joined, "Ran dispatch") || !strings.Contains(joined, "Ran session check") {
			t.Fatalf("no dispatch or check line in %q", joined)
		}
		if strings.Contains(joined, folder) || strings.Contains(joined, secret) {
			t.Fatalf("the log names the folder or a file: %s", joined)
		}
	})
}

// A prompt of a run goes out only with the note the run's check compares with.
func TestNoteOfAFolderNobodyCouldAskFor(t *testing.T) {
	tmuxID := "$3"
	command := protocol.AgentDispatch{CommandID: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", Backend: "tmux", TmuxID: &tmuxID, Action: "send", NoteFolder: true}
	for _, c := range []struct {
		name, want string
		says       sys.Result
		typed      bool
	}{
		{"tmux failed", "AGENT_BUSY", sys.Result{Code: 1, Stderr: "server exited unexpectedly"}, false},
		{"tmux was stopped", "AGENT_BUSY", sys.Result{Code: -1, TimedOut: true}, false},
		{"tmux knows no such session", "ok", sys.Result{Code: 1, Stderr: "can't find session: $3"}, true},
	} {
		t.Run("[TC-PDAUTO-692] a prompt waits for its run's note when the folder could not be asked for: "+c.name, func(t *testing.T) {
			folder := PathResolver{Home: t.TempDir(), Tmux: func(context.Context, ...string) sys.Result { return c.says }}.base
			d := quick()
			d.note = runNoter(check.NoteStore{Dir: t.TempDir()}, command, folder)
			target := &scripted{looks: []dispatchLook{at("idle", "claude"), at("idle", "claude"), at("draft", "claude"), at("busy", "claude")}}
			_, err := d.send(context.Background(), target, "fix the test", true)
			code := "ok"
			if err != nil {
				code, _ = codeOf(err)
			}
			if code != c.want || len(target.writes) > 0 != c.typed {
				t.Errorf("answered %s with %d writes", code, len(target.writes))
			}
		})
	}
}
