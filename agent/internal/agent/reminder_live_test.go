//go:build linux || darwin

package agent

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Run inside a shared Codex server with a freshly built CLI. Only the
// endpoint and peer credentials are live. Never touch a real inbox.
func TestSharedCodexSocket(t *testing.T) {
	bin := os.Getenv("PDMUX_TEST_REMINDER_CLI")
	if bin == "" {
		t.Skip("needs a shared Codex runner and a test binary")
	}
	path := filepath.Join(shortLocalDir(t), "state", local.SocketName)
	target := os.Getpid()
	sid := testHostID
	h := start(t, func(opts *Options) {
		opts.LocalSocket = path
		opts.LocalSessions = func(_ context.Context, pid int) (protocol.LocalSession, bool, bool) {
			return protocol.LocalSession{Backend: "native", SessionID: &sid, CreatedAt: 33}, pid == target, true
		}
	})
	h.welcome(nil)
	waitUntil(t, "test socket", func() bool { _, err := os.Lstat(path); return err == nil })
	id := makeReminder(t, h.agent, target, "native:"+testHostID)
	run := func(args ...string) chan string {
		c := exec.Command(bin, append([]string{"note"}, args...)...)
		c.Env = []string{"PDMUX_STATE_DIR=" + filepath.Dir(path)}
		done := make(chan string, 1)
		go func() {
			b, err := c.CombinedOutput()
			s := string(b)
			if err != nil {
				s = "ERROR " + s
			}
			done <- s
		}()
		return done
	}
	result := run("list", "--reminder", id)
	for i, reply := range []protocol.AgentLocalResult{
		{Op: "noteList", Code: "ok", NoteList: &protocol.LocalNoteListResult{Notes: []protocol.LocalNote{{ID: testHostID, Text: "test message", Kind: "text", From: protocol.LocalNoteFrom{Kind: "session", Name: "peer"}}}, Unread: 1}},
		{Op: "noteAck", Code: "ok", NoteAck: &protocol.LocalNoteAckResult{Marked: 1}},
		{Op: "noteSend", Code: "ok", NoteSend: &protocol.LocalNoteSendResult{ID: testHostID}},
	} {
		waitUntil(t, reply.Op, func() bool {
			select {
			case out := <-result:
				t.Fatal(out)
			default:
			}
			return len(localFrames(h)) > i
		})
		frame := localFrames(h)[i].Local
		if frame.Op != reply.Op || local.SessionKey(frame.Session) != testHostID {
			t.Fatal("wrong session or op")
		}
		reply.RequestID = frame.RequestID
		h.session.send(&protocol.LocalResultFrame{Result: reply})
		if i == 1 {
			if out := <-result; !strings.Contains(out, "test message") || strings.HasPrefix(out, "ERROR") {
				t.Fatal(out)
			}
			result = run("reply", "--reminder", id, testHostID, "answer")
		}
	}
	if out := <-result; !strings.Contains(out, "left note") || strings.HasPrefix(out, "ERROR") {
		t.Fatal(out)
	}
}
