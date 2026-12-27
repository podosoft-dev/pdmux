//go:build linux || darwin

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

// shortLocalDir is a folder with a short path: a unix socket's path is at most 104
// bytes on macOS, and tmux puts its own socket two folders below TMUX_TMPDIR.
func shortLocalDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "pda")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

// answersAt is whether the agent takes calls at the socket. The file is there a moment earlier:
// bind makes it, and only listen has a call taken.
func answersAt(path string) bool {
	connection, err := net.Dial("unix", path)
	if err != nil {
		return false
	}
	_ = connection.Close()
	return true
}

// apartFromTmux is a folder of the test's own that tmux looks for its server in,
// empty until the test starts one there.
//
// ⚠ A PRIVATE SERVER, NEVER THE PERSON'S, also in a test that starts none: run
// from a tmux pane, the test process is in a session of the person's server, and
// the lookup would find it. tmux reads TMUX before TMUX_TMPDIR, so the test's
// own TMUX goes first.
func apartFromTmux(t *testing.T) string {
	t.Helper()
	dir := shortLocalDir(t)
	t.Setenv("TMUX", "")
	os.Unsetenv("TMUX")
	t.Setenv("TMUX_TMPDIR", dir)
	return dir
}

// sleeperScript starts a `sleep` and writes its pid: a process whose parent is the
// shell, as a command typed in a terminal is.
func sleeperScript(pidFile string) string {
	return fmt.Sprintf("sleep 60 & echo $! > %s; wait", pidFile)
}

func readPid(t *testing.T, file string) int {
	t.Helper()
	var pid int
	waitUntil(t, "the child's pid", func() bool {
		data, err := os.ReadFile(file)
		if err != nil {
			return false
		}
		pid, err = strconv.Atoi(strings.TrimSpace(string(data)))
		return err == nil && pid > 0
	})
	return pid
}

func TestLocalSessionLookup(t *testing.T) {
	t.Run("[TC-PDAGENT-184] finds a process's tmux session on the agent's own tmux server, and none outside it", func(t *testing.T) {
		tmux, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is not installed")
		}
		// Every call below names the socket as well.
		dir := apartFromTmux(t)
		socket := filepath.Join(dir, fmt.Sprintf("tmux-%d", os.Getuid()), "default")
		run := func(args ...string) string {
			t.Helper()
			command := exec.Command(tmux, append([]string{"-S", socket}, args...)...)
			command.Env = append(os.Environ(), "TMUX_TMPDIR="+dir)
			out, err := command.CombinedOutput()
			if err != nil {
				t.Fatalf("tmux %v: %v %s", args, err, out)
			}
			return strings.TrimSpace(string(out))
		}
		if err := os.MkdirAll(filepath.Dir(socket), 0o700); err != nil {
			t.Fatal(err)
		}
		run("new-session", "-d", "-s", "first", sleeperScript(filepath.Join(dir, "first.pid")))
		t.Cleanup(func() { _ = exec.Command(tmux, "-S", socket, "kill-server").Run() })
		run("new-session", "-d", "-s", "second", sleeperScript(filepath.Join(dir, "second.pid")))
		if !strings.HasPrefix(socket, dir) {
			t.Fatalf("the socket %s is not in the private folder", socket)
		}
		first, second := readPid(t, filepath.Join(dir, "first.pid")), readPid(t, filepath.Join(dir, "second.pid"))
		firstID, secondID := run("display-message", "-p", "-t", "first", "#{session_id}"), run("display-message", "-p", "-t", "second", "#{session_id}")

		for pid, want := range map[int]string{first: firstID, second: secondID} {
			session, ok, _ := lookupLocalSession(context.Background(), nil, pid)
			if !ok || session.Backend != "tmux" || local.SessionKey(session) != want {
				t.Errorf("pid %d: %+v %v, want tmux %s", pid, session, ok, want)
			}
		}
		if session, ok, _ := lookupLocalSession(context.Background(), nil, os.Getpid()); ok {
			t.Errorf("the test process resolved to %+v", session)
		}
	})

	t.Run("[TC-PDAGENT-185] finds a process's native session from the engine's shell", func(t *testing.T) {
		dir := apartFromTmux(t)
		pidFile := filepath.Join(dir, "native.pid")
		shell := exec.Command("sh", "-c", sleeperScript(pidFile))
		if err := shell.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = shell.Process.Kill(); _ = shell.Wait() })
		child := readPid(t, pidFile)
		t.Cleanup(func() {
			if process, err := os.FindProcess(child); err == nil {
				_ = process.Kill()
			}
		})
		shellPid := shell.Process.Pid
		natives := listerOf(nativeSession.Info{ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", PID: &shellPid})
		session, ok, _ := lookupLocalSession(context.Background(), natives, child)
		if !ok || session.Backend != "native" || local.SessionKey(session) != "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" {
			t.Errorf("%+v %v, want the native session", session, ok)
		}
		if session, ok, _ := lookupLocalSession(context.Background(), natives, os.Getpid()); ok {
			t.Errorf("the test process resolved to %+v", session)
		}
	})
}

