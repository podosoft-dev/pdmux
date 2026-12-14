package agent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func tmuxRow(name, id string) protocol.MuxSession {
	session := protocol.NewMuxSession()
	session.Name = name
	session.TmuxID = &id
	return session
}

func nativeRow(name, id string) protocol.MuxSession {
	session := protocol.NewMuxSession()
	backend := "native"
	session.Name, session.Backend, session.SessionID = name, &backend, &id
	return session
}

func beatKeys(beat *protocol.HeartbeatFrame) []string {
	keys := []string{}
	for _, session := range beat.Heartbeat.Sessions {
		switch {
		case session.TmuxID != nil:
			keys = append(keys, session.Name+"="+*session.TmuxID)
		case session.SessionID != nil:
			keys = append(keys, session.Name+"="+*session.SessionID)
		}
	}
	return keys
}

// one is a tmux list of one session, for the cases where only its server counts.
var one = []protocol.MuxSession{tmuxRow("alpha", "$0")}

func TestTmuxServerReplaced(t *testing.T) {
	t.Run("[TC-PDAGENT-163] a replaced tmux server's $0 reaches the server only after a beat without the old $0", func(t *testing.T) {
		var mu sync.Mutex
		server := fmt.Sprintf("100:%d", time.Now().Add(-time.Hour).Unix())
		name := "alpha"
		deps := collect.Deps{
			Sessions: func(context.Context) collect.SessionReading {
				mu.Lock()
				defer mu.Unlock()
				return collect.SessionReading{
					Sessions:   []protocol.MuxSession{tmuxRow(name, "$0"), nativeRow("notes", "7d3c2a3e-6f3b-4b3c-9a51-3f0d5b0c1e2a")},
					Present:    true,
					TmuxServer: server,
				}
			},
			Now: func() int64 { return 1_785_000_000 },
		}
		h := start(t, func(options *Options) { options.HeartbeatDeps = &deps })
		h.session.send(&protocol.CollectFrame{What: protocol.CollectHeartbeat})
		waitUntil(t, "the first heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 1 })

		// The server ends and a new one numbers its first session `$0` again.
		mu.Lock()
		server, name = fmt.Sprintf("200:%d", time.Now().Unix()), "bravo"
		mu.Unlock()
		h.session.send(&protocol.CollectFrame{What: protocol.CollectHeartbeat})
		waitUntil(t, "the second heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) >= 2 })
		if second := beatKeys(framesOf[*protocol.HeartbeatFrame](h)[1]); fmt.Sprint(second) != "[notes=7d3c2a3e-6f3b-4b3c-9a51-3f0d5b0c1e2a]" {
			t.Fatalf("the beat after the server changed carried %v: the server would read the new $0 as the old one", second)
		}
		// The beat that held the new server back asks for the next one itself.
		waitUntil(t, "the beat the held one asks for", func() bool { return countFrames[*protocol.HeartbeatFrame](h) >= 3 })

		beats := framesOf[*protocol.HeartbeatFrame](h)
		got := [][]string{beatKeys(beats[0]), beatKeys(beats[1]), beatKeys(beats[2])}
		want := [][]string{
			{"alpha=$0", "notes=7d3c2a3e-6f3b-4b3c-9a51-3f0d5b0c1e2a"},
			{"notes=7d3c2a3e-6f3b-4b3c-9a51-3f0d5b0c1e2a"},
			{"bravo=$0", "notes=7d3c2a3e-6f3b-4b3c-9a51-3f0d5b0c1e2a"},
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("heartbeats carried %v, want %v: the new server's $0 must not follow the old $0 directly", got, want)
		}
	})

	t.Run("[TC-PDAGENT-163] the same server is never held back, and a server that ended first needs no extra beat", func(t *testing.T) {
		w := newTmuxServerWatch("", time.Now())
		old := fmt.Sprintf("1:%d", time.Now().Add(-time.Hour).Unix())
		for range 3 {
			if w.carry(old, one) {
				t.Fatal("the same server was held back")
			}
			w.sentBeat()
		}
		// The old server ended; a beat said so.
		if w.carry("", nil) {
			t.Fatal("a beat with no tmux sessions was held back")
		}
		w.sentBeat()
		if w.carry(fmt.Sprintf("2:%d", time.Now().Unix()), one) {
			t.Fatal("a new server was held back after a beat had already shown the old one end")
		}
	})

	t.Run("[TC-PDAGENT-163] a held beat that never reached the socket holds the next one too", func(t *testing.T) {
		w := newTmuxServerWatch("", time.Now())
		w.carry("1:100", one)
		w.sentBeat()
		if !w.carry("2:200", one) {
			t.Fatal("a new server was not held back")
		}
		// Not sent: the connection dropped.
		if !w.carry("2:200", one) {
			t.Fatal("the hold was forgotten before a beat carrying it was sent")
		}
		if !w.sentBeat() {
			t.Fatal("sentBeat did not report the hold")
		}
		if w.carry("2:200", one) {
			t.Fatal("still held after the held beat was sent")
		}
	})

	t.Run("[TC-PDAGENT-163] a restart compares against the server the last process reported", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), tmuxServerFile)
		earlier := time.Now().Add(-time.Hour)
		first := newTmuxServerWatch(path, earlier)
		old := fmt.Sprintf("1:%d", earlier.Add(-time.Minute).Unix())
		first.carry(old, one)
		first.sentBeat()
		if kept := newTmuxServerWatch(path, time.Now()); kept.sent != old || !kept.known {
			t.Fatalf("kept %q, want %q", kept.sent, old)
		}

		// The agent restarts; meanwhile a person replaced the server, before the
		// new process started, so the start-time rule alone would not see it.
		replaced := fmt.Sprintf("2:%d", time.Now().Add(-time.Minute).Unix())
		second := newTmuxServerWatch(path, time.Now())
		if !second.carry(replaced, one) {
			t.Fatal("a server replaced while the agent was down was not held back")
		}
		second.sentBeat()
		// The held beat told the server there are no tmux sessions: nothing left to compare.
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("the file outlived a beat without tmux sessions: %v", err)
		}
	})

	t.Run("[TC-PDAGENT-163] with nothing recorded, only a server younger than the agent is held back", func(t *testing.T) {
		started := time.Now()
		w := newTmuxServerWatch("", started)
		if w.carry(fmt.Sprintf("1:%d", started.Add(-time.Hour).Unix()), one) {
			t.Fatal("a server older than the agent was held back: every restart would end every permission")
		}
		w = newTmuxServerWatch("", started)
		if !w.carry(fmt.Sprintf("1:%d", started.Unix()), one) {
			t.Fatal("a server that started with the agent was not held back")
		}
	})
}

