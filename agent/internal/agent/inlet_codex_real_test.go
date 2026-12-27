//go:build !windows

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/check"
	"github.com/podosoft-dev/pdmux/agent/internal/codexown"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/usage"
)

// realCodex is the real Codex in a tmux server, a home and a folder of the test's own, with a
// stand-in for the model: no login, and nothing of the person's is read or written.
// PDMUX_TEST_CODEX names the CLI and PDMUX_TEST_AGENT a build of this agent, which is both the
// command that starts Codex and its hooks'.
type realCodex struct {
	*testing.T
	*Agent
	root, work, tmux string
	mu               sync.Mutex
	asked            []string
}

func newRealCodex(t *testing.T) *realCodex {
	t.Helper()
	codex, agent := os.Getenv("PDMUX_TEST_CODEX"), os.Getenv("PDMUX_TEST_AGENT")
	if codex == "" || agent == "" {
		t.Skip("PDMUX_TEST_CODEX names the real Codex, and PDMUX_TEST_AGENT a build of the agent")
	}
	binary, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux is required for this test")
	}
	root, err := os.MkdirTemp("/tmp", "pdmux-own-")
	if err == nil {
		// Codex names the folder that the system says it is in, and /tmp is a link on macOS.
		root, err = filepath.EvalSymlinks(root)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// The shells write their history as they end.
		waitUntil(t, "the end of the shells", func() bool {
			_ = os.RemoveAll(root)
			time.Sleep(300 * time.Millisecond)
			_, err := os.Stat(root)
			return os.IsNotExist(err)
		})
	})
	r := &realCodex{T: t, root: root, work: filepath.Join(root, "work"), tmux: filepath.Join(root, "bin", "tmux")}
	model := httptest.NewServer(http.HandlerFunc(r.answer))
	t.Cleanup(model.Close)
	for _, dir := range []string{"home", "work", "bin", "state"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	hook := ""
	for _, event := range []string{"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "Interrupt", "SessionEnd"} {
		hook += fmt.Sprintf("[[hooks.%s]]\n[[hooks.%s.hooks]]\ntype=\"command\"\ncommand=\"%s hook codex\"\n", event, event, agent)
	}
	for name, text := range map[string]string{
		"home/config.toml": fmt.Sprintf("model=\"fake\"\nmodel_provider=\"lab\"\ncheck_for_update_on_startup=false\n[model_providers.lab]\nname=\"lab\"\nbase_url=\"%s/v1\"\nwire_api=\"responses\"\n%s", model.URL, hook),
		"bin/tmux":         fmt.Sprintf("#!/bin/sh\nexec '%s' -S '%s/s' -f /dev/null \"$@\"\n", binary, root),
		// The hooks are the test's: nobody is asked to trust them.
		"bin/codex": fmt.Sprintf("#!/bin/sh\ncase \" $* \" in *' --remote '*|*' --no-daemon '*) exec '%s' --dangerously-bypass-hook-trust \"$@\";; esac\nexec '%s' \"$@\"\n", codex, codex),
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, value := range map[string]string{"TMUX": "", "TMUX_PANE": "", "HOME": root + "/home", "CODEX_HOME": root + "/home", "PDMUX_STATE_DIR": root + "/state", "SHELL": "/bin/sh", "ENV": "", "PATH": root + "/bin:" + os.Getenv("PATH")} {
		t.Setenv(name, value)
	}
	program := codexChatProgram
	codexChatProgram = func() string {
		if os.Getenv("PDMUX_TEST_CODEX_SOLO") != "" {
			return ""
		}
		return agent
	}
	t.Cleanup(func() { codexChatProgram = program })
	store := &activity.HookStore{Dir: activity.DefaultHookDir()}
	r.Agent = &Agent{logger: log.New(log.Options{}), activity: activity.NewObserver(activity.Options{Hooks: store}), activityHookDir: store.Dir}
	r.inlets.store = store
	r.inlets.since, r.inlets.askTmux, r.inlets.watch.start = time.Now().UnixMilli(), askTmux, watchTmux
	r.inlets.viewers = func(string) []int { return nil }
	r.inlets.grace, r.inlets.prompt = inletAnswerGrace, inletPromptWait
	t.Cleanup(r.inlets.watch.end)
	r.inlets.codex = newCodexInlets(store, nil)
	r.inlets.codex.keepLeft("", r.inlets.ledger.settle)
	t.Cleanup(func() { _ = exec.Command(r.tmux, "kill-server").Run() })
	return r
}

// answer is the model: one line for whatever it is asked.
func (r *realCodex) answer(w http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodPost {
		http.NotFound(w, request)
		return
	}
	body, _ := io.ReadAll(request.Body)
	r.mu.Lock()
	r.asked = append(r.asked, string(body))
	n := len(r.asked)
	r.mu.Unlock()
	w.Header().Set("content-type", "text/event-stream")
	item := fmt.Sprintf(`{"type":"message","role":"assistant","id":"m%d","content":[{"type":"output_text","text":"ok %d"}]}`, n, n)
	if text := string(body); strings.Contains(text, "run-something") && !strings.Contains(text, "call-1") {
		item = `{"type":"function_call","id":"f1","call_id":"call-1","name":"exec_command","arguments":"{\"cmd\":\"touch /etc/pdmux-never\",\"sandbox_permissions\":\"require_escalated\",\"justification\":\"May I?\"}"}`
	}
	if text := string(body); strings.Contains(text, "take-your-time") && !strings.Contains(text, "call-2") {
		item = `{"type":"function_call","id":"f2","call_id":"call-2","name":"exec_command","arguments":"{\"cmd\":\"` + r.nap() + `\"}"}`
	}
	for _, event := range []string{
		fmt.Sprintf(`{"type":"response.created","response":{"id":"r%d"}}`, n),
		`{"type":"response.output_item.done","item":` + item + `}`,
		fmt.Sprintf(`{"type":"response.completed","response":{"id":"r%d","usage":{"input_tokens":1,"input_tokens_details":null,"output_tokens":1,"output_tokens_details":null,"total_tokens":2}}}`, n),
	} {
		var named struct{ Type string }
		_ = json.Unmarshal([]byte(event), &named)
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", named.Type, event)
	}
}

// nap is a command that no other process on this machine has. The shell waits for the sleep, so
// that ending the shell does not end it.
func (r *realCodex) nap() string {
	return "sleep 97." + strings.TrimLeft(filepath.Base(r.root), "pdmux-own") + "; true"
}

// heard is the first request that holds text, "" for none.
func (r *realCodex) heard(text string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, body := range r.asked {
		if strings.Contains(body, text) {
			return body
		}
	}
	return ""
}

// last is the newest request, which holds the whole conversation.
func (r *realCodex) last() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.asked[len(r.asked)-1]
}

