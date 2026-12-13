package agent

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

func TestNoticeQueue(t *testing.T) {
	t.Run("[TC-PDAGENT-155] a notice leaves only with a heartbeat that was written, and not after two minutes", func(t *testing.T) {
		var queue noticeQueue
		start := time.Unix(1_765_615_000, 0)
		for index := range 20 {
			queue.push(protocol.SessionNotice{Session: "s", At: int64(index), Source: "bell"}, start)
		}
		batch, ids := queue.take(start)
		if len(batch) != protocol.SessionNoticeCapsMaxPerHeartbeat || batch[0].At != 0 {
			t.Fatalf("took %d", len(batch))
		}
		// The write failed: nothing is forgotten, the same notices go next time.
		again, _ := queue.take(start)
		if len(again) != len(batch) || again[0].At != 0 {
			t.Fatal("a notice was lost with an unwritten heartbeat")
		}
		// Queued while the heartbeat was on its way, then the heartbeat was written.
		queue.push(protocol.SessionNotice{Session: "s", At: 100, Source: "bell"}, start)
		if more := queue.sent(ids); !more {
			t.Fatal("five notices are still waiting")
		}
		rest, _ := queue.take(start)
		if len(rest) != 5 || rest[0].At != 16 || rest[4].At != 100 {
			t.Fatalf("after the write: %+v", rest)
		}
		if late, _ := queue.take(start.Add(noticeMaxAge)); len(late) != 0 {
			t.Fatalf("%d notices outlived two minutes", len(late))
		}
		if dropped := queue.takeDropped(); dropped != 5 {
			t.Fatalf("dropped %d", dropped)
		}
		for index := range noticeQueueMax + 10 {
			queue.push(protocol.SessionNotice{Session: "s", At: int64(index), Source: "bell"}, start)
		}
		if len(queue.items) != noticeQueueMax || queue.items[0].notice.At != 10 || queue.takeDropped() != 10 {
			t.Fatalf("queue holds %d from %d", len(queue.items), queue.items[0].notice.At)
		}
	})
	t.Run("[TC-PDAGENT-155] a helper's notice is cleaned to the contract whatever its version sent", func(t *testing.T) {
		wire, ok := wireNotice(nativeSession.Notice{Session: "id", At: 5, Source: "osc777", Title: strings.Repeat("\U0001F389", 200) + "\x1b[1m", Body: "line\nbreak\x07" + strings.Repeat("\ud55c", 500)})
		if !ok || wire.Title == nil || wire.Body == nil {
			t.Fatalf("%+v %v", wire, ok)
		}
		if utf8.RuneCountInString(*wire.Title) != protocol.SessionNoticeCapsTitleMaxChars || utf8.RuneCountInString(*wire.Body) != protocol.SessionNoticeCapsBodyMaxChars || strings.ContainsAny(*wire.Body, "\n\x07") {
			t.Fatalf("not cut: %d %d", utf8.RuneCountInString(*wire.Title), utf8.RuneCountInString(*wire.Body))
		}
		beat := protocol.NewHeartbeat()
		beat.Notices = &[]protocol.SessionNotice{wire}
		if _, err := protocol.EncodeUpstream(&protocol.HeartbeatFrame{Heartbeat: beat}); err != nil {
			t.Fatalf("the contract refused a cleaned notice: %v", err)
		}
		if bell, ok := wireNotice(nativeSession.Notice{Session: "id", At: 5, Source: "bell"}); !ok || bell.Title != nil || bell.Body != nil {
			t.Fatalf("bell: %+v", bell)
		}
		for _, bad := range []nativeSession.Notice{{At: 1, Source: "bell"}, {Session: strings.Repeat("s", 129), At: 1, Source: "bell"}, {Session: "id", At: 1}, {Session: "id", At: -1, Source: "bell"}} {
			if _, ok := wireNotice(bad); ok {
				t.Fatalf("accepted %+v", bad)
			}
		}
	})
}

func TestTmuxBells(t *testing.T) {
	t.Run("[TC-PDAGENT-156] a window that starts ringing is a notice; flags already set are not news", func(t *testing.T) {
		var bells tmuxBells
		now := time.Unix(1_765_615_000, 0)
		if notices := bells.observe(map[string][]string{"$1": {"0"}}, now); len(notices) != 0 {
			t.Fatalf("a flag set before the agent started was reported: %+v", notices)
		}
		if notices := bells.observe(map[string][]string{"$1": {"0"}}, now); len(notices) != 0 {
			t.Fatal("a flag still set was reported again")
		}
		notices := bells.observe(map[string][]string{"$1": {"0", "2"}, "$4": {"1"}}, now)
		if len(notices) != 2 {
			t.Fatalf("%+v", notices)
		}
		for _, notice := range notices {
			if notice.Source != "bell" || notice.At != now.UnixMilli() || (notice.Session != "$1" && notice.Session != "$4") {
				t.Fatalf("%+v", notice)
			}
		}
		// A reading that could not ask tmux forgets nothing.
		if notices := bells.observe(nil, now); len(notices) != 0 {
			t.Fatal("a failed reading raised a notice")
		}
		if notices := bells.observe(map[string][]string{"$1": {"0", "2"}, "$4": {"1"}}, now); len(notices) != 0 {
			t.Fatal("a failed reading made old flags news")
		}
		// Someone looked (the flag cleared), and it rang again.
		bells.observe(map[string][]string{}, now)
		if notices := bells.observe(map[string][]string{"$4": {"1"}}, now); len(notices) != 1 || notices[0].Session != "$4" {
			t.Fatalf("%+v", notices)
		}
	})
}

func TestNoticeHeartbeat(t *testing.T) {
	t.Run("[TC-PDAGENT-157] a program's notification reaches the server in an early heartbeat, once", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		root := t.TempDir()
		program := newFakePty()
		served := make(chan error, 1)
		go func() {
			served <- nativeSession.Serve(ctx, root, "0.1.0-spec", func(int, int, string) (nativeSession.Process, error) { return program, nil })
		}()
		client := &nativeSession.Client{Root: root, Version: "0.1.0-spec"}
		waitUntil(t, "the helper", func() bool {
			_, err := client.Request(ctx, nativeSession.Request{Action: "ping"})
			return err == nil
		})
		attachment, err := client.Attach(ctx, nativeSession.Request{Action: "create", Name: "notices", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer attachment.Close()

		h := start(t, func(options *Options) { options.NativeSessions = client })
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		waitUntil(t, "the first heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) > 0 })
		h.session.forget()

		program.emit("\x1b]9;Build finished\a")
		var carried []protocol.SessionNotice
		waitUntil(t, "a heartbeat with the notice", func() bool {
			for _, beat := range framesOf[*protocol.HeartbeatFrame](h) {
				if beat.Heartbeat.Notices != nil {
					carried = *beat.Heartbeat.Notices
					return true
				}
			}
			return false
		})
		if len(carried) != 1 || carried[0].Session != attachment.Info.ID || carried[0].Source != "osc9" || carried[0].Body == nil || *carried[0].Body != "Build finished" || carried[0].Title != nil {
			t.Fatalf("carried %+v", carried)
		}
		// Written once, so never sent again.
		h.agent.requestHeartbeat()
		waitUntil(t, "a second heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) >= 2 })
		total := 0
		for _, beat := range framesOf[*protocol.HeartbeatFrame](h) {
			if beat.Heartbeat.Notices != nil {
				total += len(*beat.Heartbeat.Notices)
			}
		}
		if total != 1 {
			t.Fatalf("the notice was sent %d times", total)
		}
	})
}
