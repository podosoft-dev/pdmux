//go:build linux || darwin

package agent

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const (
	inletNative = "c110bcad-fa13-440e-a3b1-7849f201ca84"
	inletTalk   = "01a2b054-9de3-7480-8d4f-aebb8ca724be"
	// inletWords has a character outside the basic plane and one that a shell would read.
	inletWords = "fix the build 🚀 'now'"
)

// inletHelper is a process of this test's, started later than the one before it.
func inletHelper(t *testing.T) int {
	t.Helper()
	sleep, err := exec.LookPath("sleep")
	if err != nil {
		t.Skip("sleep not installed")
	}
	cmd := exec.Command(sleep, "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	time.Sleep(30 * time.Millisecond)
	return cmd.Process.Pid
}

// inletHost is an agent with one native session whose CLI is process 600, and that CLI's helper.
type inletHost struct {
	*Agent
	t      *testing.T
	target *scripted
	line   *inletLine
	closed context.CancelFunc
	mu     sync.Mutex
	given  []local.InletPrompt
	// answers is what the CLI says of each prompt; "" says nothing.
	answers func(n int) string
}

func newInletHost(t *testing.T, cli, ledger string, looks ...dispatchLook) *inletHost {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "activity")
	id := inletNative
	h := &inletHost{t: t, answers: func(int) string { return local.InletTaken }}
	h.Agent = &Agent{logger: log.New(log.Options{}), activity: activity.NewObserver(activity.Options{Hooks: &activity.HookStore{Dir: dir}}),
		localSessions: func(context.Context, int) (protocol.LocalSession, bool, bool) {
			return protocol.LocalSession{Backend: "native", SessionID: &id}, true, true
		}}
	h.inlets.store = &activity.HookStore{Dir: dir}
	h.inlets.grace = 30 * time.Millisecond
	h.inlets.ledger.path = ledger
	if len(looks) == 0 {
		looks = []dispatchLook{h.look(activity.StateIdle, cli)}
	}
	h.target = &scripted{looks: looks}
	h.record(cli, 600, inletTalk)
	ctx, closed := context.WithCancel(t.Context())
	h.closed = closed
	h.line = &inletLine{cli: cli, session: "native:" + inletNative, key: activity.NativeKey(inletNative), pid: 600, end: closed, gone: ctx.Done(), send: func(line any) error {
		prompt, ok := line.(local.InletPrompt)
		if !ok {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		h.mu.Lock()
		h.given = append(h.given, prompt)
		outcome := h.answers(len(h.given))
		h.mu.Unlock()
		if outcome != "" {
			go h.settleInlet(context.Background(), local.Peer{PID: 700}, &local.Inlet{ID: prompt.ID, Outcome: outcome})
		}
		return nil
	}}
	h.inlets.add(h.line)
	return h
}

// shown is a terminal that still shows its conversation.
func shown() bool { return true }

func (h *inletHost) look(state, cli string) dispatchLook {
	seen := at(state, cli)
	seen.key, seen.front = activity.NativeKey(inletNative), []int{600}
	seen.activity.Conversation = &protocol.MuxConversation{ID: inletTalk}
	return seen
}

func (h *inletHost) record(cli string, pid int, conversation string) {
	h.t.Helper()
	if err := h.inlets.store.Write(activity.NativeKey(inletNative), activity.HookRecord{Adapter: cli, State: activity.StateIdle, PID: pid, Conversation: conversation, ConversationAt: time.Now().UnixMilli(), At: time.Now().UnixMilli()}); err != nil {
		h.t.Fatal(err)
	}
}

func inletCommand(id string) protocol.AgentDispatch {
	native, on := inletNative, true
	return protocol.AgentDispatch{CommandID: id, Backend: "native", SessionID: &native, Action: "send", Text: inletWords, Submit: true, Inlet: &on}
}

// send runs a dispatch with Inlet as runDispatch does, and answers its code.
func (h *inletHost) send(command protocol.AgentDispatch) string {
	h.t.Helper()
	d := quick()
	d.observer, d.inlet = h.activity, h.giveInlet
	ctx, cancel := context.WithTimeout(h.t.Context(), 5*time.Second)
	defer cancel()
	_, err := d.run(ctx, h.target, command)
	if len(h.target.writes) > 0 {
		h.t.Fatalf("it was typed: %q", h.target.writes)
	}
	if err == nil {
		return "ok"
	}
	code, _ := codeOf(err)
	return code
}

func (h *inletHost) prompts() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.given)
}

func (h *inletHost) want(id, code string, prompts int) {
	h.t.Helper()
	if got := h.send(inletCommand(id)); got != code || h.prompts() != prompts {
		h.t.Fatalf("%s: %s with %d prompts given, want %s with %d", id, got, h.prompts(), code, prompts)
	}
}