func (r *realCodex) run(args ...string) string {
	out, _ := exec.Command(r.tmux, args...).Output()
	return string(out)
}

func (r *realCodex) id(name string) string {
	return strings.TrimSpace(r.run("display-message", "-p", "-t", name, "#{session_id}"))
}

func (r *realCodex) keys(name string, args ...string) {
	r.run(append([]string{"send-keys", "-t", name}, args...)...)
	time.Sleep(500 * time.Millisecond)
}

func (r *realCodex) dispatch(name string, command protocol.AgentDispatch) (dispatchLook, error) {
	id := r.id(name)
	command.Backend, command.TmuxID, command.TimeoutMs = "tmux", &id, 40_000
	if command.CommandID == "" {
		command.CommandID = newJobID()
	}
	return dispatchWith(r.Context(), r.activity, nil, check.NoteStore{}, nil, command, nil, r.giveInlet, nil)
}

// open is a new session whose Codex was started as a chat does it, waiting for a prompt.
func (r *realCodex) open(name string) { r.openWith(name, "acceptEdits") }

func (r *realCodex) openWith(name, mode string) {
	r.Helper()
	r.run("new-session", "-d", "-s", name, "-x", "110", "-y", "34", "-c", r.work, "exec bash --norc --noprofile")
	time.Sleep(300 * time.Millisecond)
	command := protocol.AgentDispatch{Action: "start", Program: new("codex"), ExpectedProfile: new("codex"), Model: new("other-model"), Effort: new("high"), PermissionMode: mode, Cwd: &r.work}
	began := time.Now()
	seen, err := r.dispatch(name, command)
	if err != nil && strings.HasPrefix(err.Error(), "START_WAITING") {
		r.Logf("%s asks after %s: %s, %q", name, time.Since(began), seen.state(), strings.TrimSpace(strings.Join(seen.screen.Lines, "\n"))[:200])
		r.keys(name, "Enter")
		waitUntil(r.T, "a prompt", func() bool {
			seen, err = r.dispatch(name, protocol.AgentDispatch{Action: "screen"})
			return err == nil && seen.profile() == "codex" && seen.state() == activity.StateIdle
		})
	}
	if err != nil {
		r.Fatalf("start: %v\n%s", err, r.run("capture-pane", "-p", "-t", name))
	}
	r.Logf("%s waits for a prompt after %s", name, time.Since(began))
	if _, err := r.dispatch(name, protocol.AgentDispatch{Action: "send", Text: "hello " + name, Submit: true}); err != nil {
		r.Fatal(err)
	}
	waitUntil(r.T, "the first turn", func() bool {
		seen, err = r.dispatch(name, protocol.AgentDispatch{Action: "screen"})
		return r.heard("hello "+name) != "" && err == nil && seen.state() == activity.StateIdle && seen.activity.Conversation != nil
	})
}