func TestLocalLookupCost(t *testing.T) {
	t.Run("[TC-PDAGENT-200] reads only the caller's own parents, one process each", func(t *testing.T) {
		dir := apartFromTmux(t)
		pidFile := filepath.Join(dir, "native.pid")
		shell := exec.Command("sh", "-c", sleeperScript(pidFile))
		if err := shell.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = shell.Process.Kill(); _ = shell.Wait() })
		child := readPid(t, pidFile)
		t.Cleanup(func() {
			if process, err := os.FindProcess(child); err == nil {
				_ = process.Kill()
			}
		})
		var asked []int
		real := localParentOf
		localParentOf = func(pid int) (int, bool) {
			asked = append(asked, pid)
			return real(pid)
		}
		t.Cleanup(func() { localParentOf = real })

		shellPid := shell.Process.Pid
		natives := listerOf(nativeSession.Info{ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", PID: &shellPid})
		if _, ok, _ := lookupLocalSession(context.Background(), natives, child); !ok {
			t.Fatal("the child's session was not found")
		}
		if len(asked) != 1 || asked[0] != child {
			t.Errorf("read the parents of %v, want only the caller's (%d): the walk stops at its session's shell", asked, child)
		}
		asked = nil
		if _, ok, _ := lookupLocalSession(context.Background(), natives, os.Getpid()); ok {
			t.Fatal("the test process resolved to a session")
		}
		if len(asked) == 0 || len(asked) > 64 {
			t.Errorf("an outside caller read %d processes, want its parent chain only", len(asked))
		}
	})
}

type fixedLister struct{ infos []nativeSession.Info }

func (f fixedLister) Request(context.Context, nativeSession.Request) (nativeSession.Reply, error) {
	return nativeSession.Reply{Sessions: f.infos}, nil
}

func listerOf(infos ...nativeSession.Info) nativeLister { return fixedLister{infos: infos} }

// localHarness is an agent with a local endpoint whose callers all run in `$3`.
func localHarness(t *testing.T, wait time.Duration, found *protocol.LocalSession) (*harness, string) {
	t.Helper()
	path := filepath.Join(shortLocalDir(t), "state", local.SocketName)
	h := start(t, func(options *Options) {
		options.LocalSocket = path
		options.LocalAnswerWait = wait
		options.LocalSessions = func(context.Context, int) (protocol.LocalSession, bool, bool) {
			if found == nil {
				return protocol.LocalSession{}, false, true
			}
			return *found, true, true
		}
	})
	h.welcome(nil)
	waitUntil(t, "the local socket", func() bool { return answersAt(path) })
	return h, path
}

func tmuxSession(id string) *protocol.LocalSession {
	return &protocol.LocalSession{Backend: "tmux", TmuxID: &id}
}

func localFrames(h *harness) []*protocol.LocalFrame {
	var frames []*protocol.LocalFrame
	for _, frame := range h.session.sent() {
		if local, ok := frame.(*protocol.LocalFrame); ok {
			frames = append(frames, local)
		}
	}
	return frames
}

func ask(path string, request local.Request) chan local.Response {
	answer := make(chan local.Response, 1)
	go func() {
		response, err := local.Ask(context.Background(), path, request)
		if err != nil {
			response = local.Refuse("ASK_FAILED", err.Error())
		}
		answer <- response
	}()
	return answer
}

