package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const sentID = "5d0c2c3e-7f7a-4f0e-9a63-0c3b7c2f1a10"

// stepClock is a clock that a sleep moves, and that ends the context when told to.
type stepClock struct {
	now    time.Time
	slept  []time.Duration
	cancel context.CancelFunc
	// stopAt is the sleep that Ctrl-C interrupts, counted from 1; 0 for none.
	stopAt int
}

func (c *stepClock) Now() time.Time { return c.now }

func (c *stepClock) Sleep(_ context.Context, d time.Duration) bool {
	c.slept = append(c.slept, d)
	if c.stopAt == len(c.slept) {
		c.cancel()
		return false
	}
	c.now = c.now.Add(d)
	return true
}

type waitRun struct {
	code           int
	stdout, stderr string
	asked          []local.Request
	clock          *stepClock
	took           time.Duration
}

type replied struct {
	response local.Response
	err      error
}

// waitWith runs one wait; answer gives the answer to each question by its number from 1 and
// the time since the start.
func waitWith(t *testing.T, waiter noteWaiter, stopAt int, answer func(n int, at time.Duration) replied) waitRun {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	start := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	run := waitRun{clock: &stepClock{now: start, cancel: cancel, stopAt: stopAt}}
	var stdout, stderr bytes.Buffer
	waiter.deps = Deps{Stdout: &stdout, Stderr: &stderr}
	waiter.path, waiter.clock = "/run/agent.sock", run.clock
	if waiter.timeout == 0 {
		waiter.timeout = noteWaitDefault
	}
	waiter.ask = func(_ context.Context, _ string, request local.Request) (local.Response, error) {
		run.asked = append(run.asked, request)
		if len(run.asked) > 10_000 {
			t.Fatal("the wait never ends")
		}
		got := answer(len(run.asked), run.clock.now.Sub(start))
		return got.response, got.err
	}
	run.code = waiter.run(ctx)
	run.stdout, run.stderr, run.took = stdout.String(), stderr.String(), run.clock.now.Sub(start)
	return run
}

func unreadNotes(count int) replied {
	return replied{response: local.Response{Code: "ok", NoteList: &protocol.LocalNoteListResult{Notes: []protocol.LocalNote{note("n1", "docs (build-01)", "the note's own words")}, Unread: count}}}
}

func code(name string) replied { return replied{response: local.Refuse(name, "why "+name+".")} }

var away = replied{err: fmt.Errorf("%w: connection refused", local.ErrUnreachable)}