// give hands text over as the server asks for it, and says how long it took until the model
// heard it.
func (r *realCodex) give(name, text string) (time.Duration, error) {
	began, on := time.Now(), true
	heard := make(chan time.Duration, 1)
	go func() {
		for time.Since(began) < 20*time.Second && r.heard(text) == "" {
			time.Sleep(5 * time.Millisecond)
		}
		heard <- time.Since(began)
	}()
	if _, err := r.dispatch(name, protocol.AgentDispatch{Action: "send", Text: text, Submit: true, Inlet: &on}); err != nil {
		return 0, err
	}
	return <-heard, nil
}

// pids are the processes whose arguments hold part, which has to be this test's alone.
//
// ⚠ NOT BY THEIR ENVIRONMENT: macOS does not show that of its own programs, a shell and sleep
// among them, and a check that none is left would then never fail.
func (r *realCodex) pids(part string) (pids []int) {
	procs, _ := activity.Processes()
	for _, proc := range procs {
		if !proc.Zombie && strings.Contains(strings.Join(activity.ArgvOf(proc.PID), " "), part) {
			pids = append(pids, proc.PID)
		}
	}
	return pids
}

// atOnce is the most a message may take. What is wanted is a second, and the way through the
// queue's timer takes 6 to 10. Measured: 0.06 to 0.08 s on Linux; on macOS 27.3.1 0.12 to 0.23 s,
// and 0.67 to 1.07 s in a session that launchd runs in its background class, which is slowed down.
const atOnce = 3 * time.Second

