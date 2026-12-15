package activity

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestSlowLooks(t *testing.T) {
	start := time.UnixMilli(1_797_000_000_000)
	at := func(ms int) time.Time { return start.Add(time.Duration(ms) * time.Millisecond) }
	// kept plays the agent's looks, each taking `took` ms, at a question that
	// stays open: they begin a second apart counted from their begin, back to
	// back when slower. A key at k answers it. A look running at the key may
	// read the screen after the key closed the question; the look after the
	// key (250 ms after the running one ends, or the next on the rhythm) finds
	// a running turn. kept reports whether the key stayed an answer.
	kept := func(took, k int) bool {
		clock := 0
		o := NewObserver(Options{Now: func() time.Time { return at(clock) }, TranscriptRoots: []string{}})
		look := func(b int, found Look) int64 {
			o.LookBegins(at(b))
			defer o.LookEnds(at(b))
			clock = b + took
			return o.LookedAt("$1", found, at(b))
		}
		b := 0
		for ; b+took <= k; b += max(1000, took) {
			look(b, Look{Open: true})
		}
		next := b
		clock = k
		if b <= k {
			o.LookBegins(at(b))
			if typing, _ := o.ViewerKeys("$1", "1", at(k)); typing {
				return false
			}
			clock = b + took
			if o.LookedAt("$1", Look{Settled: true}, at(b)) > 0 {
				return false
			}
			o.LookEnds(at(b))
			next = b + took + 250
		} else if typing, _ := o.ViewerKeys("$1", "1", at(k)); typing {
			return false
		}
		return look(next, Look{Settled: true}) == 0 && o.TmuxAnsweredAt("$1") == at(k).UnixMilli()
	}
	for _, took := range []int{100, 250, 500, 1000, 1600, 3000} {
		t.Run(fmt.Sprintf("[TC-PDAGENT-373] looks that take %d ms keep every answer", took), func(t *testing.T) {
			answers, total := 0, 0
			for k := 3000; k < 13000; k += 10 {
				total++
				if kept(took, k) {
					answers++
				}
			}
			t.Logf("looks of %d ms: %d of %d answers kept", took, answers, total)
			if answers != total {
				t.Errorf("looks of %d ms kept %d of %d answers", took, answers, total)
			}
		})
	}

	t.Run("[TC-PDAGENT-373] the look before a key is as old as its end, not its begin", func(t *testing.T) {
		clock := 1000
		o := NewObserver(Options{Now: func() time.Time { return at(clock) }, TranscriptRoots: []string{}})
		o.LookBegins(at(0))
		o.LookedAt("$1", Look{Open: true}, at(0))
		o.LookEnds(at(0))
		if typing, _ := o.ViewerKeys("$1", "1", at(1000).Add(FreshLook-100*time.Millisecond)); typing {
			t.Fatal("a key FreshLook after a slow look ENDED must be held")
		}
	})

	t.Run("[TC-PDAGENT-373] a look stuck past LookLimit neither keeps the look before it fresh nor holds keys", func(t *testing.T) {
		clock := 0
		o := NewObserver(Options{Now: func() time.Time { return at(clock) }, TranscriptRoots: []string{}})
		o.LookedAt("$1", Look{Open: true}, at(0))
		o.LookBegins(at(100))
		key := 100 + int(LookLimit.Milliseconds()) + 100
		clock = key
		if typing, _ := o.ViewerKeys("$1", "1", at(key)); !typing {
			t.Fatal("a key behind a stuck look must be typing")
		}
		o = NewObserver(Options{Now: func() time.Time { return at(clock) }, TranscriptRoots: []string{}})
		o.LookedAt("$1", Look{Open: true}, at(0))
		o.LookBegins(at(1000))
		if typing, _ := o.ViewerKeys("$1", "1", at(1200)); typing {
			t.Fatal("a key while a look runs must be held")
		}
		// AnswerHold after the key, the look still runs: the keys wait for it.
		if typing, _ := o.ViewerKeys("$1", "\r", at(1200).Add(AnswerHold+100*time.Millisecond)); typing {
			t.Fatal("keys behind a look that still runs must stay held")
		}
		late := 1000 + int(LookLimit.Milliseconds()) + 100
		if typing, _ := o.ViewerKeys("$1", "1", at(late)); !typing || o.TmuxTypedAt("$1") != at(1200).UnixMilli() {
			t.Fatalf("held keys behind a stuck look must turn typing at the first: typed at %d", o.TmuxTypedAt("$1"))
		}
	})
}

func TestListSessionPanes(t *testing.T) {
	t.Run("[TC-PDAGENT-374] a look at one session lists that session's panes alone", func(t *testing.T) {
		binary, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is required for this test")
		}
		// A server of this test's own, named by its socket path everywhere.
		root, err := os.MkdirTemp("/tmp", "pdmux-panes-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(root) })
		t.Setenv("TMUX", "")
		socket := filepath.Join(root, "s")
		wrapper := filepath.Join(root, "tmux")
		if err := os.WriteFile(wrapper, []byte(fmt.Sprintf("#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", binary, socket)), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
		for _, name := range []string{"one", "two"} {
			if output, err := exec.Command(wrapper, "new-session", "-d", "-s", name).CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, output)
			}
		}
		if output, err := exec.Command(wrapper, "split-window", "-t", "two").CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, output)
		}
		all, ok := ListPanes(context.Background(), wrapper)
		if !ok || len(all) != 3 {
			t.Fatalf("every pane: %d (%v), want 3", len(all), ok)
		}
		id, err := exec.Command(wrapper, "display-message", "-p", "-t", "two", "#{session_id}").Output()
		if err != nil {
			t.Fatal(err)
		}
		session := string(id[:len(id)-1])
		panes, ok := ListSessionPanes(context.Background(), wrapper, session)
		if !ok || len(panes) != 2 {
			t.Fatalf("panes of %s: %d (%v), want its 2", session, len(panes), ok)
		}
		for _, pane := range panes {
			if pane.Session != session || pane.ServerID == "" {
				t.Errorf("pane %+v is not of %s", pane, session)
			}
		}
	})
}