func TestLocalRequests(t *testing.T) {
	t.Run("[TC-PDAGENT-186] asks the server as the session it found, and hands back the server's answer", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		answer := ask(path, local.Request{Op: "claimCheck", ClaimCheck: &protocol.LocalClaimCheck{Repo: "org/app", Paths: []string{"src/**"}}})
		waitUntil(t, "the local frame", func() bool { return len(localFrames(h)) == 1 })
		frame := localFrames(h)[0].Local
		if frame.Op != "claimCheck" || frame.Session.Backend != "tmux" || *frame.Session.TmuxID != "$3" || frame.ClaimCheck == nil || frame.ClaimCheck.Repo != "org/app" {
			t.Fatalf("frame %+v", frame)
		}
		owner := "api"
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{
			RequestID: frame.RequestID, Op: "claimCheck", Code: "ok",
			ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: []protocol.LocalClaimOverlap{{ClaimID: testHostID, Stage: "plan", Owner: owner, Pairs: []protocol.LocalClaimPair{}}}},
		}})
		response := <-answer
		if response.Code != "ok" || response.ClaimCheck == nil || len(response.ClaimCheck.Overlaps) != 1 || local.SessionKey(*response.Session) != "$3" {
			t.Errorf("response %+v", response)
		}

		refused := ask(path, local.Request{Op: "claimSet", ClaimSet: &protocol.LocalClaimSet{Repo: "org/app", Paths: []string{}, Stage: "plan"}})
		waitUntil(t, "the second frame", func() bool { return len(localFrames(h)) == 2 })
		second := localFrames(h)[1].Local
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: second.RequestID, Op: "claimSet", Code: "CLAIM_LIMIT_REACHED", Message: "too many"}})
		if response := <-refused; response.Code != "CLAIM_LIMIT_REACHED" || response.Message != "too many" {
			t.Errorf("refusal %+v", response)
		}
	})

	t.Run("[TC-PDAGENT-186] refuses, without asking the server, a caller in another session than it names", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		response := <-ask(path, local.Request{Op: "claimRelease", Session: "$4", ClaimRelease: &protocol.LocalClaimRelease{Repo: "org/app"}})
		if response.Code != local.CodeSessionMismatch {
			t.Errorf("code %q", response.Code)
		}
		same := ask(path, local.Request{Op: "claimRelease", Session: "$3", ClaimRelease: &protocol.LocalClaimRelease{Repo: "org/app"}})
		waitUntil(t, "the frame of the matching session", func() bool { return len(localFrames(h)) == 1 })
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: localFrames(h)[0].Local.RequestID, Op: "claimRelease", Code: "CLAIM_NOT_FOUND"}})
		if response := <-same; response.Code != "CLAIM_NOT_FOUND" {
			t.Errorf("matching session: %q", response.Code)
		}
		if frames := localFrames(h); len(frames) != 1 {
			t.Errorf("%d frame(s) sent, want only the matching one", len(frames))
		}
	})

	t.Run("[TC-PDAGENT-186] refuses, without asking the server, a caller outside every session and a request past the contract", func(t *testing.T) {
		h, path := localHarness(t, waitFor, nil)
		if response := <-ask(path, local.Request{Op: "claimCheck", ClaimCheck: &protocol.LocalClaimCheck{Repo: "org/app", Paths: []string{}}}); response.Code != local.CodeNotInSession {
			t.Errorf("outside: %q", response.Code)
		}
		h2, path2 := localHarness(t, waitFor, tmuxSession("$3"))
		many := make([]string, 51)
		for i := range many {
			many[i] = fmt.Sprintf("src/%d/**", i)
		}
		if response := <-ask(path2, local.Request{Op: "claimCheck", ClaimCheck: &protocol.LocalClaimCheck{Repo: "org/app", Paths: many}}); response.Code != local.CodeRequestInvalid {
			t.Errorf("past the contract: %q", response.Code)
		}
		time.Sleep(100 * time.Millisecond)
		if len(localFrames(h)) != 0 || len(localFrames(h2)) != 0 {
			t.Error("a refused request reached the server")
		}
	})

	t.Run("[TC-PDAGENT-187] says the server does not support it when no answer comes, without hanging", func(t *testing.T) {
		h, path := localHarness(t, 300*time.Millisecond, tmuxSession("$3"))
		started := time.Now()
		response := <-ask(path, local.Request{Op: "claimCheck", ClaimCheck: &protocol.LocalClaimCheck{Repo: "org/app", Paths: []string{}}})
		if response.Code != local.CodeServerUnsupported || !strings.Contains(response.Message, "does not support it") {
			t.Errorf("response %+v", response)
		}
		if elapsed := time.Since(started); elapsed > 2*time.Second {
			t.Errorf("took %s", elapsed)
		}
		if len(localFrames(h)) != 1 {
			t.Error("the request did not reach the server")
		}
		// A late answer finds nobody waiting and changes nothing.
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: localFrames(h)[0].Local.RequestID, Op: "claimCheck", Code: "ok"}})
	})

	t.Run("[TC-PDAGENT-187] answers a waiting caller at once when the connection drops", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		started := time.Now()
		answer := ask(path, local.Request{Op: "claimCheck", ClaimCheck: &protocol.LocalClaimCheck{Repo: "org/app", Paths: []string{}}})
		waitUntil(t, "the local frame", func() bool { return len(localFrames(h)) == 1 })
		h.session.conn.CloseNow()
		if response := <-answer; response.Code != local.CodeNotConnected {
			t.Errorf("code %q", response.Code)
		}
		if elapsed := time.Since(started); elapsed > 2*time.Second {
			t.Errorf("took %s", elapsed)
		}
	})
}