func TestInlet(t *testing.T) {
	t.Run("[TC-PDCOORD-341] an idle Claude Code is given the words whole in its conversation, a draft in its box or not, and never by keys", func(t *testing.T) {
		for _, state := range []string{activity.StateIdle, activity.StateDraft} {
			h := newInletHost(t, "claude", "")
			h.target.looks = []dispatchLook{h.look(state, "claude")}
			h.want("one", "ok", 1)
			if got := h.given[0]; inletPromptOf(got.ID) != "one" || got.Conversation != inletTalk || got.Text != inletWords {
				t.Errorf("%s: gave %+v", state, got)
			}
		}
	})

	t.Run("[TC-PDCOORD-341] a CLI that works or asks is given nothing, and the same message goes in once it is idle", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		h.target.looks = []dispatchLook{h.look(activity.StateBusy, "claude"), h.look(activity.StateWaiting, "claude"), h.look(activity.StateIdle, "claude")}
		h.want("one", "INLET_LATER", 0)
		h.want("one", "INLET_LATER", 0)
		h.want("one", "ok", 1)
	})

	t.Run("[TC-PDCOORD-344] a CLI that takes nothing after a stop says so, and the same message goes in later, once", func(t *testing.T) {
		h := newInletHost(t, "claude", filepath.Join(t.TempDir(), inletFile))
		h.answers = func(n int) string {
			if n < 3 {
				return local.InletLater
			}
			return local.InletTaken
		}
		h.want("one", "INLET_LATER", 1)
		h.want("one", "INLET_LATER", 2)
		h.want("one", "ok", 3)
		h.want("one", "ok", 3)
	})

	t.Run("[TC-PDCOORD-345] an agent that restarts gives no message twice, whenever it ended", func(t *testing.T) {
		ledger := filepath.Join(t.TempDir(), "state", inletFile)
		first := newInletHost(t, "claude", ledger)
		first.want("taken", "ok", 1)
		first.answers = func(int) string { return "" }
		first.inlets.grace = 0
		// It ends while the CLI has the text and has not answered.
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
		defer cancel()
		for _, id := range []string{"asked", "silent"} {
			d := quick()
			d.observer, d.inlet = first.activity, first.giveInlet
			if _, err := d.run(ctx, first.target, inletCommand(id)); err == nil {
				t.Fatal("answered")
			}
			ctx = t.Context()
			first.line.gone = closedInlet()
		}

		second := newInletHost(t, "claude", ledger)
		second.want("taken", "ok", 0)
		second.inlets.grace = time.Second
		given, _, _ := second.inlets.ledger.get("asked")
		go func() {
			time.Sleep(20 * time.Millisecond)
			second.settleInlet(context.Background(), local.Peer{PID: 700}, &local.Inlet{ID: given.Try, Outcome: local.InletTaken})
		}()
		second.want("asked", "ok", 0)
		second.want("asked", "ok", 0)
		second.inlets.grace = time.Millisecond
		second.want("silent", "INLET_UNSURE", 0)
		second.want("new", "ok", 1)
		data, err := os.ReadFile(ledger)
		if err != nil || strings.Contains(string(data), "build") {
			t.Errorf("the ledger: %v %s", err, data)
		}
		if info, err := os.Stat(ledger); err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("%v %v", info, err)
		}
	})

	t.Run("[TC-PDCOORD-345] what cannot be recorded is not handed over", func(t *testing.T) {
		blocked := filepath.Join(t.TempDir(), "file")
		if err := os.WriteFile(blocked, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		h := newInletHost(t, "claude", filepath.Join(blocked, inletFile))
		h.want("one", "INLET_LATER", 0)
	})

	t.Run("[TC-PDCOORD-344] an answer to an earlier try, said again, does not settle the one after it", func(t *testing.T) {
		h := newInletHost(t, "claude", filepath.Join(t.TempDir(), inletFile))
		h.answers = func(int) string { return local.InletLater }
		h.want("one", "INLET_LATER", 1)
		// The CLI took the second and has not said so; its answer to the first comes once more.
		h.answers = func(n int) string {
			first := h.given[0].ID
			go func() {
				if answer := h.settleInlet(context.Background(), local.Peer{PID: 700}, &local.Inlet{ID: first, Outcome: local.InletLater}); answer.Code != local.CodeRequestInvalid {
					t.Errorf("answered %s", answer.Code)
				}
				h.closed()
			}()
			return ""
		}
		h.want("one", "INLET_UNSURE", 2)
		h.want("one", "INLET_UNSURE", 2)
		if h.given[0].ID == h.given[1].ID {
			t.Error("both tries went under one id")
		}
		// And what was taken stays so.
		if answer := h.settleInlet(t.Context(), local.Peer{PID: 700}, &local.Inlet{ID: h.given[1].ID, Outcome: local.InletTaken}); answer.Code != local.CodeOK {
			t.Errorf("answered %s", answer.Code)
		}
		h.settleInlet(t.Context(), local.Peer{PID: 700}, &local.Inlet{ID: h.given[1].ID, Outcome: local.InletLater})
		h.want("one", "ok", 2)
	})

	t.Run("[TC-PDCOORD-345] a damaged ledger hands nothing over and says so, until nobody asks for what it held", func(t *testing.T) {
		for name, damage := range map[string]string{"cut": `{"one":{"at":1`, "empty": "", "null": "null"} {
			ledger := filepath.Join(t.TempDir(), inletFile)
			newInletHost(t, "claude", ledger).want("one", "ok", 1)
			if err := os.WriteFile(ledger, []byte(damage), 0o600); err != nil {
				t.Fatal(err)
			}
			h := newInletHost(t, "claude", ledger)
			seen := h.look(activity.StateIdle, "claude").activity
			for range 2 {
				h.want("one", "INLET_LATER", 0)
				h.want("two", "INLET_LATER", 0)
			}
			if h.takesPrompts(t.Context(), "native:"+inletNative, seen, nil) {
				t.Errorf("%s: told that it takes prompts", name)
			}
			if data, _ := os.ReadFile(ledger); string(data) != damage {
				t.Errorf("%s: replaced by %q", name, data)
			}
			old := time.Now().Add(-inletHeld)
			if err := os.Chtimes(ledger, old, old); err != nil {
				t.Fatal(err)
			}
			if !h.takesPrompts(t.Context(), "native:"+inletNative, seen, nil) {
				t.Errorf("%s: still closed", name)
			}
			h.want("two", "ok", 1)
		}
	})

	t.Run("[TC-PDCOORD-341] a replaced helper does not take the place back from a newer one, and does once that one is gone", func(t *testing.T) {
		if _, err := activity.Started(os.Getpid()); err != nil {
			t.Skip(err)
		}
		older, newer := inletHelper(t), inletHelper(t)
		h := newInletHost(t, "claude", "")
		h.inlets.remove(h.line)
		// connect is a helper's line; told gets what it is sent after the first answer.
		connect := func(pid int) (told chan any, hangUp func()) {
			told = make(chan any, 8)
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan struct{})
			request := local.Request{Op: local.OpInlet, Inlet: &local.Inlet{CLI: "claude", PID: os.Getpid()}}
			go func() {
				defer close(done)
				h.holdInlet(ctx, local.Peer{PID: pid}, request, func(line any) error { told <- line; return nil })
			}()
			if first := (<-told).(local.Response); first.Code != local.CodeOK {
				t.Fatalf("answered %+v", first)
			}
			return told, func() { cancel(); <-done }
		}
		held := func() (pids []int) {
			h.inlets.mu.Lock()
			defer h.inlets.mu.Unlock()
			for line := range h.inlets.lines {
				pids = append(pids, line.helper)
			}
			return pids
		}
		replaced := func(told chan any) {
			t.Helper()
			select {
			case line := <-told:
				if response, ok := line.(local.Response); !ok || response.Code != local.CodeInletReplaced {
					t.Fatalf("told %+v", line)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("not told that it was replaced")
			}
		}
		first, _ := connect(older)
		waitUntil(t, "the first", func() bool { return slices.Equal(held(), []int{older}) })
		_, hangUp := connect(newer)
		replaced(first)
		asked := func() bool {
			h.early.mu.Lock()
			defer h.early.mu.Unlock()
			return h.early.timer != nil
		}
		h.early.mu.Lock()
		h.early.timer.Stop()
		h.early.timer = nil
		h.early.mu.Unlock()
		back, gone := connect(older)
		replaced(back)
		gone()
		if asked() {
			t.Error("a helper that was refused asked for a heartbeat")
		}
		if got := held(); !slices.Equal(got, []int{newer}) {
			t.Fatalf("held by %v, want %d", got, newer)
		}
		hangUp()
		connect(older)
		waitUntil(t, "the older one again", func() bool { return slices.Equal(held(), []int{older}) })
	})

	t.Run("[TC-PDCOORD-341] a helper that ends while it is registered leaves nothing that keeps the older one out", func(t *testing.T) {
		if _, err := activity.Started(os.Getpid()); err != nil {
			t.Skip(err)
		}
		older, newer := inletHelper(t), inletHelper(t)
		for _, when := range []string{"as it is answered", "while the one it replaces is told"} {
			h := newInletHost(t, "claude", "")
			h.inlets.remove(h.line)
			request := local.Request{Op: local.OpInlet, Inlet: &local.Inlet{CLI: "claude", PID: os.Getpid()}}
			dying, die := context.WithCancel(t.Context())
			// hold is a helper's line until ctx ends; each sees what it is sent.
			hold := func(ctx context.Context, pid int, each func(local.Response)) <-chan struct{} {
				done := make(chan struct{})
				go func() {
					defer close(done)
					h.holdInlet(ctx, local.Peer{PID: pid}, request, func(line any) error {
						each(line.(local.Response))
						return nil
					})
				}()
				return done
			}
			held := func() (pids []int) {
				h.inlets.mu.Lock()
				defer h.inlets.mu.Unlock()
				for line := range h.inlets.lines {
					pids = append(pids, line.helper)
				}
				return pids
			}
			first := hold(t.Context(), older, func(sent local.Response) {
				if sent.Code == local.CodeInletReplaced && when != "as it is answered" {
					die()
				}
			})
			waitUntil(t, "the older one", func() bool { return slices.Equal(held(), []int{older}) })
			<-hold(dying, newer, func(sent local.Response) {
				if sent.Code == local.CodeOK && when == "as it is answered" {
					die()
				}
			})
			<-first
			if got := held(); len(got) != 0 {
				t.Fatalf("%s: still held by %v", when, got)
			}
			ctx, hangUp := context.WithCancel(t.Context())
			back := hold(ctx, older, func(local.Response) {})
			waitUntil(t, "the older one again, "+when, func() bool { return slices.Equal(held(), []int{older}) })
			hangUp()
			<-back
		}
	})

	t.Run("[TC-PDCOORD-341] a helper that dies: nothing is given without it, and after it the CLI's word still counts", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		h.answers = func(int) string { h.closed(); return local.InletTaken }
		h.want("one", "ok", 1)
		h.want("two", "INLET_GONE", 1)
		h.inlets.remove(h.line)
		h.want("two", "INLET_GONE", 1)

		h = newInletHost(t, "claude", "")
		// The CLI ends with the text on its way.
		h.answers = func(int) string { h.closed(); return "" }
		h.want("one", "INLET_UNSURE", 1)
		h.want("one", "INLET_UNSURE", 1)
	})

	t.Run("[TC-PDCOORD-341] another conversation, another CLI in the terminal, or a shell gets nothing", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		command := inletCommand("one")
		command.ExpectedProfile, command.ExpectedCliID = new("claude"), new("another")
		if code := h.send(command); code != "CONVERSATION_CHANGED" {
			t.Errorf("after /clear: %s", code)
		}
		h.target.looks[0].front = []int{900}
		h.want("one", "INLET_GONE", 0) // another one in front that has no hooks
		h.target.looks[0].front = []int{600}
		h.record("claude", 900, inletTalk)
		h.want("one", "INLET_GONE", 0) // started again: the record is of a process not in front
		h.target.looks[0].front = []int{900}
		h.want("one", "INLET_GONE", 0) // and the helper is the ended one's
		h.record("codex", 900, inletTalk)
		h.want("one", "INLET_GONE", 0)
		h.target.looks = []dispatchLook{at("shell", "")}
		h.want("one", "INLET_GONE", 0)
	})

	t.Run("[TC-PDCOORD-341] five failures in a row leave nothing behind", func(t *testing.T) {
		ledger := filepath.Join(t.TempDir(), "state", inletFile)
		h := newInletHost(t, "claude", ledger)
		h.answers = func(int) string { return local.InletGone }
		for n := range 5 {
			h.want(fmt.Sprintf("m%d", n), "INLET_GONE", n+1)
		}
		data, _ := os.ReadFile(ledger)
		left, _ := os.ReadDir(filepath.Dir(ledger))
		if len(h.inlets.waits) != 0 || string(data) != "{}" || len(left) != 1 {
			t.Errorf("%d waits, ledger %s, %d files", len(h.inlets.waits), data, len(left))
		}
	})

	t.Run("[TC-PDCOORD-341] text Claude Code would read as a command is refused before it is given", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		command := inletCommand("one")
		command.Text = " /exit"
		if code := h.send(command); code != "INLET_GONE" || h.prompts() != 0 {
			t.Errorf("%s, %d", code, h.prompts())
		}
	})

	t.Run("[TC-PDCOORD-343] opencode is given the words in its own conversation", func(t *testing.T) {
		h := newInletHost(t, "opencode", "")
		h.want("one", "ok", 1)
		if h.given[0].Conversation != inletTalk || h.given[0].Text != inletWords {
			t.Errorf("%+v", h.given[0])
		}
	})

	t.Run("[TC-PDCOORD-343] after a command in the terminal the conversation it shows is not known, until the CLI names one again", func(t *testing.T) {
		// Codex and opencode say nothing of /new before its first prompt; a draft leaves it.
		for name, c := range map[string]struct {
			cli, want string
			change    func(h *inletHost, seen *protocol.MuxActivity)
		}{
			"nothing typed":    {"opencode", "ok", func(*inletHost, *protocol.MuxActivity) {}},
			"a draft":          {"opencode", "ok", func(h *inletHost, _ *protocol.MuxActivity) { h.inlets.input("native:"+inletNative, "half", "") }},
			"a command":        {"opencode", "INLET_GONE", func(h *inletHost, _ *protocol.MuxActivity) { h.inlets.input("native:"+inletNative, "/new\r", "") }},
			"a dispatch typed": {"opencode", "INLET_GONE", func(h *inletHost, _ *protocol.MuxActivity) { _ = h.inlets.typing("native:" + inletNative)(0) }},
			"Claude Code says": {"claude", "ok", func(h *inletHost, _ *protocol.MuxActivity) { h.inlets.input("native:"+inletNative, "/new\r", "") }},
		} {
			h := newInletHost(t, c.cli, "")
			seen := h.look(activity.StateIdle, c.cli)
			c.change(h, seen.activity)
			h.target.looks = []dispatchLook{seen}
			if takes := h.takesPrompts(t.Context(), "native:"+inletNative, seen.activity, nil); takes != (c.want == "ok") {
				t.Errorf("%s: told %v", name, takes)
			}
			if got := h.send(inletCommand("one")); got != c.want {
				t.Errorf("%s: %s, want %s", name, got, c.want)
			}
		}
	})

	t.Run("[TC-PDCOORD-346] only a dispatch that asks for it gives a text: a note's sentence is typed, and nothing sent to the socket becomes a prompt", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		command := inletCommand("one")
		command.Text, command.Inlet = reminderPrompt, nil
		d := quick()
		d.observer, d.inlet = h.activity, h.giveInlet
		_, _ = d.run(t.Context(), h.target, command)
		if h.prompts() != 0 || len(h.target.writes) == 0 {
			t.Fatalf("%d prompts, wrote %q", h.prompts(), h.target.writes)
		}
		for _, said := range []*local.Inlet{nil, {}, {ID: "unknown", Outcome: "taken"}, {CLI: "claude", PID: 600, ID: "x", Outcome: "do this"}} {
			if answer := h.settleInlet(t.Context(), local.Peer{PID: 700}, said); answer.Code == local.CodeOK {
				t.Errorf("%+v was accepted", said)
			}
		}
		if h.prompts() != 0 {
			t.Error("a prompt went in")
		}
	})

	t.Run("[TC-PDCOORD-346] another session cannot say what became of a prompt", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		if err := h.inlets.ledger.hand("one", "one-1", "native:other", "n-other"); err != nil {
			t.Fatal(err)
		}
		if answer := h.settleInlet(t.Context(), local.Peer{PID: 700}, &local.Inlet{ID: "one-1", Outcome: local.InletLater}); answer.Code != local.CodeNotInSession {
			t.Errorf("answered %s", answer.Code)
		}
	})

	t.Run("[TC-PDCOORD-348] with no way in nothing is typed in its place, and the session does not say it takes prompts", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		seen := h.look(activity.StateIdle, "claude").activity
		read := h.markInlets(func(context.Context) collect.SessionReading {
			copied, id := *seen, inletNative
			return collect.SessionReading{Sessions: []protocol.MuxSession{{SessionID: &id, Activity: &copied}}}
		})
		takes := func() bool {
			got := read(t.Context()).Sessions[0].Activity.TakesPrompts
			return got != nil && *got
		}
		if !takes() {
			t.Error("an open way in is not told")
		}
		h.record("claude", 600, "after /clear")
		if takes() {
			t.Error("told for a conversation the CLI left")
		}
		h.record("claude", 600, inletTalk)
		h.dispatchOff = true
		if takes() {
			t.Error("told where automated input is off")
		}
		h.dispatchOff = false
		h.inlets.remove(h.line)
		if takes() {
			t.Error("told without a helper")
		}
		h.want("one", "INLET_GONE", 0)
		d := quick()
		_, err := d.run(t.Context(), h.target, inletCommand("two"))
		if code, _ := codeOf(err); code != "INLET_GONE" || len(h.target.writes) != 0 {
			t.Errorf("%v, wrote %q", err, h.target.writes)
		}
	})

	t.Run("[TC-PDCOORD-341] a prompt that was handed over is the agent's, not a person's at the terminal", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		observer := func() *activity.Observer {
			return activity.NewObserver(activity.Options{Hooks: h.inlets.store, Snapshot: func() (activity.Table, bool) { return planTable{}, true }})
		}
		h.activity = observer()
		untold := observer()
		h.answers = func(int) string {
			now := time.Now().UnixMilli()
			_ = h.inlets.store.Write(activity.NativeKey(inletNative), activity.HookRecord{Adapter: "claude", State: activity.StateBusy, PID: 600, Conversation: inletTalk, PromptAt: now + 1, At: now + 1})
			return local.InletTaken
		}
		h.want("one", "ok", 1)
		seen := func(o *activity.Observer) *protocol.MuxActivity {
			return o.Begin().Observe(activity.Target{Key: activity.NativeKey(inletNative), ShellPID: 100, Screen: func() (activity.Screen, bool) { return activity.Screen{}, true }})
		}
		if got := seen(h.activity); got.HumanInputAt != nil {
			t.Errorf("read as a person's: %+v", got.HumanInputBy)
		}
		if got := seen(untold); got.HumanInputAt == nil {
			t.Error("the prompt is not in the record: this test shows nothing")
		}
	})

	t.Run("[TC-PDCOORD-341] a prompt that the CLI took after nobody waited any more is the agent's too", func(t *testing.T) {
		h := newInletHost(t, "claude", "")
		watch := func() *activity.Observer {
			return activity.NewObserver(activity.Options{Hooks: h.inlets.store, Snapshot: func() (activity.Table, bool) { return planTable{}, true }})
		}
		h.activity = watch()
		untold := watch()
		h.answers = func(int) string { h.closed(); return "" }
		h.want("one", "INLET_UNSURE", 1)
		// One that knows nothing of the dispatch, as after its claim on the terminal ran out. It
		// takes no prompt of the millisecond it starts in for a person's.
		h.activity = watch()
		time.Sleep(5 * time.Millisecond)
		h.settleInlet(t.Context(), local.Peer{PID: 700}, &local.Inlet{ID: h.given[0].ID, Outcome: local.InletTaken})
		now := time.Now().UnixMilli()
		if err := h.inlets.store.Write(activity.NativeKey(inletNative), activity.HookRecord{Adapter: "claude", State: activity.StateBusy, PID: 600, Conversation: inletTalk, PromptAt: now, At: now}); err != nil {
			t.Fatal(err)
		}
		for o, want := range map[*activity.Observer]bool{h.activity: false, untold: true} {
			got := o.Begin().Observe(activity.Target{Key: activity.NativeKey(inletNative), ShellPID: 100, Screen: func() (activity.Screen, bool) { return activity.Screen{}, true }})
			if person := got.HumanInputAt != nil; person != want {
				t.Errorf("read as a person's: %v, want %v", person, want)
			}
		}
	})
}

