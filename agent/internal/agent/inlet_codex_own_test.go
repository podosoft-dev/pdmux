//go:build !windows

package agent

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/codexown"
	"github.com/podosoft-dev/pdmux/agent/internal/codexown/codexfake"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// ownCodex is a server of one Codex's own, that way leads to.
type ownCodex struct {
	*testing.T
	home   string
	way    codexWay
	server *exec.Cmd
}

func newOwnCodex(t *testing.T, mode string) *ownCodex {
	t.Helper()
	// Not t.TempDir, whose path can be longer than a socket's may be.
	root, err := os.MkdirTemp("/tmp", "pdmux-own-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	was := codexown.Root
	codexown.Root = root
	t.Cleanup(func() { codexown.Root = was })
	o := &ownCodex{T: t, home: filepath.Join(root, "home")}
	program, socket := filepath.Join(root, "codex"), filepath.Join(codexown.Dir(), "7-ab.sock")
	transcript := filepath.Join(o.home, "sessions", "rollout.jsonl")
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, err := range []error{
		os.MkdirAll(filepath.Dir(transcript), 0o700), os.Mkdir(codexown.Dir(), 0o700), os.Symlink(self, program),
		os.WriteFile(filepath.Join(o.home, "mode"), []byte(mode), 0o600), os.WriteFile(transcript, []byte("{}\n"), 0o600),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	o.server = exec.Command(program, "app-server", "--listen", "unix://"+socket)
	o.server.Env = []string{"CODEX_HOME=" + o.home, "GOCOVERDIR=" + root}
	if err := o.server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = o.server.Process.Kill(); _ = o.server.Wait() })
	waitUntil(t, "the socket", func() bool { _, err := os.Stat(socket); return err == nil })
	waitUntil(t, "the server in the process table", func() bool { return codexSocket(o.server.Process.Pid) == socket })
	o.way = codexWay{key: activity.NativeKey(inletNative), program: program, home: o.home, thread: inletTalk, pid: 600, transcript: transcript, socket: socket}
	return o
}

func (o *ownCodex) read(name string) string {
	data, _ := os.ReadFile(filepath.Join(o.home, name))
	return string(data)
}

// queued asks the server what waits there.
func (o *ownCodex) queued() string {
	o.Helper()
	server, stop, err := startCodexServer(o.way)
	if err != nil {
		o.Fatal(err)
	}
	defer stop(o.Context(), true)
	if err := server.hello(o.Context()); err != nil {
		o.Fatal(err)
	}
	id, err := server.find(o.Context(), inletTalk, func(codexQueued) bool { return true })
	if err != nil {
		o.Fatal(err)
	}
	return id
}