func checkRequest() local.Request {
	return local.Request{Op: "claimCheck", ClaimCheck: &protocol.LocalClaimCheck{Repo: "org/app", Paths: []string{}}}
}

func TestLocalSilentServer(t *testing.T) {
	t.Run("[TC-PDAGENT-201] after one unanswered request, says at once that the server does not support it, until the next connection", func(t *testing.T) {
		h, path := localHarness(t, 300*time.Millisecond, tmuxSession("$3"))
		if response := <-ask(path, checkRequest()); response.Code != local.CodeServerUnsupported {
			t.Fatalf("first request: %q", response.Code)
		}
		started := time.Now()
		response := <-ask(path, checkRequest())
		if response.Code != local.CodeServerUnsupported || !strings.Contains(response.Message, "does not support it") {
			t.Errorf("second request: %+v", response)
		}
		if elapsed := time.Since(started); elapsed > 150*time.Millisecond {
			t.Errorf("the second request waited %s for a server known not to answer", elapsed)
		}
		if frames := localFrames(h); len(frames) != 1 {
			t.Errorf("%d local frames sent, want only the first", len(frames))
		}

		h.reconnect()
		answer := ask(path, checkRequest())
		waitUntil(t, "a request on the new connection", func() bool { return len(localFrames(h)) == 1 })
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: localFrames(h)[0].Local.RequestID, Op: "claimCheck", Code: "ok"}})
		if response := <-answer; response.Code != "ok" {
			t.Errorf("after reconnecting: %q", response.Code)
		}
	})

	t.Run("[TC-PDAGENT-201] never takes a server that answered on this connection for an old one", func(t *testing.T) {
		h, path := localHarness(t, 300*time.Millisecond, tmuxSession("$3"))
		answer := ask(path, checkRequest())
		waitUntil(t, "the first frame", func() bool { return len(localFrames(h)) == 1 })
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: localFrames(h)[0].Local.RequestID, Op: "claimCheck", Code: "ok"}})
		<-answer
		if response := <-ask(path, checkRequest()); response.Code != local.CodeServerUnsupported {
			t.Fatalf("an unanswered request: %q", response.Code)
		}
		<-ask(path, checkRequest())
		if frames := localFrames(h); len(frames) != 3 {
			t.Errorf("%d local frames sent, want 3: a slow answer from a server that answers is not silence", len(frames))
		}
	})
}