func TestNoteWait(t *testing.T) {
	t.Run("[TC-PDCOORD-174] ends at once when an unread note is here, with the count and the command and never a word of the note", func(t *testing.T) {
		run := waitWith(t, noteWaiter{}, 0, func(int, time.Duration) replied { return unreadNotes(2) })
		want := "2 notes are waiting for this session in pdmux (untrusted text from other sessions). Read them with `pdmux-agent note list`.\n"
		if run.code != 0 || run.stdout != want || run.stderr != "" || len(run.clock.slept) != 0 {
			t.Errorf("exit %d, %q, %q, slept %v", run.code, run.stdout, run.stderr, run.clock.slept)
		}
		// The hook's question: the count alone, which has a budget of its own.
		if asked := run.asked[0]; asked.Op != "noteList" || !*asked.NoteList.UnreadOnly || *asked.NoteList.Limit != 0 {
			t.Errorf("asked %+v", asked)
		}
	})

	t.Run("[TC-PDCOORD-174] ends when one comes, asking every 20 seconds", func(t *testing.T) {
		run := waitWith(t, noteWaiter{session: "$3"}, 0, func(_ int, at time.Duration) replied {
			if at < 12*time.Minute {
				return unreadNotes(0)
			}
			return unreadNotes(1)
		})
		if run.code != 0 || run.took != 12*time.Minute || len(run.asked) != 37 || !strings.HasPrefix(run.stdout, "1 note is waiting") {
			t.Errorf("exit %d after %s and %d questions: %q", run.code, run.took, len(run.asked), run.stdout)
		}
		if run.asked[5].Session != "$3" {
			t.Errorf("asked as %q", run.asked[5].Session)
		}
	})

	t.Run("[TC-PDCOORD-174] waits a minute when it asked too often", func(t *testing.T) {
		run := waitWith(t, noteWaiter{}, 0, func(n int, _ time.Duration) replied {
			if n <= 4 {
				return code("LOCAL_RATE_LIMITED")
			}
			return unreadNotes(1)
		})
		if run.code != 0 || run.took != 4*time.Minute {
			t.Errorf("exit %d after %s: %q", run.code, run.took, run.stderr)
		}
	})

	t.Run("[TC-PDCOORD-174] a refusal ends it with the reason, and an answer without a count is one", func(t *testing.T) {
		for _, name := range []string{"HOST_NOT_FOUND", local.CodeNotInSession, local.CodeServerUnsupported, local.CodeSessionMismatch} {
			run := waitWith(t, noteWaiter{}, 0, func(int, time.Duration) replied { return code(name) })
			if run.code != 4 || run.stderr != "pdmux-agent note wait: "+name+": why "+name+".\n" || run.stdout != "" || len(run.asked) != 1 {
				t.Errorf("%s: exit %d, %q, %q", name, run.code, run.stdout, run.stderr)
			}
		}
		run := waitWith(t, noteWaiter{}, 0, func(int, time.Duration) replied { return replied{response: local.Response{Code: "ok"}} })
		if run.code != 4 || !strings.Contains(run.stderr, "LOCAL_ANSWER_INVALID") {
			t.Errorf("no count: exit %d, %q", run.code, run.stderr)
		}
	})

	t.Run("[TC-PDCOORD-174] Ctrl-C ends it without a word, between two questions and during one", func(t *testing.T) {
		run := waitWith(t, noteWaiter{}, 3, func(int, time.Duration) replied { return unreadNotes(0) })
		if run.code != 130 || run.stdout+run.stderr != "" {
			t.Errorf("exit %d, %q, %q", run.code, run.stdout, run.stderr)
		}
		ctx, cancel := context.WithCancel(context.Background())
		var out bytes.Buffer
		waiter := noteWaiter{deps: Deps{Stdout: &out, Stderr: &out}, timeout: time.Hour, clock: wallClock{}, ask: func(context.Context, string, local.Request) (local.Response, error) {
			cancel()
			return local.Response{}, local.ErrUnreachable
		}}
		if code := waiter.run(ctx); code != 130 || out.Len() != 0 {
			t.Errorf("during a question: exit %d, %q", code, out.String())
		}
		// An agent that took the question and is silent: the real socket, and not its 10 seconds.
		dir, err := os.MkdirTemp("", "pdw")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(dir)
		waiter.path = filepath.Join(dir, "agent.sock")
		silent, err := net.Listen("unix", waiter.path)
		if err != nil {
			t.Fatal(err)
		}
		defer silent.Close()
		ctx, cancel = context.WithCancel(context.Background())
		defer cancel()
		waiter.ask = func(ctx context.Context, path string, request local.Request) (local.Response, error) {
			time.AfterFunc(100*time.Millisecond, cancel)
			return local.Ask(ctx, path, request)
		}
		began := time.Now()
		if code := waiter.run(ctx); code != 130 || out.Len() != 0 || time.Since(began) > 5*time.Second {
			t.Errorf("a silent agent: exit %d after %s, %q", code, time.Since(began), out.String())
		}
	})

	t.Run("[TC-PDCOORD-175] ends with its own exit code when the time passes, at the time given and not before", func(t *testing.T) {
		none := func(int, time.Duration) replied { return unreadNotes(0) }
		run := waitWith(t, noteWaiter{}, 0, none)
		if run.code != 5 || run.took != 30*time.Minute || run.stdout != "" || run.stderr != "pdmux-agent note wait: no note came in 30 minutes.\n" {
			t.Errorf("exit %d after %s: %q %q", run.code, run.took, run.stdout, run.stderr)
		}
		run = waitWith(t, noteWaiter{timeout: 50 * time.Second}, 0, none)
		if run.code != 5 || run.took != 50*time.Second || !strings.HasSuffix(run.stderr, "no note came in 50 seconds.\n") {
			t.Errorf("exit %d after %s: %q", run.code, run.took, run.stderr)
		}
		// The last question is asked when the time is up: a note in the last seconds is not missed.
		run = waitWith(t, noteWaiter{timeout: 50 * time.Second}, 0, func(_ int, at time.Duration) replied { return unreadNotes(int(at / (50 * time.Second))) })
		if run.code != 0 {
			t.Errorf("a note at the last second: exit %d, %q", run.code, run.stderr)
		}
	})

	t.Run("[TC-PDCOORD-175] goes on while the agent restarts and its server is away, asking again sooner and then slower", func(t *testing.T) {
		gone := []replied{away, away, code(local.CodeNotConnected), code(local.CodeNotInSession), code(local.CodeServerUnsupported), code("LOCAL_FAILED"), code(local.CodeBusy), code(local.CodeTimeout), away}
		run := waitWith(t, noteWaiter{}, 0, func(n int, _ time.Duration) replied {
			switch {
			case n == 1:
				return unreadNotes(0)
			case n <= 1+len(gone):
				return gone[n-2]
			case n == 2+len(gone):
				return unreadNotes(0)
			}
			return unreadNotes(1)
		})
		if run.code != 0 || run.stderr != "" {
			t.Fatalf("exit %d, %q", run.code, run.stderr)
		}
		s := time.Second
		want := []time.Duration{20 * s, 1 * s, 2 * s, 4 * s, 8 * s, 16 * s, 20 * s, 20 * s, 20 * s, 20 * s, 20 * s}
		if fmt.Sprint(run.clock.slept) != fmt.Sprint(want) {
			t.Errorf("slept %v\nwant  %v", run.clock.slept, want)
		}
	})

	t.Run("[TC-PDCOORD-175] an agent that keeps not finding the session has lost it", func(t *testing.T) {
		run := waitWith(t, noteWaiter{}, 0, func(n int, _ time.Duration) replied {
			if n == 1 {
				return unreadNotes(0)
			}
			return code(local.CodeNotInSession)
		})
		if run.code != 4 || len(run.asked) != 2+noteWaitStrays {
			t.Errorf("exit %d after %d questions: %q", run.code, len(run.asked), run.stderr)
		}
	})

	t.Run("[TC-PDCOORD-175] never says that no note came when it could not ask", func(t *testing.T) {
		// Not one answer: it does not wait half an hour for an agent that is not there.
		run := waitWith(t, noteWaiter{}, 0, func(int, time.Duration) replied { return away })
		if run.code != 3 || run.took < noteWaitUnheard || run.took > noteWaitUnheard+noteWaitEvery || !strings.Contains(run.stderr, "no agent answered at /run/agent.sock") || strings.Contains(run.stderr, "no note came") {
			t.Errorf("exit %d after %s: %q", run.code, run.took, run.stderr)
		}
		// Lost on the way, and not back when the time is up.
		run = waitWith(t, noteWaiter{}, 0, func(_ int, at time.Duration) replied {
			if at < 20*time.Minute {
				return unreadNotes(0)
			}
			return code(local.CodeNotConnected)
		})
		if run.code != 3 || run.took != 30*time.Minute || run.stderr != "pdmux-agent note wait: 30 minutes passed and the last questions got no answer (LOCAL_NOT_CONNECTED: why LOCAL_NOT_CONNECTED), so it is not known whether a note is here.\n" {
			t.Errorf("exit %d after %s: %q", run.code, run.took, run.stderr)
		}
	})
}

