//go:build linux || darwin

package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestCodexQueue(t *testing.T) {
	const native, thread = "c110bcad-fa13-440e-a3b1-7849f201ca84", "01a2b054-9de3-7480-8d4f-aebb8ca724be"
	type world struct {
		*codexQueue
		argv       []string
		version    string
		unread     int
		newest     time.Time
		on, known  bool
		asked      int
		ran        [][]string
		began, end int
		clock      time.Time
		versions   int
		homes      []string
		file       string
		home       string
		seen       bool
		broken     bool
	}
	idle := codexIdle{native: native, conversation: thread}
	start := func(t *testing.T) *world {
		w := &world{argv: []string{"/opt/codex/codex"}, version: "codex-cli 0.180.0\n", unread: 1, on: true, known: true, seen: true, clock: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
		w.newest = w.clock
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		if err := store.Write(activity.NativeKey(native), activity.HookRecord{Adapter: "codex", State: activity.StateIdle, PID: 777, Conversation: thread, At: time.Now().UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		w.codexQueue = &codexQueue{
			store: store, command: "/opt/pdmux/bin/pdmux-agent", logger: log.New(log.Options{}),
			versions: map[string]string{}, rests: map[string]time.Time{},
			at: func(ctx context.Context, idle codexIdle) (codexTerminal, bool) {
				return codexKey(ctx, store, idle)
			},
			shows:   func(context.Context, codexIdle, codexTerminal) bool { return true },
			program: func(int) string { return w.file },
			env: func(_ int, name string) (string, bool) {
				if name != "CODEX_HOME" {
					t.Errorf("read %s", name)
				}
				return w.home, w.seen
			},
			find: func(_ context.Context, pid int) (protocol.LocalSession, bool, bool) {
				id := native
				return protocol.LocalSession{Backend: "native", SessionID: &id}, pid == 777, true
			},
			ask: func(_ context.Context, r local.Request, _ protocol.LocalSession) local.Response {
				w.asked++
				if r.Op != "noteList" || *r.NoteList.Limit != 0 {
					t.Errorf("asked %+v", r)
				}
				at := w.newest.Format(time.RFC3339)
				list := &protocol.LocalNoteListResult{Unread: w.unread, NewestAt: &at}
				if w.known {
					list.MayWake = &w.on
				}
				return local.Response{Code: local.CodeOK, NoteList: list}
			},
			conn:  func() uint64 { return 4 },
			wakes: local.NoteWakes,
			argv:  func(int) []string { return w.argv },
			run: func(_ context.Context, home, name string, args ...string) (string, error) {
				if args[0] == "--version" {
					w.versions++
					return w.version, nil
				}
				// As the program does: no such thread is an error.
				if args[0] != "queue" || args[2] != thread || w.broken {
					return "", fmt.Errorf("exit status 1")
				}
				w.homes = append(w.homes, home)
				w.ran = append(w.ran, append([]string{name}, args...))
				return "", nil
			},
			own: func(string) func() { w.began++; return func() { w.end++ } },
			now: func() time.Time { return w.clock },
		}
		return w
	}

	t.Run("[TC-PDCOORD-333] an idle conversation gets the one sentence in its own queue, once for each note, as the agent's prompt", func(t *testing.T) {
		w := start(t)
		w.tell(context.Background(), idle)
		w.tell(context.Background(), idle)
		if len(w.ran) != 1 || w.began != 1 || w.end != 1 {
			t.Fatalf("queued %v, marked %d %d", w.ran, w.began, w.end)
		}
		got := w.ran[0]
		if got[0] != "/opt/codex/codex" || strings.Join(got[1:4], " ") != "queue --thread "+thread || got[4] != "--message" || !reminderLine.MatchString(got[5]) {
			t.Errorf("ran %q", got)
		}
		w.newest = w.newest.Add(time.Minute)
		w.tell(context.Background(), idle)
		if len(w.ran) != 2 {
			t.Errorf("a later note was not told: %d", len(w.ran))
		}
	})

	t.Run("[TC-PDCOORD-333] a conversation the terminal has left, a Codex that is gone and the shared server's are not guessed at", func(t *testing.T) {
		w := start(t)
		w.tell(context.Background(), codexIdle{native: native, conversation: "01a2b054-0000-7480-8d4f-aebb8ca724be"})
		w.argv = nil
		w.tell(context.Background(), idle)
		w.argv = []string{"/usr/bin/vim"}
		w.tell(context.Background(), idle)
		if len(w.ran) != 0 || w.asked != 0 {
			t.Errorf("queued %v, asked %d", w.ran, w.asked)
		}
	})

	t.Run("[TC-PDCOORD-336] switched off, an older Codex, and a server that does not say leave it to pdmux", func(t *testing.T) {
		w := start(t)
		w.on = false
		w.tell(context.Background(), idle)
		w.tell(context.Background(), idle)
		if w.asked != 1 {
			t.Errorf("switched off, it was asked %d times in one minute", w.asked)
		}
		w.clock = w.clock.Add(codexQueueOff)
		w.file = "/opt/codex/older/codex"
		w.on, w.version = true, "codex-cli 0.179.9\n"
		w.tell(context.Background(), idle)
		w.tell(context.Background(), idle)
		if w.asked != 1 || w.versions != 2 {
			t.Errorf("an older Codex: asked the server %d times, its version %d", w.asked, w.versions)
		}
		w.clock = w.clock.Add(codexQueueOff)
		w.file = "/opt/codex/newer/codex"
		w.version, w.known = "codex-cli 0.180.0\n", false
		w.tell(context.Background(), idle)
		w.tell(context.Background(), idle)
		if len(w.ran) != 0 || w.asked != 2 {
			t.Errorf("queued %v, asked %d times", w.ran, w.asked)
		}
	})

	t.Run("[TC-PDCOORD-333] a told note that stays unread runs no Codex, and its version is asked once for each file", func(t *testing.T) {
		w := start(t)
		w.file = filepath.Join(t.TempDir(), "codex")
		if err := os.WriteFile(w.file, nil, 0o700); err != nil {
			t.Fatal(err)
		}
		look := func(times int) {
			for range times {
				w.clock = w.clock.Add(codexQueueEvery)
				w.tell(context.Background(), idle)
			}
		}
		look(20)
		if len(w.ran) != 1 || w.versions != 1 || w.asked != 20 {
			t.Errorf("queued %d, asked for the version %d times in %d questions", len(w.ran), w.versions, w.asked)
		}
		w.newest = w.newest.Add(time.Minute)
		look(1)
		if len(w.ran) != 2 || w.versions != 1 {
			t.Errorf("a later note: queued %d, %d versions", len(w.ran), w.versions)
		}
		if err := os.Chtimes(w.file, w.clock, w.clock); err != nil {
			t.Fatal(err)
		}
		w.version, w.newest = "codex-cli 0.179.0\n", w.newest.Add(time.Minute)
		look(3)
		if len(w.ran) != 2 || w.versions != 2 {
			t.Errorf("a replaced Codex: queued %d, %d versions", len(w.ran), w.versions)
		}
	})

	t.Run("[TC-PDCOORD-361] a Codex that took no word leaves the note's next turn to pdmux, so nobody asks until it has passed", func(t *testing.T) {
		w := start(t)
		w.broken = true
		began := w.clock
		for w.clock.Sub(began) < codexQueueFailed {
			w.tell(context.Background(), idle)
			w.clock = w.clock.Add(codexQueueEvery)
		}
		if w.asked != 1 {
			t.Errorf("asked %d times", w.asked)
		}
		w.broken = false
		w.newest = w.clock
		w.tell(context.Background(), idle)
		if w.asked != 2 || len(w.ran) != 1 {
			t.Errorf("then asked %d times, queued %d", w.asked, len(w.ran))
		}
	})

	t.Run("[TC-PDCOORD-333] a Codex started by its bare name is asked where it is; one that is nowhere known is left alone", func(t *testing.T) {
		w := start(t)
		w.argv = []string{"codex", "--no-daemon"}
		w.tell(context.Background(), idle)
		if len(w.ran) != 0 || w.asked != 0 {
			t.Fatalf("ran %v from nowhere", w.ran)
		}
		w.file = "/srv/vendor/codex"
		w.tell(context.Background(), idle)
		if len(w.ran) != 1 || w.ran[0][0] != "/srv/vendor/codex" {
			t.Errorf("ran %v", w.ran)
		}
	})

	t.Run("[TC-PDCOORD-333] the words go to the Codex home of the session; where that is not known none are said to have gone", func(t *testing.T) {
		w := start(t)
		w.seen = false
		w.tell(context.Background(), idle)
		w.seen, w.home = true, "not/absolute"
		w.tell(context.Background(), idle)
		if len(w.ran) != 0 || w.store.ReadNoteMark(activity.NativeKey(native)) != (activity.NoteMark{}) {
			t.Fatalf("queued %v, mark %+v", w.ran, w.store.ReadNoteMark(activity.NativeKey(native)))
		}
		w.home = "/srv/codex home"
		w.tell(context.Background(), idle)
		if len(w.ran) != 1 || w.homes[0] != w.home {
			t.Errorf("queued %v in %q", w.ran, w.homes)
		}

		t.Setenv("CODEX_HOME", "/the/agent's")
		show := filepath.Join(t.TempDir(), "codex")
		if err := os.WriteFile(show, []byte("#!/bin/sh\necho \"${CODEX_HOME-none}\"\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		for home, want := range map[string]string{"": "none\n", "/srv/codex home": "/srv/codex home\n"} {
			if got, err := runCodex(context.Background(), home, show); got != want || err != nil {
				t.Errorf("%q: ran with %q, %v", home, got, err)
			}
		}
	})

	t.Run("[TC-PDCOORD-333] a conversation left while pdmux was asked gets nothing, and the note stays untold", func(t *testing.T) {
		w := start(t)
		ask := w.ask
		w.codexQueue.ask = func(ctx context.Context, r local.Request, s protocol.LocalSession) local.Response {
			record, _ := w.store.Read(activity.NativeKey(native))
			record.Conversation = "01a2b054-0000-7480-8d4f-aebb8ca724be"
			if err := w.store.Write(activity.NativeKey(native), record); err != nil {
				t.Error(err)
			}
			return ask(ctx, r, s)
		}
		w.tell(context.Background(), idle)
		if len(w.ran) != 0 || w.asked != 1 || w.store.ReadNoteMark(activity.NativeKey(native)).ToldAt != 0 {
			t.Errorf("queued %v after %d questions", w.ran, w.asked)
		}
	})

	t.Run("[TC-PDCOORD-332] nothing is asked for a session in which another CLI's process waits", func(t *testing.T) {
		w := start(t)
		free, _ := w.store.HoldAsk(activity.NativeKey(native))
		w.tell(context.Background(), idle)
		if w.asked != 0 || len(w.ran) != 0 {
			t.Errorf("asked %d, queued %v", w.asked, w.ran)
		}
		free()
		w.tell(context.Background(), idle)
		w.tell(context.Background(), idle)
		if w.asked != 2 || len(w.ran) != 1 {
			t.Errorf("then asked %d, queued %v", w.asked, w.ran)
		}
	})

	t.Run("[TC-PDCOORD-333] in tmux it is the pane whose own Codex holds the conversation, and the session's notes", func(t *testing.T) {
		if _, err := exec.LookPath("tmux"); err != nil {
			t.Skip("tmux not installed")
		}
		dir := t.TempDir()
		t.Setenv("TMUX_TMPDIR", dir)
		t.Setenv("TMUX", "")
		tmux := func(args ...string) string {
			out, err := exec.Command("tmux", append([]string{"-L", "default", "-f", "/dev/null"}, args...)...).CombinedOutput()
			if err != nil {
				t.Skipf("tmux %v: %v %s", args, err, out)
			}
			return strings.TrimSpace(string(out))
		}
		tmux("new-session", "-d", "-s", "one", "sleep 60")
		defer func() { _ = exec.Command("tmux", "-L", "default", "kill-server").Run() }()
		tmux("split-window", "-t", "one", "sleep 60")
		session := tmux("display-message", "-p", "-t", "one", "#{session_id}")
		panes, ok := activity.ListPanes(context.Background(), "tmux")
		if !ok || len(panes) != 2 {
			t.Fatalf("panes %+v", panes)
		}
		store := &activity.HookStore{Dir: filepath.Join(dir, "activity")}
		idle := codexIdle{tmux: session, conversation: thread}
		for i, conversation := range []string{"01a2b054-0000-7480-8d4f-aebb8ca724be", thread} {
			record := activity.HookRecord{Adapter: "codex", State: activity.StateIdle, PID: 700 + i, Conversation: conversation}
			if _, ok := codexKey(context.Background(), store, idle); ok {
				t.Fatal("a pane that holds another conversation was taken")
			}
			if err := store.Write(panes[i].Key(), record); err != nil {
				t.Fatal(err)
			}
		}
		want := activity.SessionKeyIn(panes[1].Key(), &protocol.LocalSession{Backend: "tmux", TmuxID: &session})
		if found, ok := codexKey(context.Background(), store, idle); !ok || found != (codexTerminal{key: panes[1].Key(), session: want, pid: 701}) || want == panes[1].Key() {
			t.Errorf("found %+v, %v; want session %s", found, ok, want)
		}
	})

	t.Run("[TC-PDCOORD-331] [TC-PDCOORD-360] of the sessions, those whose Codex runs no turn, also with a draft in its box, and whose conversation is known", func(t *testing.T) {
		make := func(state, profile string, conversation *protocol.MuxConversation) protocol.MuxSession {
			id, typed := native, int64(9)
			session := protocol.NewMuxSession()
			session.SessionID = &id
			session.Activity = &protocol.MuxActivity{State: state, Profile: &profile, Conversation: conversation, HumanInputAt: &typed}
			return session
		}
		known := &protocol.MuxConversation{ID: thread}
		var typed sessionsTyped
		for _, state := range []string{activity.StateIdle, activity.StateDraft} {
			typed.note([]protocol.MuxSession{make(state, "codex", known), make(activity.StateBusy, "codex", known), make(activity.StateWaiting, "codex", known), make(state, "claude", known), make(state, "codex", nil)})
			if got := typed.idleCodex(); len(got) != 1 || got[0].native != native || got[0].conversation != thread || got[0].humanAt != 9 || got[0].seen == nil {
				t.Errorf("%s: %+v", state, got)
			}
		}
	})

	// wired is the queue as the agent makes it, over a Codex that just finished a turn: what
	// the look shows of the session, the keys and the hooks' record decide.
	wired := func(t *testing.T) (*inletHost, *codexQueue, *int, func(state, ended string)) {
		h := newInletHost(t, "codex", "")
		base := start(t)
		base.store = h.inlets.store
		h.activityHookDir = h.inlets.store.Dir
		queue := h.newCodexQueue()
		asked := new(int)
		ask := base.codexQueue.ask
		queue.program, queue.env, queue.argv, queue.run = base.codexQueue.program, base.codexQueue.env, base.codexQueue.argv, base.codexQueue.run
		queue.find, queue.conn, queue.own = base.codexQueue.find, base.codexQueue.conn, base.codexQueue.own
		queue.ask = func(ctx context.Context, r local.Request, s protocol.LocalSession) local.Response {
			*asked++
			return ask(ctx, r, s)
		}
		record, _ := h.inlets.store.Read(activity.NativeKey(inletNative))
		record.PID, record.Conversation = 777, thread
		if err := h.inlets.store.Write(activity.NativeKey(inletNative), record); err != nil {
			t.Fatal(err)
		}
		look := func(state, ended string) {
			id, profile := inletNative, "codex"
			session := protocol.NewMuxSession()
			session.SessionID = &id
			session.Activity = &protocol.MuxActivity{State: state, Profile: &profile, Conversation: &protocol.MuxConversation{ID: thread}}
			if ended != "" {
				session.Activity.Ended = &ended
			}
			h.typed.note([]protocol.MuxSession{session})
			for _, idle := range h.typed.idleCodex() {
				queue.tell(context.Background(), idle)
			}
		}
		return h, queue, asked, look
	}

	t.Run("[TC-PDCOORD-369] after a turn the person stopped nothing is asked or queued, also with a draft, until the hooks say more", func(t *testing.T) {
		h, _, asked, look := wired(t)
		look(activity.StateIdle, activity.EndedInterrupt)
		look(activity.StateDraft, "")
		if *asked != 0 {
			t.Fatalf("asked %d times of a Codex that holds its queue", *asked)
		}
		record, _ := h.inlets.store.Read(activity.NativeKey(inletNative))
		record.At++
		if err := h.inlets.store.Write(activity.NativeKey(inletNative), record); err != nil {
			t.Fatal(err)
		}
		look(activity.StateIdle, activity.EndedStop)
		if *asked != 1 {
			t.Errorf("asked %d times after the next prompt", *asked)
		}
	})

	t.Run("[TC-PDCOORD-369] a Codex that may have left its conversation with /new is not asked for", func(t *testing.T) {
		h, _, asked, look := wired(t)
		h.inlets.input("native:"+inletNative, "/new\r", "")
		look(activity.StateIdle, activity.EndedStop)
		if *asked != 0 {
			t.Errorf("asked %d times", *asked)
		}
	})

	t.Run("[TC-PDCOORD-369] left while pdmux was asked, nothing is queued and the note stays untold", func(t *testing.T) {
		h, queue, _, look := wired(t)
		ask, ran := queue.ask, queue.run
		queued := 0
		queue.run = func(ctx context.Context, home, name string, args ...string) (string, error) {
			if args[0] == "queue" {
				queued++
			}
			return ran(ctx, home, name, args...)
		}
		queue.ask = func(ctx context.Context, r local.Request, s protocol.LocalSession) local.Response {
			h.inlets.input("native:"+inletNative, "/new\r", "")
			return ask(ctx, r, s)
		}
		look(activity.StateIdle, activity.EndedStop)
		if queued != 0 || h.inlets.store.ReadNoteMark(activity.NativeKey(inletNative)).ToldAt != 0 {
			t.Errorf("queued %d", queued)
		}
	})

}
