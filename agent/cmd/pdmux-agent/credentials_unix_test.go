//go:build linux || darwin

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"

	agentnet "github.com/podosoft-dev/pdmux/agent/internal/net"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

const credentialHost = "00000000-0000-4000-8000-0000000000c1"

// realAgent is the built agent as a process of its own, with a home, a state directory and
// a tmux server of its own, and a stand-in for the server at the other end.
type realAgent struct {
	*testing.T
	binary, home, state, config string
	environment                 []string
	url                         string
	log                         *os.File

	mu     sync.Mutex
	conn   *websocket.Conn
	frames []protocol.UpstreamFrame
	hellos int
	refuse int // answer a connection with this status instead of taking it
	calls  int // connections that were asked for
	// onDial, when set, speaks to a connection instead of the spec, for one that says no hello.
	onDial func(conn *websocket.Conn)
	count  int
	native *session.Client
}

func newRealAgent(t *testing.T) *realAgent {
	t.Helper()
	// Short: a socket's path has little room on macOS.
	base, err := os.MkdirTemp("/tmp", "pdmux-cred-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	if base, err = filepath.EvalSymlinks(base); err != nil {
		t.Fatal(err)
	}
	a := &realAgent{T: t, binary: buildAgent(t, base), home: filepath.Join(base, "h"), state: filepath.Join(base, "s")}
	a.config = filepath.Join(base, "config.json")
	tmux := filepath.Join(base, "t")
	for _, dir := range []string{a.home, a.state, tmux} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		refuse, onDial := a.refuse, a.onDial
		a.calls++
		a.mu.Unlock()
		if refuse != 0 {
			w.WriteHeader(refuse)
			return
		}
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		conn.SetReadLimit(agentnet.ReadLimit)
		if onDial != nil {
			onDial(conn)
			return
		}
		a.mu.Lock()
		a.conn = conn
		a.mu.Unlock()
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			frame, err := decodeUpstream(data)
			if err != nil {
				t.Errorf("a frame the contract rejects: %v", err)
				return
			}
			a.mu.Lock()
			if _, hello := frame.(*protocol.HelloFrame); hello {
				a.hellos++
			}
			a.frames = append(a.frames, frame)
			a.mu.Unlock()
		}
	}))
	t.Cleanup(server.Close)
	a.url = server.URL
	if err := os.WriteFile(a.config, []byte(`{"server":"`+server.URL+`","token":"pdmxa_a-token-of-the-spec","hooks":false}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if name != "TMUX" && !strings.HasPrefix(name, "PDMUX_") && !strings.HasPrefix(name, "XDG_") {
			a.environment = append(a.environment, entry)
		}
	}
	a.environment = append(a.environment, "HOME="+a.home, "SHELL=/bin/sh", "TMUX_TMPDIR="+tmux,
		"PDMUX_STATE_DIR="+a.state, "PDMUX_CONFIG="+a.config, "PDMUX_LOG_LEVEL=debug")
	if a.log, err = os.Create(filepath.Join(base, "log")); err != nil {
		t.Fatal(err)
	}
	a.native = session.LocalClient(a.config, "", a.binary, "")
	root := exec.Command(a.binary, "session", "root", "--config", a.config)
	root.Env = a.environment
	out, err := root.Output()
	if err != nil {
		t.Fatalf("session root: %v", err)
	}
	a.native.Root = strings.TrimSpace(string(out))
	t.Cleanup(func() {
		stopEngines(a.native)
		end := exec.Command("tmux", "kill-server")
		end.Env = a.environment // its own TMUX_TMPDIR, and no TMUX
		_ = end.Run()
		if t.Failed() {
			text, _ := os.ReadFile(a.log.Name())
			t.Logf("the agent's log:\n%s", text)
		}
	})
	return a
}

// decodeUpstream also takes the file frames, which the Go side only ever writes.
func decodeUpstream(data []byte) (protocol.UpstreamFrame, error) {
	var kind struct{ Type protocol.UpstreamType }
	_ = json.Unmarshal(data, &kind)
	var frame protocol.UpstreamFrame
	switch kind.Type {
	case protocol.UpstreamFsFile:
		frame = &protocol.FsFileFrame{}
	case protocol.UpstreamFsChunk:
		frame = &protocol.FsChunkFrame{}
	case protocol.UpstreamFsTransferResult:
		frame = &protocol.FsTransferResultFrame{}
	default:
		return protocol.DecodeUpstream(data)
	}
	return frame, json.Unmarshal(data, frame)
}

// run starts the agent and has it welcomed. The function it returns ends it.
func (a *realAgent) run() (*exec.Cmd, func()) {
	a.Helper()
	a.mu.Lock()
	before := a.hellos
	a.mu.Unlock()
	process := exec.Command(a.binary, "run", "--config", a.config)
	process.Env, process.Dir, process.Stdout, process.Stderr = a.environment, a.home, a.log, a.log
	if err := process.Start(); err != nil {
		a.Fatal(err)
	}
	stop := sync.OnceFunc(func() { _ = process.Process.Signal(syscall.SIGTERM); _ = process.Wait() })
	a.Cleanup(stop)
	a.helloAfter(before)
	return process, stop
}

func (a *realAgent) helloAfter(before int) {
	a.Helper()
	eventuallyTrue(a.T, "a hello", func() bool { a.mu.Lock(); defer a.mu.Unlock(); return a.hellos > before })
	a.send(&protocol.WelcomeFrame{HostID: credentialHost, Config: protocol.NewAgentConfig(), ServerVersion: "0.1.0-spec", TerminalScreenProtocol: 1})
}

func (a *realAgent) send(frame protocol.DownstreamFrame) {
	a.Helper()
	raw, err := protocol.EncodeDownstream(frame)
	if err != nil {
		a.Fatal(err)
	}
	a.mu.Lock()
	conn := a.conn
	a.mu.Unlock()
	if err := conn.Write(context.Background(), websocket.MessageText, raw); err != nil {
		a.Fatal(err)
	}
}

func upstream[T protocol.UpstreamFrame](a *realAgent) (found []T) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, frame := range a.frames {
		if one, ok := frame.(T); ok {
			found = append(found, one)
		}
	}
	return found
}

func (a *realAgent) id() string {
	a.count++
	return "00000000-0000-4000-8000-" + strings.Repeat("0", 9) + string([]byte{byte('0' + a.count/100%10), byte('0' + a.count/10%10), byte('0' + a.count%10)})
}

// give sends a list and waits for its answer.
func (a *realAgent) give(items ...protocol.AgentCredential) []protocol.AgentCredentialItemState {
	a.Helper()
	sync := a.id()
	a.send(&protocol.CredentialsFrame{Credentials: protocol.AgentCredentials{SyncID: sync, Items: append([]protocol.AgentCredential{}, items...)}})
	var got []protocol.AgentCredentialItemState
	eventuallyTrue(a.T, "the answer to the list", func() bool {
		for _, frame := range upstream[*protocol.CredentialStateFrame](a) {
			if frame.State.SyncID == sync {
				got = frame.State.Items
				return true
			}
		}
		return false
	})
	return got
}

func (a *realAgent) env(name, value string) protocol.AgentCredential {
	return protocol.AgentCredential{ID: a.id(), Revision: a.id(), Kind: protocol.CredentialEnv, Name: &name, Value: &value}
}

func (a *realAgent) exec(command string, args ...string) protocol.ExecResult {
	a.Helper()
	frame := protocol.NewAgentExec()
	frame.CommandID, frame.Command, frame.Args, frame.TimeoutMs = a.id(), command, append([]string{}, args...), 20_000
	a.send(&protocol.ExecFrame{Exec: frame})
	var got protocol.ExecResult
	eventuallyTrue(a.T, "the result of "+command, func() bool {
		for _, result := range upstream[*protocol.ExecResultFrame](a) {
			if result.Result.CommandID == frame.CommandID {
				got = result.Result
				return true
			}
		}
		return false
	})
	return got
}

// open opens a session's pane, or a plain shell with no session's name.
func (a *realAgent) open(backend, name string) string {
	a.Helper()
	target := protocol.TerminalTarget{Kind: protocol.TerminalShell, Cols: 80, Rows: 24}
	if name != "" {
		intent := "create"
		target.Kind, target.Backend, target.Intent, target.Session = protocol.TerminalSession, &backend, &intent, &name
	}
	id := a.id()
	a.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalOpen{Type: protocol.TermOpen, TermID: id, Target: target}})
	eventuallyTrue(a.T, "the terminal "+backend+name, func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return slices.ContainsFunc(a.frames, func(frame protocol.UpstreamFrame) bool {
			terminal, ok := frame.(*protocol.TerminalUpstream)
			if !ok {
				return false
			}
			if refused, ok := terminal.Frame.(*protocol.TerminalError); ok && refused.TermID == id {
				a.Errorf("the terminal was refused: %s", refused.Message)
			}
			ready, ok := terminal.Frame.(*protocol.TerminalReady)
			return ok && ready.TermID == id
		})
	})
	return id
}

// typedEnv types `env` into a terminal and returns what it wrote.
func (a *realAgent) typedEnv(term string) string {
	a.Helper()
	path := filepath.Join(a.home, "env-"+a.id())
	a.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalInput{Type: protocol.TermInput, TermID: term, Data: "env > " + path + " && mv " + path + " " + path + ".done\r"}})
	eventuallyTrue(a.T, "env in "+term, func() bool { _, err := os.Stat(path + ".done"); return err == nil })
	text, _ := os.ReadFile(path + ".done")
	_ = os.Remove(path + ".done")
	return string(text)
}

// job runs a script as a detached job and returns its last state.
func (a *realAgent) job(script string) protocol.AgentJobState {
	a.Helper()
	start := protocol.AgentJobStart{JobID: a.id(), Command: "sh", Args: []string{"-c", script}, TimeoutMs: 20_000}
	a.send(&protocol.JobStartFrame{Job: start})
	var got protocol.AgentJobState
	eventuallyTrue(a.T, "the end of a job", func() bool {
		for _, frame := range upstream[*protocol.JobStateFrame](a) {
			if frame.Job.JobID == start.JobID && frame.Job.State != protocol.JobRunning {
				got = frame.Job
				return true
			}
		}
		return false
	})
	return got
}

// nowhere fails when a secret is in a file of the agent's, its log or an argument of any
// process. except are the paths that are meant to hold it.
func (a *realAgent) nowhere(secret string, except ...string) {
	a.Helper()
	files, restore := 0, false
	base := filepath.Dir(a.home)
	if !strings.HasPrefix(a.native.Root, base+string(filepath.Separator)) {
		a.Fatalf("the engine's folder %s is not looked at", a.native.Root)
	}
	_ = filepath.WalkDir(base, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() || path == a.binary || slices.Contains(except, path) {
			return nil
		}
		files++
		restore = restore || entry.Name() == "restore.json"
		if content, _ := os.ReadFile(path); bytes.Contains(content, []byte(secret)) {
			a.Errorf("the value is in %s", path)
		}
		return nil
	})
	if files < 4 || !restore {
		a.Errorf("only %d files were looked at, restore.json %t", files, restore)
	}
	arguments, err := exec.Command("ps", "-axww", "-o", "args").Output()
	if err != nil || !bytes.Contains(arguments, []byte(a.native.Root)) {
		a.Errorf("the processes were not listed: %v", err)
	}
	if bytes.Contains(arguments, []byte(secret)) {
		a.Error("the value is an argument of a process")
	}
}

func TestCredentialsOfARealAgent(t *testing.T) {
	const secret = "sentinel-5b1f0c-value"
	t.Run("[TC-PDAGENT-550][TC-PDAGENT-551][TC-PDAGENT-555] new native sessions, commands and jobs have it, open ones and tmux do not, and it is nowhere else", func(t *testing.T) {
		a := newRealAgent(t)
		_, stop := a.run()
		if hello := upstream[*protocol.HelloFrame](a)[0].Hello.Credentials; hello == nil || !hello.Env {
			t.Fatalf("the hello says %+v", hello)
		}
		line := "SPEC_KEY=" + secret + "\n"
		a.give()
		before := a.open("native", "before")
		if strings.Contains(a.typedEnv(before), "SPEC_KEY") {
			t.Fatal("it was there before it was given")
		}
		item := a.env("SPEC_KEY", secret)
		if got := a.give(item); len(got) != 1 || got[0].State != "applied" || got[0].Revision != item.Revision || got[0].Code != nil {
			t.Fatalf("the answer is %+v", got)
		}

		after := a.open("native", "after")
		if !strings.Contains(a.typedEnv(after), line) {
			t.Error("a new native session does not have it")
		}
		if got := a.exec("sh", "-c", `[ "$SPEC_KEY" = sentinel-5b1f0c-"value" ] && echo yes`); got.Stdout != "yes\n" {
			t.Errorf("a command does not have it: %+v", got)
		}
		if got := a.job(`[ "$SPEC_KEY" = sentinel-5b1f0c-"value" ] && echo yes`); got.Stdout != "yes\n" {
			t.Errorf("a job does not have it: %+v", got)
		}

		if strings.Contains(a.typedEnv(before), "SPEC_KEY") {
			t.Error("an open session was given it")
		}
		if strings.Contains(a.typedEnv(a.open("", "")), "SPEC_KEY") {
			t.Error("a plain shell was given it")
		}
		if _, err := exec.LookPath("tmux"); err == nil {
			withoutTmux(a)
		} else {
			t.Log("without tmux: its part was not looked at")
		}
		a.nowhere(secret)

		// Taken away: what is open keeps it, nothing new gets it.
		if got := a.give(); len(got) != 1 || got[0].ID != item.ID || got[0].State != "removed" || got[0].Revision != item.Revision {
			t.Errorf("the answer to its removal is %+v", got)
		}
		if strings.Contains(a.typedEnv(a.open("native", "later")), "SPEC_KEY") {
			t.Error("a session opened after its removal has it")
		}
		if got := a.exec("env"); strings.Contains(got.Stdout, "SPEC_KEY") {
			t.Error("a command after its removal has it")
		}
		if got := a.job("env"); strings.Contains(got.Stdout, "SPEC_KEY") {
			t.Error("a job after its removal has it")
		}
		if !strings.Contains(a.typedEnv(after), line) {
			t.Error("the session that had it lost it")
		}
		a.give(item)
		stop()
		a.nowhere(secret)
	})
}

// withoutTmux checks that no tmux session is given SPEC_KEY, whoever starts the server.
func withoutTmux(a *realAgent) {
	a.Helper()
	// A command starts it here: what the server has, every later session has.
	if got := a.exec("tmux", "new-session", "-d", "-s", "made"); got.ExitCode != 0 {
		a.Fatalf("tmux: %+v", got)
	}
	if got := a.exec("sh", "-c", "tmux show-environment -g; tmux show-environment -t made"); got.ExitCode != 0 || strings.Contains(got.Stdout, "SPEC_KEY") {
		a.Errorf("the tmux server was given it: %+v", got)
	}
	if strings.Contains(a.typedEnv(a.open("tmux", "opened")), "SPEC_KEY") {
		a.Error("a tmux session was given it")
	}
}

func (a *realAgent) file(path, value string) protocol.AgentCredential {
	replace := false
	return protocol.AgentCredential{ID: a.id(), Revision: a.id(), Kind: protocol.CredentialFile, Path: &path, Replace: &replace, Value: &value}
}

func (a *realAgent) there(path string) bool {
	_, err := os.Lstat(filepath.Join(a.home, path))
	return err == nil
}

// view asks the file viewer and the downloads for a file, and says what they gave.
func (a *realAgent) view(path string) (gave [3]string) {
	a.Helper()
	read, get := a.id(), a.id()
	a.send(&protocol.FsReadFrame{RequestID: read, Path: path})
	a.send(&protocol.FsGetFrame{RequestID: get, Path: path})
	info, err := os.Lstat(filepath.Join(a.home, path))
	if err != nil {
		a.Fatal(err)
	}
	transfer := protocol.FsTransferRequest{RequestID: a.id(), TransferID: a.id(), EntryID: a.id(), Action: "read", Path: path,
		Size: int(info.Size()), Modified: info.ModTime().UTC().Format(time.RFC3339Nano)}
	a.send(&protocol.FsTransferFrame{Transfer: transfer})
	eventuallyTrue(a.T, "the viewer's answers", func() bool {
		answers := 0
		for _, frame := range upstream[*protocol.FsFileFrame](a) {
			if frame.File.RequestID == read {
				answers++
				gave[0] = strings.Join(frame.File.Lines, "\n")
			}
		}
		for _, frame := range upstream[*protocol.FsChunkFrame](a) {
			if frame.Chunk.RequestID == get {
				answers++
				gave[1] = frame.Chunk.Data
			}
		}
		for _, frame := range upstream[*protocol.FsTransferResultFrame](a) {
			if frame.Result.RequestID == transfer.RequestID {
				answers++
				gave[2] = frame.Result.Data
			}
		}
		return answers == 3
	})
	return gave
}

func TestCredentialFilesOfARealAgent(t *testing.T) {
	const secret = "sentinel-77ab31-value"

	t.Run("[TC-PDAGENT-551][TC-PDAGENT-556][TC-PDAGENT-561] a file is written, is for no reader and is nowhere else", func(t *testing.T) {
		a := newRealAgent(t)
		_, stop := a.run()
		if hello := upstream[*protocol.HelloFrame](a)[0].Hello.Credentials; hello == nil || !hello.File {
			t.Fatalf("the hello says %+v", hello)
		}
		a.open("native", "one") // an engine, whose files are looked at too
		item := a.file(".tool/auth.json", secret)
		if got := a.give(item); len(got) != 1 || got[0].State != "applied" {
			t.Fatalf("the answer is %+v", got)
		}
		path := filepath.Join(a.home, ".tool/auth.json")
		if got := a.exec("sh", "-c", `[ "$(cat ~/.tool/auth.json)" = sentinel-77ab31-"value" ] && echo yes`); got.Stdout != "yes\n" {
			t.Errorf("a command does not read it: %+v", got)
		}
		for name, link := range map[string]func(string, string) error{"sym": os.Symlink, "hard": os.Link} {
			if err := link(path, filepath.Join(a.home, name)); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(a.home, "other"), []byte("ordinary"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := a.view("other"); slices.Contains(got[:], "") {
			t.Fatalf("a reader shows no file, so it is not tested: %q", got)
		}
		for _, name := range []string{".tool/auth.json", "sym", "hard"} {
			if got := a.view(name); got != [3]string{} {
				t.Errorf("%s was handed out: %q", name, got)
			}
		}
		stop()
		a.nowhere(secret, path, filepath.Join(a.home, "hard"))
		first := upstream[*protocol.HelloFrame](a)[0].Hello.Credentials.Held
		if first == nil || len(*first) != 0 {
			t.Errorf("a host that was given nothing says it holds %v", first)
		}
		a.run()
		hellos := upstream[*protocol.HelloFrame](a)
		held := hellos[len(hellos)-1].Hello.Credentials.Held
		if held == nil || len(*held) != 1 || (*held)[0] != (protocol.AgentCredentialHeld{ID: item.ID, Revision: item.Revision}) {
			t.Errorf("the next agent says it holds %v", held)
		}
		if got := a.view(".tool/auth.json"); got != [3]string{} {
			t.Errorf("an agent that started again handed it out: %q", got)
		}
	})

	t.Run("[TC-PDAGENT-562][TC-PDAGENT-555] a deleted host loses all of it, and one that is only refused or replaced nothing", func(t *testing.T) {
		a := newRealAgent(t)
		_, stop := a.run()
		a.give(a.file("auth", secret), a.env("SPEC_KEY", secret))
		drop := func(code websocket.StatusCode) {
			a.mu.Lock()
			conn := a.conn
			a.mu.Unlock()
			_ = conn.Close(code, "")
		}

		// The token is no longer taken: said on the open connection, then to each new one.
		a.mu.Lock()
		a.refuse, a.calls = http.StatusUnauthorized, 0
		a.mu.Unlock()
		drop(protocol.AgentCloseTokenRevoked)
		stop()
		again := exec.Command(a.binary, "run", "--config", a.config)
		again.Env, again.Dir, again.Stdout, again.Stderr = a.environment, a.home, a.log, a.log
		if err := again.Start(); err != nil {
			t.Fatal(err)
		}
		eventuallyTrue(t, "a refused connection", func() bool { a.mu.Lock(); defer a.mu.Unlock(); return a.calls > 0 })
		_ = again.Process.Signal(syscall.SIGTERM)
		_ = again.Wait()
		if !a.there("auth") {
			t.Fatal("a refused token took the file away")
		}

		a.mu.Lock()
		a.refuse = 0
		a.mu.Unlock()
		a.run()
		a.give(a.file("other", secret))
		if a.there("auth") || !a.there("other") {
			t.Fatal("the list was not applied")
		}
		drop(protocol.AgentCloseHostDeleted)
		eventuallyTrue(t, "the file to go", func() bool { return !a.there("other") })
	})

	t.Run("[TC-PDAGENT-555] the connection that tries out an update touches nothing", func(t *testing.T) {
		a := newRealAgent(t)
		path := filepath.Join(a.home, "auth")
		given := make(chan error, 1)
		a.onDial = func(conn *websocket.Conn) {
			for _, frame := range []protocol.DownstreamFrame{
				&protocol.WelcomeFrame{HostID: credentialHost, Config: protocol.NewAgentConfig(), ServerVersion: "0.1.0-spec"},
				&protocol.CredentialsFrame{Credentials: protocol.AgentCredentials{SyncID: a.id(), Items: []protocol.AgentCredential{a.file("auth", secret)}}},
			} {
				raw, err := protocol.EncodeDownstream(frame)
				if err != nil {
					given <- err
					return
				}
				_ = conn.Write(context.Background(), websocket.MessageText, raw)
			}
			_, said, _ := conn.Read(context.Background())
			if len(said) != 0 {
				t.Errorf("it said %s", said)
			}
			given <- nil
		}
		verify := exec.Command(a.binary, "verify", "--config", a.config)
		verify.Env, verify.Dir = a.environment, a.home
		if out, err := verify.CombinedOutput(); err != nil || !bytes.Contains(out, []byte("verified")) {
			t.Fatalf("verify: %v: %s", err, out)
		}
		if err := <-given; err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(path); err == nil {
			t.Error("it wrote the file")
		}
		if left, _ := os.ReadDir(filepath.Join(a.state, "credentials")); len(left) != 0 {
			t.Errorf("it left %v", left)
		}
	})
}