func closedInlet() <-chan struct{} {
	done := make(chan struct{})
	close(done)
	return done
}

func TestInletRefusal(t *testing.T) {
	t.Run("[TC-PDCOORD-341] no code from before the text went says that some of it may have", func(t *testing.T) {
		for _, code := range []string{"SESSION_NOT_FOUND", "DISPATCH_FAILED", "DISPATCH_TIMEOUT", "TMUX_PANE_IN_MODE"} {
			if got, _ := codeOf(inletRefusal(refuse(code, "x"))); got != "INLET_GONE" && got != "INLET_LATER" {
				t.Errorf("%s: %s", code, got)
			}
		}
		if got, _ := codeOf(inletRefusal(errors.New("x"))); got != "INLET_GONE" {
			t.Errorf("another error: %s", got)
		}
	})

	t.Run("[TC-PDCOORD-345] the ledger keeps a day and no more than its number", func(t *testing.T) {
		now := time.Now()
		l := inletLedger{now: func() time.Time { return now }}
		for n := range inletMax + 5 {
			now = now.Add(time.Millisecond)
			_ = l.hand(fmt.Sprint(n), "t", "s", "k")
		}
		if _, ok, _ := l.get("4"); ok || len(l.given) != inletMax {
			t.Errorf("%d kept", len(l.given))
		}
		now = now.Add(inletKeep + time.Minute)
		_ = l.hand("new", "t", "s", "k")
		if len(l.given) != 1 {
			t.Errorf("%d kept after a day", len(l.given))
		}
	})
}