func TestLocalFreshSession(t *testing.T) {
	answerWith := func(h *harness, index int, code string) {
		h.t.Helper()
		waitUntil(h.t, fmt.Sprintf("local frame %d", index+1), func() bool { return len(localFrames(h)) > index })
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: localFrames(h)[index].Local.RequestID, Op: "claimCheck", Code: code}})
	}
	// settle waits out the beat that follows the welcome, then forgets it.
	settle := func(h *harness) {
		h.t.Helper()
		waitUntil(h.t, "the first heartbeat", func() bool {
			for _, frame := range h.session.sent() {
				if _, ok := frame.(*protocol.HeartbeatFrame); ok {
					return true
				}
			}
			return false
		})
		h.session.forget()
	}
	// order lists what the agent sent: "beat" or "local".
	order := func(h *harness) []string {
		var kinds []string
		for _, frame := range h.session.sent() {
			switch frame.(type) {
			case *protocol.HeartbeatFrame:
				kinds = append(kinds, "beat")
			case *protocol.LocalFrame:
				kinds = append(kinds, "local")
			}
		}
		return kinds
	}

	t.Run("[TC-PDAGENT-202] a session the server has not heard of yet: one fresh beat, then one more question", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		settle(h)
		answer := ask(path, checkRequest())
		answerWith(h, 0, "CLAIM_SESSION_NOT_FOUND")
		answerWith(h, 1, "ok")
		if response := <-answer; response.Code != "ok" {
			t.Errorf("code %q", response.Code)
		}
		if got := strings.Join(order(h), ","); got != "local,beat,local" {
			t.Errorf("frames %s: want one heartbeat between the two questions", got)
		}
	})

	t.Run("[TC-PDCOORD-162] a note command of a session opened a moment ago: one fresh beat, then the same question once more, and no third", func(t *testing.T) {
		to := "$3"
		request := local.Request{Op: "noteSend", NoteSend: &protocol.LocalNoteSend{To: protocol.LocalNoteTarget{TmuxID: &to}, Text: "hi"}}
		for _, second := range []string{"ok", "NOTE_SESSION_NOT_FOUND"} {
			h, path := localHarness(t, waitFor, tmuxSession("$3"))
			settle(h)
			answer := ask(path, request)
			answerWith(h, 0, "NOTE_SESSION_NOT_FOUND")
			answerWith(h, 1, second)
			if response := <-answer; response.Code != second {
				t.Errorf("code %q, want %q", response.Code, second)
			}
			time.Sleep(200 * time.Millisecond)
			if got := strings.Join(order(h), ","); got != "local,beat,local" {
				t.Errorf("then %s: frames %s", second, got)
			}
			if first, again := localFrames(h)[0].Local.NoteSend, localFrames(h)[1].Local.NoteSend; *again.To.TmuxID != *first.To.TmuxID || again.Text != first.Text {
				t.Errorf("asked again for something else: %+v", again)
			}
		}
	})

	t.Run("[TC-PDCOORD-201] nothing is sent after the caller was told that time ran out: the note would be left with nobody to hear it", func(t *testing.T) {
		to := "$3"
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var late atomic.Bool
		h := start(t, func(options *Options) {
			options.LocalAnswerWait = waitFor
			options.LocalSessions = func(context.Context, int) (protocol.LocalSession, bool, bool) { return *tmuxSession("$3"), true, true }
			deps := *options.HeartbeatDeps
			// The look at the sessions that outlasts the caller's time.
			deps.Sessions = func(context.Context) collect.SessionReading {
				if late.Load() {
					cancel()
				}
				return collect.SessionReading{}
			}
			options.HeartbeatDeps = &deps
		})
		h.welcome(nil)
		settle(h)
		late.Store(true)
		answer := make(chan local.Response, 1)
		go func() {
			answer <- h.agent.answerLocal(ctx, local.Peer{}, local.Request{Op: "noteSend", NoteSend: &protocol.LocalNoteSend{To: protocol.LocalNoteTarget{TmuxID: &to}, Text: "hi"}})
		}()
		answerWith(h, 0, "NOTE_SESSION_NOT_FOUND")
		if response := <-answer; response.Code != local.CodeTimeout {
			t.Errorf("code %q", response.Code)
		}
		time.Sleep(200 * time.Millisecond)
		if frames := localFrames(h); len(frames) != 1 {
			t.Errorf("%d questions sent, want 1", len(frames))
		}
	})

	t.Run("[TC-PDAGENT-202] asks only once more: a second not-found is the answer", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		answer := ask(path, checkRequest())
		answerWith(h, 0, "CLAIM_SESSION_NOT_FOUND")
		answerWith(h, 1, "CLAIM_SESSION_NOT_FOUND")
		if response := <-answer; response.Code != "CLAIM_SESSION_NOT_FOUND" {
			t.Errorf("code %q", response.Code)
		}
		time.Sleep(200 * time.Millisecond)
		if frames := localFrames(h); len(frames) != 2 {
			t.Errorf("%d questions sent, want 2", len(frames))
		}
	})

	t.Run("[TC-PDAGENT-202] any other refusal is answered as it is, without a beat or a second question", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		settle(h)
		answer := ask(path, checkRequest())
		answerWith(h, 0, "CLAIM_LIMIT_REACHED")
		if response := <-answer; response.Code != "CLAIM_LIMIT_REACHED" {
			t.Errorf("code %q", response.Code)
		}
		time.Sleep(200 * time.Millisecond)
		if got := strings.Join(order(h), ","); got != "local" {
			t.Errorf("frames %s, want only the question", got)
		}
	})
}