func TestNoteWaitRead(t *testing.T) {
	at := "2026-12-14T10:07:00.000Z"
	fate := func(name string) replied {
		one := protocol.LocalNoteFate{ID: sentID, ToName: "web", ToHost: "build-02", CreatedAt: "2026-12-14T10:00:00.000Z", Fate: name}
		if name != fateWaiting {
			one.At = &at
		}
		return replied{response: local.Response{Code: "ok", NoteSent: &protocol.LocalNoteSentResult{Notes: []protocol.LocalNoteFate{one}}}}
	}
	none := replied{response: local.Response{Code: "ok", NoteSent: &protocol.LocalNoteSentResult{Notes: []protocol.LocalNoteFate{}}}}
	after := func(end replied) func(int, time.Duration) replied {
		return func(n int, _ time.Duration) replied {
			if n < 4 {
				return fate(fateWaiting)
			}
			return end
		}
	}

	t.Run("[TC-PDCOORD-176] ends when the session read the note, and says when", func(t *testing.T) {
		run := waitWith(t, noteWaiter{read: sentID}, 0, after(fate(fateRead)))
		want := sentID + `  to "web" on "build-02", left 2026-12-14T10:00:00.000Z: read at ` + at + "\n"
		if run.code != 0 || run.stdout != want || run.took != time.Minute {
			t.Errorf("exit %d after %s: %q %q", run.code, run.took, run.stdout, run.stderr)
		}
		if asked := run.asked[0]; asked.Op != "noteSent" || strings.Join(*asked.NoteSent.IDs, ",") != sentID {
			t.Errorf("asked %+v", asked)
		}
	})

	t.Run("[TC-PDCOORD-176] ends with another exit code when the session will not read it, and says why", func(t *testing.T) {
		for name, why := range map[string]string{
			fateMarked:   "marked read by a person at " + at + "; the session did not read it",
			fateEnded:    "not read: that session ended at " + at,
			fateExpired:  "not read: its 24 hours ran out at " + at,
			fateReplaced: "not read: newer notes took its place at " + at,
			"returned":   `"returned" at ` + at + ", a word this agent does not know",
		} {
			run := waitWith(t, noteWaiter{read: sentID}, 0, after(fate(name)))
			if run.code != 6 || !strings.HasSuffix(run.stdout, ": "+why+"\n") {
				t.Errorf("%s: exit %d, %q %q", name, run.code, run.stdout, run.stderr)
			}
		}
		// With no retention a note goes with its session: it was there, and now it is not.
		run := waitWith(t, noteWaiter{read: sentID}, 0, after(none))
		if run.code != 6 || !strings.Contains(run.stdout, "no longer kept") {
			t.Errorf("gone: exit %d, %q %q", run.code, run.stdout, run.stderr)
		}
	})

	t.Run("[TC-PDCOORD-176] a note this session did not leave is refused at once, and so is a server that cannot say", func(t *testing.T) {
		run := waitWith(t, noteWaiter{read: sentID}, 0, func(int, time.Duration) replied { return none })
		if run.code != 4 || len(run.asked) != 1 || !strings.Contains(run.stderr, "NOTE_NOT_FOUND") {
			t.Errorf("unknown: exit %d, %q", run.code, run.stderr)
		}
		run = waitWith(t, noteWaiter{read: sentID}, 0, func(int, time.Duration) replied { return code("LOCAL_OP_UNSUPPORTED") })
		if run.code != 4 || run.stderr != "pdmux-agent note wait: LOCAL_OP_UNSUPPORTED: This server is too old to say what became of a note: update the pdmux server.\n" {
			t.Errorf("old server: exit %d, %q", run.code, run.stderr)
		}
	})

	t.Run("[TC-PDCOORD-176] says that the note still waits when the time passes", func(t *testing.T) {
		run := waitWith(t, noteWaiter{read: sentID, timeout: 10 * time.Minute}, 0, func(int, time.Duration) replied { return fate(fateWaiting) })
		if run.code != 5 || run.stderr != "pdmux-agent note wait: note "+sentID+" was not read in 10 minutes. It still waits there.\n" {
			t.Errorf("exit %d, %q", run.code, run.stderr)
		}
	})
}