func TestInletCodexOwn(t *testing.T) {
	t.Run("[TC-PDCOORD-393] [TC-PDCOORD-400] a Codex with a server of its own is given the words there, at once and out of sight", func(t *testing.T) {
		o := newOwnCodex(t, "")
		c := codexInlets{}
		began := time.Now()
		if got := c.give(t.Context(), o.way, "one", inletWords, shown); got != local.InletTaken || time.Since(began) > time.Second {
			t.Errorf("%s after %s", got, time.Since(began))
		}
		var taken codexfake.Queued
		if err := json.Unmarshal([]byte(o.read("taken")), &taken); err != nil || taken != (codexfake.Queued{Thread: inletTalk, ID: "one", Text: inletWords}) {
			t.Errorf("took %q", o.read("taken"))
		}
		// No other app-server for it, and its own runs on.
		if starts := o.read("starts"); strings.Count(starts, "\n") != 1 || strings.Contains(starts, "build") {
			t.Errorf("started %q", starts)
		}
		if err := o.server.Process.Signal(syscall.Signal(0)); err != nil || o.queued() != "" {
			t.Errorf("the server: %v", err)
		}
	})

	t.Run("[TC-PDCOORD-393] what it does not take is taken out of its queue again", func(t *testing.T) {
		for mode, want := range map[string]string{"holds": local.InletLater, "lost": local.InletLater} {
			o := newOwnCodex(t, mode)
			c := codexInlets{takes: 100 * time.Millisecond}
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			if got := c.give(ctx, o.way, "one", inletWords, shown); got != want || o.queued() != "" {
				t.Errorf("%s: %s with %q queued", mode, got, o.queued())
			}
			cancel()
			if len(c.left.ids()) != 0 {
				t.Errorf("%s: still looked for", mode)
			}
		}
	})

	t.Run("[TC-PDCOORD-402] when only the way to its server is gone, the words go once through the queue in its home", func(t *testing.T) {
		o, f := newOwnCodex(t, ""), newCodexFake(t, "fine")
		if err := os.Remove(o.way.socket); err != nil {
			t.Fatal(err)
		}
		way := f.way
		way.socket = o.way.socket
		ctx, cancel := context.WithCancel(t.Context())
		looked := make(chan struct{})
		go func() {
			// Codex's own look at its queue.
			defer close(looked)
			for ctx.Err() == nil && f.read("queue") == "" {
				time.Sleep(5 * time.Millisecond)
			}
			f.write("queue", "")
		}()
		c := codexInlets{takes: 5 * time.Second}
		if got := c.give(t.Context(), way, "one", inletWords, shown); got != local.InletTaken {
			t.Errorf("%s", got)
		}
		cancel()
		<-looked
		if did := f.read("did"); strings.Count(did, "add") != 1 || o.read("taken") != "" {
			t.Errorf("did %q, and the server took %q", did, o.read("taken"))
		}
		f.ended()
	})

	t.Run("[TC-PDCOORD-402] what may have been taken when the connection broke is not given again", func(t *testing.T) {
		for _, linked := range []bool{true, false} {
			o, f := newOwnCodex(t, "breaks"), newCodexFake(t, "fine")
			way := o.way
			way.program, way.home = f.way.program, f.way.home
			c := codexInlets{}
			got := c.give(t.Context(), way, "one", inletWords, func() bool {
				if !linked {
					_ = os.Remove(way.socket)
				}
				return true
			})
			if got != local.InletUnsure || strings.Count(o.read("taken"), "\n") != 1 || strings.Contains(f.read("did"), "add") {
				t.Errorf("linked %v: %s, taken %q, did %q", linked, got, o.read("taken"), f.read("did"))
			}
		}
	})

	t.Run("[TC-PDCOORD-393] what was left in a server that ended is found in its home", func(t *testing.T) {
		// Its queue is a file, and it speaks over its standard input.
		f := newCodexFake(t, "fine")
		way := f.way
		way.socket = filepath.Join(f.dir, "gone.sock")
		c := codexInlets{}
		f.write("queue", "q-one one\n")
		path := filepath.Join(t.TempDir(), codexLeftFile)
		left, _ := json.Marshal(map[string]codexGiven{"one": {At: time.Now().UnixMilli(), Program: way.program, Home: way.home, Thread: inletTalk, Transcript: way.transcript, Socket: way.socket}})
		if err := os.WriteFile(path, left, 0o600); err != nil {
			t.Fatal(err)
		}
		told := ""
		c.keepLeft(path, func(id string, taken bool) error {
			if !taken {
				told = id
			}
			return nil
		})
		c.settleLeft(t.Context(), "one")
		if told != "one" || f.read("queue") != "" || len(c.left.ids()) != 0 {
			t.Errorf("told %q, queued %q", told, f.read("queue"))
		}
	})

	t.Run("[TC-PDCOORD-399] a conversation the terminal may have left is given nothing, though its server still has it", func(t *testing.T) {
		o := newOwnCodex(t, "")
		h := newInletHost(t, "codex", "")
		h.inlets.lines = nil
		h.inlets.codex = newCodexInlets(h.inlets.store, nil)
		h.inlets.codex.known = map[string]codexWay{"native:" + inletNative: o.way}
		h.inlets.codex.same = func(int, string) bool { return true }
		h.inlets.codex.version = func(context.Context, string) string { return codexInletSince }
		waitUntil(t, "the version", func() bool { return h.inlets.codex.newEnough(o.way.program) })
		touch := h.inlets.touch("native:" + inletNative)
		touch.closed = time.Now().Add(time.Hour).UnixMilli()
		h.want("one", "INLET_GONE", 0)
		if asked := o.read("asked"); asked != "" {
			t.Errorf("asked %q", asked)
		}
		touch.closed = 0
		h.want("two", "ok", 0)
		if !strings.Contains(o.read("taken"), `"two"`) {
			t.Errorf("took %q", o.read("taken"))
		}
		// Left between the look at the terminal and the moment the words go.
		for id, leaves := range map[string]func(){
			"three": func() {
				h.inlets.mu.Lock()
				defer h.inlets.mu.Unlock()
				touch.closed = time.Now().Add(time.Hour).UnixMilli()
			},
			"four": func() { h.record("codex", 600, "another-conversation") },
		} {
			h.inlets.codex.same = func(int, string) bool { leaves(); return true }
			h.want(id, "INLET_GONE", 0)
			if strings.Contains(o.read("taken"), id) || len(h.inlets.codex.left.ids()) != 0 {
				t.Errorf("%s: took %q", id, o.read("taken"))
			}
			touch.closed = 0
			h.record("codex", 600, inletTalk)
		}
	})

	t.Run("[TC-PDCOORD-401] the server is found by the process that the hooks name", func(t *testing.T) {
		o := newOwnCodex(t, "")
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		c := newCodexInlets(store, nil)
		c.version = func(context.Context, string) string { return codexInletSince }
		c.same = func(int, string) bool { return true }
		c.home = func(int) string { return "" }
		c.program = func(int) string { return o.way.program }
		pid := o.server.Process.Pid
		if err := store.Write(o.way.key, activity.HookRecord{Adapter: "codex", State: activity.StateIdle, PID: pid, Conversation: inletTalk, ConversationTranscript: o.way.transcript, At: time.Now().UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "a way in", func() bool { _, ok := c.ready(t.Context(), "native:"+inletNative, inletTalk); return ok })
		if way, _ := c.ready(t.Context(), "native:"+inletNative, inletTalk); way.socket != o.way.socket {
			t.Errorf("%+v", way)
		}
	})
}

func TestCodexChatStart(t *testing.T) {
	t.Run("[TC-PDCOORD-394] [TC-PDCOORD-397] a chat's Codex is started with what was chosen, by the agent where it can", func(t *testing.T) {
		for _, test := range []struct {
			name, chat, pinned string
			program            string
			byChat             bool
			want               string
		}{
			{"with a server", "/opt/it's here/pdmux-agent", "", "codex", true, `'/opt/it'\''s here/pdmux-agent' codex-chat codex -m m1 -c model_reasoning_effort=high --sandbox read-only --ask-for-approval on-request`},
			{"one that pdmux installed", "/a/pdmux-agent", "/x y/codex", "codex", true, `/a/pdmux-agent codex-chat '/x y/codex' -m m1 -c model_reasoning_effort=high --sandbox read-only --ask-for-approval on-request`},
			{"where there is none", "", "", "codex", true, "codex -m m1 -c model_reasoning_effort=high --sandbox read-only --ask-for-approval on-request --no-daemon"},
			{"not by a chat", "/a/pdmux-agent", "", "codex", false, "codex -m m1 -c model_reasoning_effort=high --sandbox read-only --ask-for-approval on-request"},
		} {
			session := &scripted{looks: []dispatchLook{at("shell", ""), at("shell", ""), at("idle", "codex")}}
			d := quick()
			d.codexChat = test.chat
			d.pinned = func(string) string { return test.pinned }
			command := protocol.AgentDispatch{Action: "start", Program: &test.program, Model: new("m1"), Effort: new("high"), PermissionMode: "default"}
			if test.byChat {
				command.ExpectedProfile = command.Program
			}
			_, err := d.run(t.Context(), session, command)
			codeIs(t, err, "ok")
			if len(session.writes) == 0 || session.writes[0] != test.want {
				t.Errorf("%s: %q, want %q", test.name, session.writes, test.want)
			}
		}
	})
}
