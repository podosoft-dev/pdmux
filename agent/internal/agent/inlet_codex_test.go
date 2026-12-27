//go:build !windows

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
)

// codexFake is a program named codex whose queue is the file "queue" of its home, one line of id
// and client id for each submission, and which lists one submission on a page. The file "mode"
// says what goes wrong, and only the first app-server does it when it is a "once".
type codexFake struct {
	t   *testing.T
	dir string
	way codexWay
}

func newCodexFake(t *testing.T, mode string) *codexFake {
	t.Helper()
	dir := t.TempDir()
	f := &codexFake{t: t, dir: dir, way: codexWay{program: filepath.Join(dir, "codex"), home: dir, thread: inletTalk, pid: 600, transcript: filepath.Join(dir, "sessions", "rollout.jsonl")}}
	script := `#!/bin/sh
cd '` + dir + `' || exit 1
mode=$(cat mode)
case $mode in *once*) echo fine > mode;; esac
echo $$ >> pids
# What it leaves behind holds its output open.
leave() { sleep 60 & echo $! >> pids; }
hang() { leave; wait; }
case $mode in deaf) hang;; esac
n=0
while IFS= read -r line; do
  case "$line" in *'"initialized"'*) continue;; esac
  n=$((n+1))
  case "$line" in
  *'"initialize"'*)
    case $mode in
    mute) hang;;
    leaves) leave; echo "{\"id\":$n,\"error\":{\"code\":1}}";;
    *) echo "{\"id\":$n,\"result\":{}}";;
    esac;;
  *queue/add*)
    id=${line#*'"clientUserMessageId":"'}; id=${id%%'"'*}
    echo add >> did
    case $mode in *unheard*) hang;; esac
    [ "$mode" = "once taken" ] || echo "q-$id $id" >> queue
    case $mode in *taken*) printf '{"item":{"type":"UserMessage","client_id":"%s"}}\n' "$id" >> sessions/rollout.jsonl;; esac
    case $mode in *lost*|*taken*) hang;; esac
    echo "{\"id\":$n,\"result\":{\"queuedSubmission\":{\"id\":\"q-$id\",\"clientUserMessageId\":\"$id\"}}}";;
  *queue/list*)
    echo list >> did
    [ "$mode" = blind ] && hang
    at=${line#*'"cursor":"'}; [ "$at" = "$line" ] && at=1 || at=${at%%'"'*}
    row=$(sed -n "${at}p" queue); next=$(sed -n "$((at+1))p" queue)
    data=; [ -n "$row" ] && data="{\"id\":\"${row% *}\",\"clientUserMessageId\":\"${row#* }\"}"
    cursor=null; [ -n "$next" ] && cursor="\"$((at+1))\""
    echo "{\"id\":$n,\"result\":{\"data\":[$data],\"nextCursor\":$cursor}}";;
  *queue/delete*)
    id=${line#*'"queuedSubmissionId":"'}; id=${id%%'"'*}
    echo delete >> did
    case $mode in *stuck*) hang;; esac
    if grep -q "^$id " queue; then grep -v "^$id " queue > left; mv left queue; echo "{\"id\":$n,\"result\":{\"deleted\":true}}"
    else echo "{\"id\":$n,\"result\":{\"deleted\":false}}"; fi;;
  esac
done
`
	for name, text := range map[string]string{"mode": mode, "queue": "", "did": "", "pids": "", "sessions/rollout.jsonl": "{}\n"} {
		f.write(name, text)
	}
	if err := os.WriteFile(f.way.program, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, pid := range f.alive() {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	return f
}

func (f *codexFake) write(name, text string) {
	f.t.Helper()
	path := filepath.Join(f.dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		f.t.Fatal(err)
	}
}

func (f *codexFake) read(name string) string {
	data, _ := os.ReadFile(filepath.Join(f.dir, name))
	return string(data)
}

// alive are the processes of the fake that still run.
func (f *codexFake) alive() (pids []int) {
	for _, word := range strings.Fields(f.read("pids")) {
		if pid, err := strconv.Atoi(word); err == nil && pid > 1 && syscall.Kill(pid, 0) == nil {
			pids = append(pids, pid)
		}
	}
	return pids
}

// ended checks that no process of the fake is left.
func (f *codexFake) ended() {
	f.t.Helper()
	if f.read("pids") == "" {
		f.t.Error("no app-server ran")
	}
	waitUntil(f.t, "the end of every process of the app-server", func() bool { return len(f.alive()) == 0 })
}

// give is c.give within, and how it ended.
func (f *codexFake) give(c *codexInlets, within time.Duration, text string) string {
	f.t.Helper()
	ctx, cancel := context.WithTimeout(f.t.Context(), within)
	defer cancel()
	began := time.Now()
	got := c.give(ctx, f.way, "one", text, shown)
	if took := time.Since(began); took > within+1500*time.Millisecond {
		f.t.Errorf("it took %s of %s", took, within)
	}
	return got
}

func TestInletCodexEnds(t *testing.T) {
	t.Run("[TC-PDCOORD-342] an app-server that hangs holds the session no longer than the dispatch, and nothing of it stays", func(t *testing.T) {
		// More than a pipe holds, for one that reads nothing.
		long := strings.Repeat("🚀", 40_000)
		for mode, want := range map[string]string{"deaf": local.InletGone, "mute": local.InletGone, "leaves": local.InletGone, "unheard": local.InletUnsure, "blind": local.InletUnsure, "stuck": local.InletUnsure} {
			t.Run(mode, func(t *testing.T) {
				// Written before any other of these starts a program: a file open for writing does not run.
				f := newCodexFake(t, mode)
				t.Parallel()
				// The fake reads the long line a byte at a time, which on macOS can take longer
				// than the 300 ms the agent gives an app-server to take a text.
				takes := 300 * time.Millisecond
				if runtime.GOOS == "darwin" {
					takes = 1500 * time.Millisecond
				}
				if got := f.give(&codexInlets{takes: takes}, 3*time.Second, long); got != want {
					t.Errorf("%s, want %s", got, want)
				}
				f.ended()
			})
		}
	})

	t.Run("[TC-PDCOORD-342] one line that nobody reads does not hold the dispatch", func(t *testing.T) {
		in, out, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer in.Close()
		defer out.Close()
		server := &codexServer{in: struct{ io.WriteCloser }{out}, answers: make(chan codexAnswered)}
		ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer cancel()
		began := time.Now()
		if err := server.ask(ctx, "thread/queue/add", strings.Repeat("x", 1<<20), nil); err == nil || time.Since(began) > 5*time.Second {
			t.Errorf("%v after %s", err, time.Since(began))
		}
	})

	t.Run("[TC-PDCOORD-342] a dispatch that is called off still takes its text out of the queue", func(t *testing.T) {
		f := newCodexFake(t, "fine")
		ctx, cancel := context.WithCancel(t.Context())
		go func() {
			for !strings.Contains(f.read("did"), "list") {
				time.Sleep(10 * time.Millisecond)
			}
			cancel()
		}()
		c := codexInlets{takes: time.Minute}
		if got := c.give(ctx, f.way, "one", inletWords, shown); got != local.InletLater || f.read("queue") != "" {
			t.Errorf("%s with %q queued", got, f.read("queue"))
		}
	})
}

func TestInletCodexLeft(t *testing.T) {
	t.Run("[TC-PDCOORD-342] a text whose answer was lost is found by its id and taken out again", func(t *testing.T) {
		for mode, want := range map[string]string{"once lost": local.InletLater, "once stuck": local.InletLater, "once taken": local.InletTaken, "once unheard": local.InletUnsure} {
			t.Run(mode, func(t *testing.T) {
				// Written before any other of these starts a program: a file open for writing does not run.
				f := newCodexFake(t, mode)
				t.Parallel()
				// Another's, on the first page.
				f.write("queue", "q-other other\n")
				if got := f.give(&codexInlets{takes: 300 * time.Millisecond}, 6*time.Second, inletWords); got != want {
					t.Errorf("%s, want %s", got, want)
				}
				if got := f.read("queue"); got != "q-other other\n" {
					t.Errorf("queued %q", got)
				}
				f.ended()
			})
		}
	})

	t.Run("[TC-PDCOORD-342] a text on a later page of the queue still waits", func(t *testing.T) {
		f := newCodexFake(t, "fine")
		f.write("queue", "q-a a\nq-b b\n")
		if got := f.give(&codexInlets{takes: 300 * time.Millisecond}, 10*time.Second, inletWords); got != local.InletLater {
			t.Error(got)
		}
		if got := f.read("queue"); got != "q-a a\nq-b b\n" {
			t.Errorf("queued %q", got)
		}
	})

	t.Run("[TC-PDCOORD-342] what could not be taken out then is taken out when Codex answers again", func(t *testing.T) {
		f := newCodexFake(t, "lost")
		type word struct {
			id    string
			taken bool
		}
		told := make(chan word, 4)
		c := codexInlets{takes: 300 * time.Millisecond}
		path := filepath.Join(t.TempDir(), codexLeftFile)
		c.keepLeft(path, func(id string, taken bool) error { told <- word{id, taken}; return nil })
		c.left.first = 20 * time.Millisecond
		ctx, cancel := context.WithCancel(t.Context())
		swept := make(chan struct{})
		go func() { defer close(swept); c.sweepLeft(ctx) }()
		defer func() { cancel(); <-swept }()
		// The recovery of the dispatch itself finds an app-server that says nothing.
		go func() {
			for !strings.Contains(f.read("did"), "add") {
				time.Sleep(5 * time.Millisecond)
			}
			f.write("mode", "mute")
		}()
		if got := f.give(&c, 3*time.Second, inletWords); got != local.InletUnsure {
			t.Fatal(got)
		}
		kept, err := os.ReadFile(path)
		if err != nil || !strings.Contains(string(kept), `"one"`) || strings.Contains(string(kept), "build") {
			t.Errorf("%v: kept %q", err, kept)
		}
		f.write("mode", "fine")
		// The app-server started before that still hangs, until it is given up.
		select {
		case got := <-told:
			if got != (word{"one", false}) {
				t.Errorf("told %v", got)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("nobody was told")
		}
		waitUntil(t, "an empty file", func() bool { return len(c.left.ids()) == 0 })
		if got := f.read("queue"); got != "" {
			t.Errorf("queued %q", got)
		}
	})

	t.Run("[TC-PDCOORD-342] a text in no queue is looked for again only for a while", func(t *testing.T) {
		f := newCodexFake(t, "fine")
		c := codexInlets{}
		for age, stays := range map[time.Duration]int{0: 1, 2 * codexLate: 0} {
			if err := c.left.add("one", codexGiven{At: time.Now().Add(-age).UnixMilli(), Program: f.way.program, Home: f.dir, Thread: inletTalk}); err != nil {
				t.Fatal(err)
			}
			c.left.release("one")
			c.settleLeft(t.Context(), "one")
			if got := len(c.left.ids()); got != stays {
				t.Errorf("after %s: %d stay, want %d", age, got, stays)
			}
		}
	})

	t.Run("[TC-PDCOORD-345] an agent that ended before Codex answered neither loses the text nor hands it over twice", func(t *testing.T) {
		for name, test := range map[string]struct {
			queue, transcript, code string
			adds                    int
		}{
			// Codex did not look at its queue yet: out, and then given anew.
			"still queued": {queue: "q-one one\n", code: "INLET_LATER", adds: 1},
			"taken":        {transcript: `{"item":{"client_id":"one"}}` + "\n", code: "ok"},
			"not known":    {code: "INLET_UNSURE"},
		} {
			t.Run(name, func(t *testing.T) {
				f := newCodexFake(t, "fine")
				f.write("queue", test.queue)
				from := int64(len(f.read("sessions/rollout.jsonl")))
				f.write("sessions/rollout.jsonl", f.read("sessions/rollout.jsonl")+test.transcript)
				dir := t.TempDir()
				ledger := filepath.Join(dir, inletFile)
				// What the agent before this one wrote before it ended.
				before := inletLedger{path: ledger}
				if err := before.hand("one", "one-1", "native:"+inletNative, activity.NativeKey(inletNative)); err != nil {
					t.Fatal(err)
				}
				left, _ := json.Marshal(map[string]codexGiven{"one": {At: time.Now().UnixMilli(), Program: f.way.program, Home: f.dir, Thread: inletTalk, Transcript: f.way.transcript, From: from}})
				if err := os.WriteFile(filepath.Join(dir, codexLeftFile), left, 0o600); err != nil {
					t.Fatal(err)
				}
				h := newInletHost(t, "codex", ledger)
				h.inlets.lines = nil
				h.inlets.codex = newCodexInlets(h.inlets.store, nil)
				h.inlets.codex.takes = 100 * time.Millisecond
				h.inlets.codex.keepLeft(filepath.Join(dir, codexLeftFile), h.inlets.ledger.settle)
				h.inlets.codex.known = map[string]codexWay{"native:" + inletNative: {key: activity.NativeKey(inletNative), program: f.way.program, home: f.dir, thread: inletTalk, pid: 600, transcript: f.way.transcript}}
				h.inlets.codex.same = func(int, string) bool { return true }
				h.inlets.codex.version = func(context.Context, string) string { return codexInletSince }
				waitUntil(t, "the version", func() bool { return h.inlets.codex.newEnough(f.way.program) })
				h.want("one", test.code, 0)
				if adds := strings.Count(f.read("did"), "add"); adds != test.adds {
					t.Errorf("%d added, want %d", adds, test.adds)
				}
				if got := f.read("queue"); got != "" {
					t.Errorf("queued %q", got)
				}
			})
		}
	})

	t.Run("[TC-PDCOORD-345] an agent looks at its start for what the one before it left in a queue", func(t *testing.T) {
		f := newCodexFake(t, "fine")
		f.write("queue", "q-one one\n")
		dir := t.TempDir()
		t.Setenv("PDMUX_STATE_DIR", dir)
		t.Setenv("HOME", t.TempDir())
		ledger := inletLedger{path: filepath.Join(dir, inletFile)}
		if err := ledger.hand("one", "one-1", "native:"+inletNative, "key"); err != nil {
			t.Fatal(err)
		}
		left, _ := json.Marshal(map[string]codexGiven{"one": {At: time.Now().UnixMilli(), Program: f.way.program, Home: f.dir, Thread: inletTalk}})
		if err := os.WriteFile(filepath.Join(dir, codexLeftFile), left, 0o600); err != nil {
			t.Fatal(err)
		}
		h := start(t, func(options *Options) { options.LedgerStore, options.LinkStore = nil, nil })
		waitUntil(t, "nothing left", func() bool { return len(h.agent.inlets.codex.left.ids()) == 0 })
		if _, went, err := h.agent.inlets.ledger.get("one"); went || err != nil || f.read("queue") != "" {
			t.Errorf("went %v, %v, queued %q", went, err, f.read("queue"))
		}
	})

	t.Run("[TC-PDCOORD-342] a transcript names what was taken, wherever it stands and not in a text", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "rollout.jsonl")
		mark := `"client_id":"one"`
		for name, test := range map[string]struct {
			text string
			from int64
			want bool
		}{
			"across two pieces": {strings.Repeat("x", 64<<10-5) + mark, 0, true},
			"before it":         {mark + "\n", int64(len(mark)), false},
			"another":           {`"client_id":"one more"`, 0, false},
			"in a text":         {`{"text":"\"client_id\":\"one\""}`, 0, false},
		} {
			if err := os.WriteFile(path, []byte(test.text), 0o600); err != nil {
				t.Fatal(err)
			}
			if got := codexTook(path, test.from, "one"); got != test.want {
				t.Errorf("%s: %v", name, got)
			}
		}
	})
}

// TestInletCodexNamed is the program that TestInletCodexProgram runs under the name codex.
func TestInletCodexNamed(t *testing.T) {
	if os.Getenv("PDMUX_TEST_NAMED") == "" {
		t.Skip("run by TestInletCodexProgram")
	}
	time.Sleep(time.Minute)
}

func TestInletCodexProgram(t *testing.T) {
	t.Run("[TC-PDCOORD-342] the Codex asked for its version is the one that runs, not the one on the PATH", func(t *testing.T) {
		// This program itself: a system's own (sleep) can be one that runs under its name alone.
		self, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		binary, err := os.ReadFile(self)
		if err != nil {
			t.Fatal(err)
		}
		dir := t.TempDir()
		other := filepath.Join(dir, "other")
		running := filepath.Join(dir, "codex")
		if err := os.Mkdir(other, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{running, filepath.Join(other, "codex")} {
			if err := os.WriteFile(path, binary, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		t.Setenv("PATH", other)
		command := &exec.Cmd{Path: running, Args: []string{"codex", "-test.run=^TestInletCodexNamed$"}, Env: []string{codexHome + "=" + other, "PDMUX_TEST_NAMED=1"}}
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = command.Process.Kill(); _ = command.Wait() }()
		pid := command.Process.Pid
		waitUntil(t, "the program", func() bool { return codexProgram(pid) != "" })
		want, _ := filepath.EvalSymlinks(running)
		if got, _ := filepath.EvalSymlinks(codexProgram(pid)); got != want {
			t.Errorf("runs %q, want %q", got, want)
		}
		if got := codexHomeAt(pid); got != other {
			t.Errorf("home %q", got)
		}
		if !codexSame(pid, running) {
			t.Error("not the same program")
		}
		if _, err := os.Stat(fmt.Sprintf("/proc/%d/exe", pid)); err != nil {
			t.Skip("this system does not say which file a process runs")
		}
		// An update: another file in its place, and the old one runs on.
		if err := os.WriteFile(running+".new", binary, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(running+".new", running); err != nil {
			t.Fatal(err)
		}
		if codexSame(pid, running) {
			t.Error("the updated file is taken for the one that runs")
		}
	})

	t.Run("[TC-PDCOORD-342] a Codex that was updated under way is not given prompts", func(t *testing.T) {
		f := newCodexFake(t, "fine")
		h := newInletHost(t, "codex", "")
		c := newCodexInlets(h.inlets.store, nil)
		same := true
		c.version = func(context.Context, string) string { return codexInletSince }
		c.program = func(int) string { return f.way.program }
		c.home = func(int) string { return "/its/home" }
		c.same = func(pid int, program string) bool { return same && pid == 600 && program == f.way.program }
		if err := h.inlets.store.Write(activity.NativeKey(inletNative), activity.HookRecord{Adapter: "codex", State: activity.StateIdle, PID: 600, Conversation: inletTalk, ConversationTranscript: f.way.transcript, At: time.Now().UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "a way in", func() bool { _, ok := c.ready(t.Context(), "native:"+inletNative, inletTalk); return ok })
		if way, _ := c.ready(t.Context(), "native:"+inletNative, inletTalk); way.home != "/its/home" || way.transcript != f.way.transcript {
			t.Errorf("%+v", way)
		}
		same = false
		if _, ok := c.ready(t.Context(), "native:"+inletNative, inletTalk); ok {
			t.Error("still ready")
		}
	})

	t.Run("[TC-PDCOORD-342] another file of the same time is asked for its version again", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "codex")
		asked := 0
		c := codexInlets{version: func(context.Context, string) string {
			asked++
			return []string{"0.179.0", codexInletSince}[min(asked, 2)-1]
		}}
		at := time.Unix(499162500, 0)
		put := func(text string) {
			if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Chtimes(path, at, at); err != nil {
				t.Fatal(err)
			}
		}
		put("old")
		_ = c.newEnough(path)
		waitUntil(t, "the old version", func() bool {
			c.mu.Lock()
			defer c.mu.Unlock()
			for _, known := range c.versions {
				return known != nil
			}
			return false
		})
		if c.newEnough(path) {
			t.Fatal("the old one is new enough")
		}
		put("newer")
		waitUntil(t, "the new version", func() bool { return c.newEnough(path) })
	})
}