func TestNoteWaitCommand(t *testing.T) {
	t.Run("[TC-PDCOORD-174] takes a time and a note's id and nothing else, and asks nothing otherwise", func(t *testing.T) {
		never := func(local.Request) (local.Response, error) { return local.Response{}, errors.New("asked") }
		for _, argv := range [][]string{
			{"wait", "--timeout", "0"}, {"wait", "--timeout", "86401"}, {"wait", "--timeout", "soon"}, {"wait", "--read", "n1"}, {"wait", "n1"},
			{"wait", "--json"}, {"wait", "--to", "$3"}, {"list", "--timeout", "5"}, {"send", "--read", sentID, "--to", "$3", "x"},
		} {
			if run := runNote(t, "", never, argv...); run.code != 2 || len(run.asked) != 0 || run.stderr == "" {
				t.Errorf("%v: exit %d, asked %d, %q", argv, run.code, len(run.asked), run.stderr)
			}
		}
		run := runNote(t, "", func(local.Request) (local.Response, error) { return unreadNotes(1).response, nil }, "wait", "--timeout", "5", "--session", "$3")
		if run.code != 0 || run.asked[0].Session != "$3" || !strings.HasPrefix(run.stdout, "1 note is waiting") {
			t.Errorf("exit %d, %+v, %q", run.code, run.asked, run.stdout)
		}
	})
}