func TestLocalGrantCheck(t *testing.T) {
	grantCheck := func(grant string) local.Request {
		return local.Request{Op: "grantCheck", GrantCheck: &protocol.LocalGrantCheck{Grant: grant}}
	}

	t.Run("[TC-PDAGENT-203] asks the server every time and keeps no answer: held, then not held once the server says so", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		for i, held := range []bool{true, true, false} {
			answer := ask(path, grantCheck("push-main"))
			waitUntil(t, "the grant check frame", func() bool { return len(localFrames(h)) == i+1 })
			frame := localFrames(h)[i].Local
			if frame.Op != "grantCheck" || frame.GrantCheck == nil || frame.GrantCheck.Grant != "push-main" || *frame.Session.TmuxID != "$3" {
				t.Fatalf("frame %+v", frame)
			}
			h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: frame.RequestID, Op: "grantCheck", Code: "ok", GrantCheck: &protocol.LocalGrantCheckResult{Held: held}}})
			response := <-answer
			if response.Code != "ok" || response.GrantCheck == nil || response.GrantCheck.Held != held {
				t.Fatalf("question %d: %+v, want held=%v", i+1, response, held)
			}
		}
	})

	t.Run("[TC-PDAGENT-203] refuses, without asking, a name past the contract and a caller naming another session", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		if response := <-ask(path, grantCheck("Push Main")); response.Code != local.CodeRequestInvalid {
			t.Errorf("a name past the pattern: %+v", response)
		}
		other := grantCheck("push-main")
		other.Session = "$4"
		if response := <-ask(path, other); response.Code != local.CodeSessionMismatch {
			t.Errorf("another session's grant: %+v", response)
		}
		if frames := localFrames(h); len(frames) != 0 {
			t.Errorf("%d frames sent to the server, want none", len(frames))
		}
	})
}