func TestInletCodexOwnReal(t *testing.T) {
	t.Run("[TC-PDCOORD-401] the real Codex asks about a folder and a command as before", func(t *testing.T) {
		r := newRealCodex(t)
		if err := exec.Command("git", "init", "-q", r.work).Run(); err != nil {
			t.Fatal(err)
		}
		own := func(name string) bool {
			seen, _ := r.dispatch(name, protocol.AgentDispatch{Action: "screen"})
			record, _ := r.inlets.store.Read(seen.key)
			return codexSocket(record.PID) != ""
		}
		r.open("untrusted")
		if own("untrusted") {
			t.Error("a server in a folder that Codex has to ask about")
		}
		r.open("trusted")
		if !own("trusted") {
			t.Error("no server in a folder that is trusted")
		}
		if _, err := r.dispatch("trusted", protocol.AgentDispatch{Action: "send", Text: "run-something", Submit: true}); err != nil {
			t.Fatal(err)
		}
		var seen dispatchLook
		waitUntil(t, "the question", func() bool {
			seen, _ = r.dispatch("trusted", protocol.AgentDispatch{Action: "screen"})
			return seen.state() == activity.StateWaiting && seen.activity.Ask != nil
		})
		ask, _ := json.Marshal(seen.activity.Ask)
		t.Logf("asks %s", ask)
		if took, err := r.give("trusted", "beside-a-question"); err == nil || r.heard("beside-a-question") != "" {
			t.Errorf("given beside a question: %s, %v", took, err)
		} else {
			t.Log("beside a question:", err)
		}
		r.keys("trusted", "Escape")
		waitUntil(t, "the end of the turn", func() bool {
			seen, _ = r.dispatch("trusted", protocol.AgentDispatch{Action: "screen"})
			return seen.state() == activity.StateIdle
		})
	})

	t.Run("[TC-PDCOORD-393] [TC-PDCOORD-394] [TC-PDCOORD-401] the real Codex takes a message at once, as it was started", func(t *testing.T) {
		r := newRealCodex(t)
		before := usage.CountProcesses(t.Context(), "codex", usage.ProcessCountOptions{})
		r.open("one")
		if now := usage.CountProcesses(t.Context(), "codex", usage.ProcessCountOptions{}); now != before+1 {
			t.Errorf("[TC-PDCOORD-403] %d Codexes, and %d with the chat's", before, now)
		}
		sockets := func() int { files, _ := os.ReadDir(codexown.Dir()); return len(files) }
		seen, err := r.dispatch("one", protocol.AgentDispatch{Action: "screen"})
		if err != nil || seen.profile() != "codex" || seen.activity.Model == nil {
			t.Fatalf("%v: %+v", err, seen.activity)
		}
		record, _ := r.inlets.store.Read(seen.key)
		t.Logf("model %s, hooks of %d in %v, sees %d, sockets %d", *seen.activity.Model, record.PID, seen.front, seen.aiPID, sockets())
		if codexSocket(record.PID) == "" {
			t.Error("the hooks do not run in a server of the terminal's own")
		}
		body := r.heard("hello one")
		var sent struct {
			Model     string
			Reasoning struct{ Effort string }
		}
		if err := json.Unmarshal([]byte(body), &sent); err != nil || sent.Model != "other-model" || sent.Reasoning.Effort != "high" {
			t.Errorf("%v: asked for %+v", err, sent)
		}
		for _, part := range []string{"<cwd>" + r.work + "<", "`sandbox_mode` is `workspace-write`"} {
			if !strings.Contains(body, part) {
				t.Errorf("the request does not say %q", part)
			}
		}
		// The model is not told when Codex asks; the turn's record is.
		if turns, err := os.ReadFile(record.ConversationTranscript); err != nil || !strings.Contains(string(turns), `"approval_policy":"on-request"`) {
			t.Errorf("%v: the turn was not run with the approval that was chosen", err)
			t.Log(regexp.MustCompile(`.{0,30}approval.{0,40}`).FindAllString(string(turns), 8))
		}
		waitUntil(t, "a way in", func() bool {
			return r.takesPrompts(t.Context(), "tmux:"+r.id("one"), seen.activity, r.tmuxOnce(t.Context()))
		})
		for n := range 10 {
			took, err := r.give("one", fmt.Sprintf("late-%d-end", n))
			t.Logf("message %d: %s, %v", n, took.Round(time.Millisecond), err)
			if err != nil || took > atOnce {
				t.Errorf("message %d took %s, %v", n, took, err)
			}
			time.Sleep(700 * time.Millisecond)
		}
		// As a person types it in pdmux: words of anybody else might have been a command.
		session := "tmux:" + r.id("one")
		r.inlets.input(session, "half a draft", "")
		typing := exec.Command(r.tmux, "send-keys", "-t", "one", "-l", "half a draft")
		if err := typing.Start(); err != nil {
			t.Fatal(err)
		}
		_ = r.inlets.typing(session)(typing.Process.Pid)
		_ = typing.Wait()
		draft := func() bool { return strings.Contains(r.run("capture-pane", "-p", "-t", "one"), "half a draft") }
		waitUntil(t, "the draft", draft)
		took, err := r.give("one", "beside-a-draft")
		t.Logf("beside a draft: %s, %v", took, err)
		if err != nil || took > atOnce || strings.Contains(r.heard("beside-a-draft"), "half a draft") {
			t.Errorf("beside a draft: %s, %v", took, err)
		}
		time.Sleep(700 * time.Millisecond)
		if !draft() {
			t.Errorf("the draft is gone:\n%s", r.run("capture-pane", "-p", "-t", "one"))
		}
		// Only the link to the socket goes, as with what cleans /tmp.
		if err := os.Remove(codexSocket(record.PID)); err != nil {
			t.Fatal(err)
		}
		took, err = r.give("one", "without-the-link")
		t.Logf("[TC-PDCOORD-402] without the link: %s, %v", took, err)
		if err != nil || took > 12*time.Second {
			t.Errorf("without the link: %s, %v", took, err)
		}
		time.Sleep(700 * time.Millisecond)
		if last := r.last(); strings.Count(last, "without-the-link") != 1 || !draft() {
			t.Errorf("without the link it went in %d times", strings.Count(last, "without-the-link"))
		}
		// The notes' way (codex_queue.go).
		began := time.Now()
		if _, err := runCodex(t.Context(), r.root+"/home", r.root+"/bin/codex", "queue", "--thread", record.Conversation, "--message", "a-note-waits"); err != nil {
			t.Error(err)
		}
		for time.Since(began) < 15*time.Second && r.heard("a-note-waits") == "" {
			time.Sleep(20 * time.Millisecond)
		}
		if r.heard("a-note-waits") == "" {
			t.Error("the note did not arrive")
		}
		t.Logf("codex queue: %s", time.Since(began))
		time.Sleep(time.Second)
		r.keys("one", "C-u")
		r.keys("one", "-l", "/new")
		r.keys("one", "Enter")
		time.Sleep(time.Second)
		if took, err := r.give("one", "after-new"); err == nil || r.heard("after-new") != "" {
			t.Errorf("after /new: %s, %v", took, err)
		} else {
			t.Log("after /new:", err)
		}
	})

	t.Run("[TC-PDCOORD-395] [TC-PDCOORD-396] [TC-PDCOORD-398] nothing of the real Codex stays, however it ends", func(t *testing.T) {
		r := newRealCodex(t)
		for _, how := range []string{"quit", "working", "close", "working-close", "killed", "server"} {
			working := strings.HasPrefix(how, "working")
			if working {
				// Without Codex's sandbox: that of Linux ends all in it by itself.
				r.openWith(how, "bypass")
			} else {
				r.open(how)
			}
			seen, _ := r.dispatch(how, protocol.AgentDispatch{Action: "screen"})
			record, _ := r.inlets.store.Read(seen.key)
			socket := codexSocket(record.PID)
			to, err := os.Readlink(socket)
			if socket == "" || err != nil {
				t.Fatalf("%s: socket %q, %v", how, socket, err)
			}
			// The pids of the command under way, and when each started.
			work := map[int]string{}
			if working {
				if _, err := r.dispatch(how, protocol.AgentDispatch{Action: "send", Text: "take-your-time", Submit: true}); err != nil {
					t.Fatal(err)
				}
				waitUntil(t, "the work", func() bool {
					for _, part := range []string{r.nap(), strings.TrimSuffix(r.nap(), "; true")} {
						for _, pid := range r.pids(part) {
							work[pid], _ = activity.Started(pid)
						}
					}
					return len(work) > 1
				})
			}
			// The server, its owner and Codex: else that none is left would show nothing.
			if n := len(r.pids(socket)); n < 3 {
				t.Fatalf("%s: %d processes with the socket", how, n)
			}
			began := time.Now()
			switch how {
			case "working":
				r.keys(how, "-l", "/quit")
				r.keys(how, "Enter")
			case "quit":
				r.keys(how, "-l", "/quit")
				r.keys(how, "Enter")
			case "close", "working-close":
				r.run("kill-session", "-t", how)
			case "killed":
				owners := r.pids(codexown.ServeCommand + " " + socket)
				if len(owners) != 1 {
					t.Fatalf("%d owners of the server", len(owners))
				}
				command, _ := activity.ParentOf(owners[0])
				if argv := activity.ArgvOf(command); len(argv) < 2 || argv[1] != codexown.RunCommand {
					t.Fatalf("started by %q", argv)
				}
				_ = syscall.Kill(command, syscall.SIGKILL)
			case "server":
				_ = syscall.Kill(record.PID, syscall.SIGKILL)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			for ctx.Err() == nil && len(r.pids(socket)) > 0 {
				time.Sleep(20 * time.Millisecond)
			}
			cancel()
			took := time.Since(began)
			time.Sleep(700 * time.Millisecond)
			_, link := os.Lstat(socket)
			_, file := os.Lstat(to)
			t.Logf("%s: ended after %s, left %v, link %v, file %v", how, took, r.pids(socket), link == nil, file == nil)
			if len(r.pids(socket)) > 0 || link == nil || file == nil {
				t.Errorf("%s: something stays", how)
			}
			for pid, start := range work {
				if now, err := activity.Started(pid); err != nil || now == start {
					t.Errorf("[TC-PDCOORD-395] [TC-PDCOORD-404] %s: the work goes on: %d, %v", how, pid, err)
					_ = syscall.Kill(pid, syscall.SIGKILL)
				}
			}
			if strings.HasSuffix(how, "close") {
				continue
			}
			screen := r.run("capture-pane", "-p", "-J", "-t", how)
			t.Logf("screen after %s, conversation %s:\n%s", how, record.Conversation, strings.TrimSpace(screen))
			says := strings.Join(strings.Fields(screen), " ")
			if how == "working" && !strings.Contains(says, "and so did any command it was still running") {
				t.Error("[TC-PDCOORD-404] nothing says that the work ended")
			}
			if how == "server" && !strings.Contains(says, "may still be running") {
				t.Error("[TC-PDCOORD-404] nothing says that work may go on")
			}
			if how != "killed" && !strings.Contains(screen, "codex resume "+record.Conversation) {
				t.Errorf("%s: no command to go on with", how)
			}
			r.keys(how, "-l", "echo back-$((40+2))")
			r.keys(how, "Enter")
			if !strings.Contains(r.run("capture-pane", "-p", "-t", how), "back-42") {
				t.Errorf("%s: the shell does not answer", how)
			}
		}
	})
}
