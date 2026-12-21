//go:build !windows

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/agent"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// resolveHome is a throwaway home: a project the shell moves into, another
// directory a foreground program runs in, and a file outside the home.
type resolveHome struct {
	directory, home, project, other, outside string
}

func newResolveHome(t *testing.T) resolveHome {
	t.Helper()
	directory, err := os.MkdirTemp("/tmp", "pdmux-resolve-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(directory) })
	h := resolveHome{
		directory: directory,
		home:      filepath.Join(directory, "home"),
		outside:   filepath.Join(directory, "outside"),
	}
	h.project = filepath.Join(h.home, "work", "project")
	h.other = filepath.Join(h.home, "work", "other")
	for _, dir := range []string{filepath.Join(h.project, "src"), h.other, h.outside} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for name, body := range map[string]string{
		filepath.Join(h.project, "src", "main.go"): "package main\n",
		filepath.Join(h.project, "README.md"):      "# project\n",
		filepath.Join(h.other, "only-here.txt"):    "other\n",
		filepath.Join(h.home, "notes.txt"):         "notes\n",
		filepath.Join(h.outside, "secret.txt"):     "secret\n",
	} {
		if err := os.WriteFile(name, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return h
}

func (h resolveHome) env() []string {
	env := []string{"HOME=" + h.home, "SHELL=/bin/sh", "PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	for _, value := range os.Environ() {
		if strings.HasPrefix(value, "TMPDIR=") {
			env = append(env, value)
		}
	}
	return env
}

// startEngine runs `session serve` from binary and stops it by the PID it got.
func startEngine(t *testing.T, binary, root string, env []string) {
	t.Helper()
	serve := exec.Command(binary, "session", "serve", "--root", root)
	serve.Env = env
	if err := serve.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = serve.Process.Kill()
		_, _ = serve.Process.Wait()
	})
	eventuallyTrue(t, "engine endpoint", func() bool {
		_, err := os.Stat(filepath.Join(root, "endpoint.json"))
		return err == nil
	})
}

func binaryVersion(t *testing.T, binary string) string {
	t.Helper()
	output, err := exec.Command(binary, "--version").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(output))
}

// resolved maps each candidate to its answer, "" for null.
func resolved(t *testing.T, r agent.PathResolver, ref string, paths []string) map[string]string {
	t.Helper()
	entries, err := r.Resolve(context.Background(), ref, paths)
	if err != nil || len(entries) != len(paths) {
		t.Fatalf("resolve %q: %v, got %d entries for %d paths", ref, err, len(entries), len(paths))
	}
	out := map[string]string{}
	for _, entry := range entries {
		out[entry.Path] = ""
		if entry.File != nil {
			out[entry.Path] = *entry.File
		}
	}
	return out
}