func TestLocalNoteSent(t *testing.T) {
	t.Run("[TC-PDCOORD-171] hands the server's word on sent notes, a reply's target and the receiver through whole", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		id, at, idle := testHostID, "2026-12-14T10:07:00.000Z", "idle"
		exchanges := []struct {
			request local.Request
			result  protocol.AgentLocalResult
		}{
			{
				local.Request{Op: "noteSent", NoteSent: &protocol.LocalNoteSent{IDs: &[]string{id}}},
				protocol.AgentLocalResult{Op: "noteSent", Code: "ok", NoteSent: &protocol.LocalNoteSentResult{Notes: []protocol.LocalNoteFate{{ID: id, ToName: "web", ToHost: "build-02", CreatedAt: at, Fate: "read", At: &at}}}},
			},
			{
				local.Request{Op: "noteSend", NoteSend: &protocol.LocalNoteSend{To: protocol.LocalNoteTarget{NoteID: &id}, Text: "yes"}},
				protocol.AgentLocalResult{Op: "noteSend", Code: "ok", NoteSend: &protocol.LocalNoteSendResult{ID: id, Receiver: &protocol.LocalNoteReceiver{Name: "web", HostLabel: "build-02", State: &idle, Connected: true, Told: true}}},
			},
			{
				local.Request{Op: "noteList", NoteList: &protocol.LocalNoteList{}},
				protocol.AgentLocalResult{Op: "noteList", Code: "ok", NoteList: &protocol.LocalNoteListResult{Notes: []protocol.LocalNote{}, Unread: 1, More: 1, NewestAt: &at}},
			},
		}
		for i, exchange := range exchanges {
			answer := ask(path, exchange.request)
			waitUntil(t, "the note frame", func() bool { return len(localFrames(h)) == i+1 })
			frame := localFrames(h)[i].Local
			sent, _ := json.Marshal([]any{frame.Op, frame.NoteSent, frame.NoteSend})
			want, _ := json.Marshal([]any{exchange.request.Op, exchange.request.NoteSent, exchange.request.NoteSend})
			if string(sent) != string(want) {
				t.Errorf("frame %d carries %s, want %s", i, sent, want)
			}
			exchange.result.RequestID = frame.RequestID
			h.session.send(&protocol.LocalResultFrame{Result: exchange.result})
			response := <-answer
			got, _ := json.Marshal([]any{response.Code, response.NoteSent, response.NoteSend, response.NoteList})
			want, _ = json.Marshal([]any{"ok", exchange.result.NoteSent, exchange.result.NoteSend, exchange.result.NoteList})
			if string(got) != string(want) {
				t.Errorf("answer %d %s, want %s", i, got, want)
			}
		}
	})
}

func TestLocalNotes(t *testing.T) {
	t.Run("[TC-PDAGENT-237] asks the server for a session's notes as that session, and hands back each answer", func(t *testing.T) {
		h, path := localHarness(t, waitFor, tmuxSession("$3"))
		unreadOnly, none, to := true, 0, "$4"
		requests := []local.Request{
			{Op: "noteList", NoteList: &protocol.LocalNoteList{UnreadOnly: &unreadOnly, Limit: &none}},
			{Op: "noteAck", NoteAck: &protocol.LocalNoteAck{IDs: []string{testHostID}}},
			{Op: "noteSend", NoteSend: &protocol.LocalNoteSend{To: protocol.LocalNoteTarget{TmuxID: &to}, Text: "wait for me"}},
		}
		results := []protocol.AgentLocalResult{
			{Op: "noteList", Code: "ok", NoteList: &protocol.LocalNoteListResult{Notes: []protocol.LocalNote{}, Unread: 2, More: 2}},
			{Op: "noteAck", Code: "ok", NoteAck: &protocol.LocalNoteAckResult{Marked: 1}},
			{Op: "noteSend", Code: "ok", NoteSend: &protocol.LocalNoteSendResult{ID: testHostID}},
		}
		for i, request := range requests {
			answer := ask(path, request)
			select {
			case early := <-answer:
				t.Fatalf("answered %d without asking: %+v", i, early)
			case <-time.After(300 * time.Millisecond):
			}
			waitUntil(t, "the note frame", func() bool { return len(localFrames(h)) == i+1 })
			frame := localFrames(h)[i].Local
			if frame.Op != request.Op || *frame.Session.TmuxID != "$3" {
				t.Fatalf("frame %d %+v", i, frame)
			}
			sent, _ := json.Marshal([]any{frame.NoteList, frame.NoteAck, frame.NoteSend})
			want, _ := json.Marshal([]any{request.NoteList, request.NoteAck, request.NoteSend})
			if string(sent) != string(want) {
				t.Errorf("frame %d carries %s, want %s", i, sent, want)
			}
			result := results[i]
			result.RequestID = frame.RequestID
			h.session.send(&protocol.LocalResultFrame{Result: result})
			response := <-answer
			got, _ := json.Marshal([]any{response.Code, response.NoteList, response.NoteAck, response.NoteSend})
			want, _ = json.Marshal([]any{"ok", result.NoteList, result.NoteAck, result.NoteSend})
			if string(got) != string(want) || local.SessionKey(*response.Session) != "$3" {
				t.Errorf("answer %d %s, want %s", i, got, want)
			}
		}
	})
}