// The helper's connection over the real socket: the test process is the helper, its parent the CLI.
func TestInletSocket(t *testing.T) {
	if os.Getppid() <= 1 {
		// Started by a container's init, which no CLI is: once more, below a shell.
		again := exec.Command("/bin/sh", "-c", `"$0" -test.run '^TestInletSocket$' -test.v; exit $?`, os.Args[0])
		if out, err := again.CombinedOutput(); err != nil || !strings.Contains(string(out), "--- PASS: TestInletSocket") {
			t.Fatalf("%v %s", err, out)
		}
		return
	}
	cli, id := os.Getppid(), inletNative
	dir := filepath.Join(t.TempDir(), "activity")
	path := filepath.Join(shortLocalDir(t), "state", local.SocketName)
	h := start(t, func(options *Options) {
		options.LocalSocket = path
		options.Activity = activity.NewObserver(activity.Options{Hooks: &activity.HookStore{Dir: dir}})
		options.LocalSessions = func(context.Context, int) (protocol.LocalSession, bool, bool) {
			return protocol.LocalSession{Backend: "native", SessionID: &id}, true, true
		}
	})
	h.welcome(nil)
	waitUntil(t, "the local socket", func() bool { return answersAt(path) })
	store := &activity.HookStore{Dir: dir}
	if err := store.Write(activity.NativeKey(id), activity.HookRecord{Adapter: "claude", State: activity.StateIdle, PID: cli, Conversation: inletTalk, At: time.Now().UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	open := func() *inletLine { return h.agent.inlets.open("native:"+id, "claude", inletTalk) }
	nothing := func(local.InletPrompt) error { return nil }

	t.Run("[TC-PDCOORD-346] a process that does not run beside the CLI it names is refused", func(t *testing.T) {
		for name, hello := range map[string]local.Inlet{"itself": {CLI: "claude", PID: os.Getpid()}, "not above it": {CLI: "claude", PID: 1 << 30}, "codex": {CLI: "codex", PID: cli}} {
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			if answer, err := local.OpenInlet(ctx, path, hello, nothing); err != nil || answer.Code == local.CodeOK {
				t.Errorf("%s: %+v %v", name, answer, err)
			}
			cancel()
		}
	})

	t.Run("[TC-PDCOORD-346] what the CLI's own tools run cannot take the line of its helper", func(t *testing.T) {
		if os.Getenv("INLET_THIEF") != "" {
			t.Skip("the process below")
		}
		// A shell of the CLI's, and in it the same command as the helper's.
		thief := exec.Command("/bin/sh", "-c", `"$0" -test.run '^TestInletThief$' -test.v; true`, os.Args[0])
		thief.Env = append(os.Environ(), "INLET_THIEF="+path, "INLET_CLI="+strconv.Itoa(cli))
		out, err := thief.CombinedOutput()
		if err != nil || !strings.Contains(string(out), "answer: "+local.CodeNotInSession) || open() != nil {
			t.Errorf("%v %s", err, out)
		}
	})

	t.Run("[TC-PDCOORD-343] another process of pdmux tells of the keys it presses in a session", func(t *testing.T) {
		if answer := <-ask(path, local.Request{Op: local.OpTyped, Session: "native:" + id}); answer.Code != local.CodeOK {
			t.Errorf("%+v", answer)
		}
		h.agent.inlets.mu.Lock()
		defer h.agent.inlets.mu.Unlock()
		if touch := h.agent.inlets.touches["native:"+id]; touch == nil || touch.closed == 0 {
			t.Error("the way in is not closed")
		}
	})

	t.Run("[TC-PDCOORD-341] the helper gets the prompt on its one connection, a newer helper takes over, and one that hangs up is gone", func(t *testing.T) {
		ends := make(chan local.Response, 2)
		got := make(chan local.InletPrompt, 2)
		run := func(ctx context.Context) {
			answer, _ := local.OpenInlet(ctx, path, local.Inlet{CLI: "claude", PID: cli}, func(p local.InletPrompt) error { got <- p; return nil })
			ends <- answer
		}
		go run(t.Context())
		waitUntil(t, "the first helper", func() bool { return open() != nil })
		first := open()
		ctx, hangUp := context.WithCancel(t.Context())
		go run(ctx)
		if answer := <-ends; answer.Code != local.CodeInletReplaced {
			t.Errorf("the first ended with %+v", answer)
		}
		waitUntil(t, "the second helper", func() bool { line := open(); return line != nil && line != first })
		if err := open().send(local.InletPrompt{ID: "one", Conversation: inletTalk, Text: inletWords}); err != nil {
			t.Fatal(err)
		}
		if p := <-got; p.Text != inletWords {
			t.Errorf("got %+v", p)
		}
		// More helpers than slots do not keep other callers out.
		if answer := <-ask(path, local.Request{Op: local.OpInletAck, Inlet: &local.Inlet{ID: "none", Outcome: local.InletTaken}}); answer.Code != local.CodeNotInSession {
			t.Errorf("%+v", answer)
		}
		hangUp()
		waitUntil(t, "its end", func() bool { return open() == nil })
	})
}

func TestInletThief(t *testing.T) {
	path := os.Getenv("INLET_THIEF")
	if path == "" {
		t.Skip("run by TestInletSocket")
	}
	cli, _ := strconv.Atoi(os.Getenv("INLET_CLI"))
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	answer, err := local.OpenInlet(ctx, path, local.Inlet{CLI: "claude", PID: cli}, func(local.InletPrompt) error { return nil })
	fmt.Println("answer:", answer.Code, err)
}

func TestInletCodex(t *testing.T) {
	// A program named codex with a queue in a file. takes says when the terminal takes the row.
	program := func(t *testing.T, version, takes string) (codexWay, string) {
		dir := t.TempDir()
		file := filepath.Join(dir, "codex")
		script := `#!/bin/sh
echo "$*" >> '` + dir + `/argv'
[ "$1" = --version ] && { echo "codex-cli ` + version + `"; exit; }
[ "$CODEX_HOME" = '` + dir + `' ] || exit 1
n=0; lists=0
while IFS= read -r line; do
  case "$line" in *'"initialized"'*) continue;; esac
  n=$((n+1))
  case "$line" in
  *'"initialize"'*) echo "{\"id\":$n,\"result\":{}}"; echo '{"method":"note","params":{}}';;
  *queue/add*) printf '%s\n' "$line" >> '` + dir + `/added'
    case ` + takes + ` in
    refused) echo "{\"id\":$n,\"error\":{\"code\":-1,\"message\":\"no rollout found\"}}";;
    dies) exit 1;;
    *) echo "{\"id\":$n,\"result\":{\"queuedSubmission\":{\"id\":\"q1\"}}}";;
    esac;;
  *queue/list*) lists=$((lists+1))
    if [ ` + takes + ` = soon ] && [ $lists -gt 1 ]; then echo "{\"id\":$n,\"result\":{\"data\":[],\"nextCursor\":null}}"
    else echo "{\"id\":$n,\"result\":{\"data\":[{\"id\":\"q1\"}],\"nextCursor\":null}}"; fi;;
  *queue/delete*) echo delete >> '` + dir + `/added'
    if [ ` + takes + ` = late ]; then echo "{\"id\":$n,\"result\":{\"deleted\":false}}"
    else echo "{\"id\":$n,\"result\":{\"deleted\":true}}"; fi;;
  esac
done
`
		if err := os.WriteFile(file, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		return codexWay{program: file, home: dir, thread: inletTalk, pid: 600}, dir
	}

	t.Run("[TC-PDCOORD-342] the words go into the thread's queue by standard input, never as an argument", func(t *testing.T) {
		way, dir := program(t, "0.180.0", "soon")
		c := codexInlets{takes: 5 * time.Second}
		if got := c.give(t.Context(), way, "one", inletWords, shown); got != local.InletTaken {
			t.Fatal(got)
		}
		argv, _ := os.ReadFile(filepath.Join(dir, "argv"))
		added, _ := os.ReadFile(filepath.Join(dir, "added"))
		if string(argv) != "app-server\n" || !strings.Contains(string(added), "🚀") || !strings.Contains(string(added), inletTalk) || !strings.Contains(string(added), `"clientUserMessageId":"one"`) || strings.Contains(string(added), "delete") {
			t.Errorf("argv %q, added %q", argv, added)
		}
	})

	t.Run("[TC-PDCOORD-344] what Codex does not take is out of its queue again before the message is held", func(t *testing.T) {
		for takes, want := range map[string]string{"never": local.InletLater, "late": local.InletTaken, "refused": local.InletGone, "dies": local.InletUnsure} {
			way, dir := program(t, "0.180.0", takes)
			c := codexInlets{takes: 300 * time.Millisecond}
			if got := c.give(t.Context(), way, "one", inletWords, shown); got != want {
				t.Errorf("%s: %s, want %s", takes, got, want)
			}
			added, _ := os.ReadFile(filepath.Join(dir, "added"))
			if deleted := strings.HasSuffix(string(added), "delete\n"); deleted != (takes == "never" || takes == "late") {
				t.Errorf("%s: %q", takes, added)
			}
		}
		way, _ := program(t, "0.180.0", "never")
		way.program += "-gone"
		c := codexInlets{takes: time.Second}
		if got := c.give(t.Context(), way, "one", inletWords, shown); got != local.InletGone {
			t.Errorf("no program: %s", got)
		}
		// A dispatch that is about to run out takes the text back first.
		ctx, cancel := context.WithTimeout(t.Context(), 2300*time.Millisecond)
		defer cancel()
		way, _ = program(t, "0.180.0", "never")
		c.takes = time.Minute
		if got := c.give(ctx, way, "one", inletWords, shown); got != local.InletLater {
			t.Errorf("at the deadline: %s", got)
		}
	})

	t.Run("[TC-PDCOORD-342] a Codex takes prompts when its hooks named the thread, its transcript is there and it is new enough", func(t *testing.T) {
		for version, want := range map[string]bool{"0.180.0": true, "0.179.9": false, "": false} {
			way, dir := program(t, version, "soon")
			h := newInletHost(t, "codex", "")
			h.inlets.lines = nil
			told := make(chan struct{}, 1)
			h.inlets.codex = newCodexInlets(h.inlets.store, func() { told <- struct{}{} })
			h.inlets.codex.program = func(int) string { return way.program }
			h.inlets.codex.home = func(int) string { return "" }
			h.inlets.codex.same = func(int, string) bool { return true }
			transcript := filepath.Join(dir, "sessions", "2026", "rollout.jsonl")
			record := func(conversation string) {
				if err := h.inlets.store.Write(activity.NativeKey(inletNative), activity.HookRecord{Adapter: "codex", State: activity.StateIdle, PID: 600, Conversation: conversation, ConversationTranscript: transcript, ConversationAt: time.Now().UnixMilli(), At: time.Now().UnixMilli()}); err != nil {
					t.Fatal(err)
				}
			}
			record(inletTalk)
			seen := h.look(activity.StateIdle, "codex")
			if h.takesPrompts(t.Context(), "native:"+inletNative, seen.activity, nil) {
				t.Error("told with no transcript")
			}
			if err := os.MkdirAll(filepath.Dir(transcript), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(transcript, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			_ = h.takesPrompts(t.Context(), "native:"+inletNative, seen.activity, nil)
			if want {
				<-told
			} else {
				waitUntil(t, "the version", func() bool {
					h.inlets.codex.mu.Lock()
					defer h.inlets.codex.mu.Unlock()
					for _, known := range h.inlets.codex.versions {
						return known != nil
					}
					return false
				})
			}
			if got := h.takesPrompts(t.Context(), "native:"+inletNative, seen.activity, nil); got != want {
				t.Errorf("%q: %v", version, got)
			}
			if !want {
				h.want("one", "INLET_GONE", 0)
				continue
			}
			h.want("one", "ok", 0)
			h.want("one", "ok", 0)
			stopped := h.look(activity.StateIdle, "codex")
			stopped.activity.Ended = new(activity.EndedInterrupt)
			h.target.looks = []dispatchLook{stopped}
			h.want("two", "INLET_LATER", 0)
			added, _ := os.ReadFile(filepath.Join(dir, "added"))
			if strings.Count(string(added), "queue/add") != 1 {
				t.Errorf("added %q", added)
			}
			// `/new`: the terminal shows another thread now.
			record("another")
			if h.takesPrompts(t.Context(), "native:"+inletNative, seen.activity, nil) {
				t.Error("told for a thread the terminal left")
			}
		}
	})

	t.Run("[TC-PDCOORD-342] the home is the one the transcript is in", func(t *testing.T) {
		if got := codexHomeOf("/nowhere/sessions/x.jsonl"); got != "" {
			t.Errorf("a transcript that is not there: %q", got)
		}
		child := exec.Command("cat")
		in, _ := child.StdinPipe()
		if err := child.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = in.Close(); _ = child.Wait() }()
		if above := ancestry(child.Process.Pid); len(above) < 2 || above[1] != os.Getpid() {
			t.Errorf("%v above a child of %d", above, os.Getpid())
		}
	})
}