func expectResolved(t *testing.T, label string, r agent.PathResolver, sessionRef string, want map[string]string) {
	t.Helper()
	if len(want) > protocol.FsResolveCapsMaxPaths {
		t.Fatalf("%s: %d paths, one request takes %d", label, len(want), protocol.FsResolveCapsMaxPaths)
	}
	paths := make([]string, 0, len(want))
	for path := range want {
		paths = append(paths, path)
	}
	var got map[string]string
	deadline := time.Now().Add(10 * time.Second)
	for {
		got = resolved(t, r, sessionRef, paths)
		same := len(got) == len(want)
		for path, file := range want {
			same = same && got[path] == file
		}
		if same {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: got %q, want %q", label, got, want)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// nativeSessionIn creates a session through client and returns its id and attachment.
func nativeSessionIn(t *testing.T, client *session.Client) (string, *session.Attachment) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	attachment, err := client.Attach(ctx, session.Request{Action: "create", Name: "links", Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(attachment.Close)
	go func() {
		for range attachment.Replies() {
		}
	}()
	return attachment.Info.ID, attachment
}

func type_(t *testing.T, attachment *session.Attachment, text string) {
	t.Helper()
	if err := attachment.Send(session.Request{Action: "input", Data: text}); err != nil {
		t.Fatal(err)
	}
}

func TestResolveNativeSession(t *testing.T) {
	h := newResolveHome(t)
	binary := buildAgent(t, h.directory)
	root := filepath.Join(h.directory, "engines")
	startEngine(t, binary, root, h.env())
	version := binaryVersion(t, binary)
	client := &session.Client{Root: root, Version: version, Executable: binary}
	id, attachment := nativeSessionIn(t, client)
	r := agent.PathResolver{Home: h.home, Native: client}

	t.Run("[TC-PDFILE-029] a relative path follows the shell into the directory it moved to", func(t *testing.T) {
		expectResolved(t, "shell at home", r, id, map[string]string{"notes.txt": "notes.txt", "README.md": ""})
		type_(t, attachment, "cd work/project\r")
		expectResolved(t, "shell in project", r, id, map[string]string{
			"README.md":                            "work/project/README.md",
			"src/main.go":                          "work/project/src/main.go",
			"~/notes.txt":                          "notes.txt",
			filepath.Join(h.project, "README.md"):  "work/project/README.md",
			filepath.Join(h.outside, "secret.txt"): "",
			"../../../outside/secret.txt":          "",
			"src":                                  "",
			"missing.go":                           "",
		})
		// Upper case is the same session: the id is a UUID, not a name.
		expectResolved(t, "upper-case id", r, strings.ToUpper(id), map[string]string{"README.md": "work/project/README.md"})
	})

	t.Run("[TC-PDFILE-030] a foreground program in another directory wins over its shell", func(t *testing.T) {
		type_(t, attachment, "sh -c 'cd ../other && exec sleep 30'\r")
		expectResolved(t, "program in other", r, id, map[string]string{"only-here.txt": "work/other/only-here.txt", "README.md": ""})
		type_(t, attachment, "\x03")
		expectResolved(t, "back at the shell", r, id, map[string]string{"only-here.txt": "", "README.md": "work/project/README.md"})
	})

	t.Run("[TC-PDFILE-031] the terminal's foreground is read from /proc when a helper does not say", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("Linux reads the foreground from /proc; elsewhere only the helper can")
		}
		// What an engine that predates activity leaves the agent with: the shell's
		// PID alone. The /proc answer has to agree with the helper's own.
		type_(t, attachment, "sh -c 'cd ../other && exec sleep 30'\r")
		expectResolved(t, "program in other", r, id, map[string]string{"only-here.txt": "work/other/only-here.txt"})
		reply, err := client.Request(context.Background(), session.Request{Action: "list", Activity: true})
		if err != nil || len(reply.Sessions) != 1 || reply.Sessions[0].PID == nil || reply.Sessions[0].Activity == nil {
			t.Fatalf("list: %v %+v", err, reply.Sessions)
		}
		info := reply.Sessions[0]
		if got, want := sys.TerminalForeground(*info.PID), info.Activity.ForegroundPgid; got != want || got == *info.PID {
			t.Errorf("/proc says foreground %d, the helper says %d (shell %d)", got, want, *info.PID)
		}
		if dir := sys.ProcessDir(context.Background(), info.Activity.ForegroundPgid); dir != h.other {
			t.Errorf("foreground directory %q, want %q", dir, h.other)
		}
		type_(t, attachment, "\x03")
	})

	t.Run("[TC-PDFILE-032] an unknown session answers null for everything", func(t *testing.T) {
		var unknown [16]byte
		_, _ = rand.Read(unknown[:])
		hexed := hex.EncodeToString(unknown[:])
		other := hexed[:8] + "-" + hexed[8:12] + "-" + hexed[12:16] + "-" + hexed[16:20] + "-" + hexed[20:]
		for _, ref := range []string{other, "$999999", "links", "-t", ""} {
			got := resolved(t, r, ref, []string{"~/notes.txt", filepath.Join(h.home, "notes.txt")})
			for path, file := range got {
				if file != "" {
					t.Errorf("session %q resolved %q to %q", ref, path, file)
				}
			}
		}
	})
}

// An engine built from origin/main beside this agent: an agent update does not
// restart the helper, so the new agent answers fsResolve for an old engine's sessions.
func TestResolveOldHelper(t *testing.T) {
	legacy := os.Getenv("PDMUX_RESOLVE_MAIN_AGENT")
	if legacy == "" {
		t.Skip("requires an agent built from origin/main in PDMUX_RESOLVE_MAIN_AGENT")
	}
	t.Run("[TC-PDFILE-033] a new agent resolves paths in an old helper's session", func(t *testing.T) {
		h := newResolveHome(t)
		root := filepath.Join(h.directory, "engines")
		startEngine(t, legacy, root, h.env())
		// The old agent made the session; the new one only reads.
		old := &session.Client{Root: root, Version: binaryVersion(t, legacy), Executable: legacy}
		id, attachment := nativeSessionIn(t, old)
		r := agent.PathResolver{Home: h.home, Native: &session.Client{Root: root, Version: "9.9.9"}}
		type_(t, attachment, "cd work/project\r")
		expectResolved(t, "shell in project", r, id, map[string]string{"src/main.go": "work/project/src/main.go"})
		type_(t, attachment, "sh -c 'cd ../other && exec sleep 30'\r")
		expectResolved(t, "program in other", r, id, map[string]string{"only-here.txt": "work/other/only-here.txt"})
		type_(t, attachment, "\x03")
	})
}

func TestResolveTmuxSession(t *testing.T) {
	tmuxBinary, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux is not installed")
	}
	h := newResolveHome(t)
	// ⚠ A PRIVATE SERVER, NAMED, AND NEVER THE ONE THIS SHELL MAY BE INSIDE:
	// without `-L` and with TMUX inherited, tmux would talk to the user's server.
	socket := "pdmux-f1-" + strconv.Itoa(os.Getpid())
	env := append(h.env(), "TMUX_TMPDIR="+h.directory)
	tmux := func(ctx context.Context, args ...string) sys.Result {
		return sys.Run(ctx, tmuxBinary, append([]string{"-L", socket}, args...), sys.Options{Env: env, TimeoutMs: 4000})
	}
	if result := tmux(context.Background(), "new-session", "-d", "-s", "links", "-c", h.project, "-x", "80", "-y", "24"); result.Code != 0 {
		t.Fatal("could not start a private tmux session")
	}
	t.Cleanup(func() { tmux(context.Background(), "kill-server") })
	output := tmux(context.Background(), "display-message", "-p", "-t", "links", "#{session_id}")
	id := strings.TrimSpace(output.Stdout)
	r := agent.PathResolver{Home: h.home, Tmux: tmux}

	t.Run("[TC-PDFILE-034] a tmux session resolves against the pane's current path", func(t *testing.T) {
		expectResolved(t, "started in project", r, id, map[string]string{"src/main.go": "work/project/src/main.go", "only-here.txt": ""})
		tmux(context.Background(), "send-keys", "-t", id, "cd ../other", "Enter")
		expectResolved(t, "moved to other", r, id, map[string]string{"only-here.txt": "work/other/only-here.txt", "src/main.go": ""})
		tmux(context.Background(), "send-keys", "-t", id, "sh -c 'cd ../project && exec sleep 30'", "Enter")
		expectResolved(t, "program in project", r, id, map[string]string{"src/main.go": "work/project/src/main.go"})
		tmux(context.Background(), "send-keys", "-t", id, "C-c", "")
		// A name is not an id: it is refused rather than matched.
		if got := resolved(t, r, "links", []string{"~/notes.txt"}); got["~/notes.txt"] != "" {
			t.Errorf("a session name resolved: %q", got)
		}
	})

	t.Run("[TC-PDFILE-035] the whole request answers within the budget", func(t *testing.T) {
		slow := r
		// A lookup that ignores its deadline, as a helper's socket read can: the
		// budget has to hold without the slow part's cooperation.
		slow.Tmux = func(_ context.Context, args ...string) sys.Result {
			time.Sleep(2 * time.Second)
			return tmux(context.Background(), args...)
		}
		started := time.Now()
		entries, err := slow.Resolve(context.Background(), id, []string{"src/main.go", "~/notes.txt"})
		elapsed := time.Since(started)
		if elapsed > 400*time.Millisecond {
			t.Errorf("answered after %v, the budget is %dms", elapsed, protocol.FsResolveCapsBudgetMs)
		}
		if err == nil {
			t.Error("a late session lookup must prevent the agent from sending these null entries")
		}
		if len(entries) != 2 || entries[0].File != nil || entries[1].File != nil || entries[0].Path != "src/main.go" || entries[1].Path != "~/notes.txt" {
			t.Errorf("a late answer is null for every path, in order: %+v", entries)
		}
	})
}