func TestTmuxListUnknown(t *testing.T) {
	const notes = "7d3c2a3e-6f3b-4b3c-9a51-3f0d5b0c1e2a"
	server := fmt.Sprintf("100:%d", time.Now().Add(-time.Hour).Unix())

	t.Run("[TC-PDAGENT-166] a tmux list that timed out carries the last one, not none", func(t *testing.T) {
		var mu sync.Mutex
		failed, none := false, false
		deps := collect.Deps{
			Sessions: func(context.Context) collect.SessionReading {
				mu.Lock()
				defer mu.Unlock()
				native := nativeRow("notes", notes)
				switch {
				case failed:
					return collect.SessionReading{Sessions: []protocol.MuxSession{native}, Present: true, TmuxUnknown: true, TmuxError: "tmux timed out"}
				case none:
					return collect.SessionReading{Sessions: []protocol.MuxSession{native}, Present: true}
				}
				return collect.SessionReading{Sessions: []protocol.MuxSession{tmuxRow("alpha", "$0"), tmuxRow("bravo", "$1"), native}, Present: true, TmuxServer: server}
			},
			Now: func() int64 { return 1_785_000_000 },
		}
		h := start(t, func(options *Options) { options.HeartbeatDeps = &deps })
		beat := func(want int, set func()) []string {
			mu.Lock()
			set()
			mu.Unlock()
			h.session.send(&protocol.CollectFrame{What: protocol.CollectHeartbeat})
			waitUntil(t, fmt.Sprintf("heartbeat %d", want), func() bool { return countFrames[*protocol.HeartbeatFrame](h) >= want })
			return beatKeys(framesOf[*protocol.HeartbeatFrame](h)[want-1])
		}
		read := beat(1, func() {})
		stalled := beat(2, func() { failed = true })
		back := beat(3, func() { failed = false })
		ended := beat(4, func() { none = true })
		listed := fmt.Sprint([]string{"alpha=$0", "bravo=$1", "notes=" + notes})
		if fmt.Sprint(stalled) != listed {
			t.Fatalf("the beat whose tmux list timed out carried %v, want %v: the server ends every tmux permission it does not see", stalled, listed)
		}
		if fmt.Sprint(read) != listed || fmt.Sprint(back) != listed {
			t.Fatalf("beats carried %v, then %v after tmux answered again", read, back)
		}
		if fmt.Sprint(ended) != "[notes="+notes+"]" {
			t.Fatalf("tmux said there is no server, and the beat carried %v", ended)
		}
		if count := countFrames[*protocol.HeartbeatFrame](h); count != 4 {
			t.Fatalf("%d heartbeats: a failed list read as another server would ask for one more", count)
		}
	})

	t.Run("[TC-PDAGENT-166] a restart while tmux does not answer carries the list the last process sent", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), tmuxServerFile)
		first := newTmuxServerWatch(path, time.Now())
		listed := []protocol.MuxSession{tmuxRow("alpha", "$0"), tmuxRow("bravo", "$1")}
		first.carry(server, listed)
		first.sentBeat()

		second := newTmuxServerWatch(path, time.Now())
		reading := collect.SessionReading{Present: true, TmuxUnknown: true}
		tmux, _ := second.read(&reading, nil, 0, 0)
		if len(tmux) != 2 || *tmux[1].TmuxID != "$1" || reading.TmuxServer != server {
			t.Fatalf("after a restart, a failed list gave %+v of server %q", tmux, reading.TmuxServer)
		}
		if second.carry(reading.TmuxServer, tmux) {
			t.Fatal("the kept list was held back as another server's")
		}
	})
}
