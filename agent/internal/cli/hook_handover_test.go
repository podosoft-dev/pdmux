//go:build linux || darwin

package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/podosoft-dev/pdmux/agent/internal/agent"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/git"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

func TestHookHandover(t *testing.T) {
	const id = "11111111-1111-4111-8111-111111111111"
	oldPID, oldDetached := hookCLIProcess, hookCLIDetached
	t.Cleanup(func() { hookCLIProcess, hookCLIDetached = oldPID, oldDetached })
	hookCLIProcess = func(string) (int, bool) { return 81234, true }
	hookCLIDetached = func(int) bool { return false }

	t.Run("[TC-PDCOORD-371] a hook ends at once and its text is recorded, by an agent that takes 1.5 seconds to find the session", func(t *testing.T) {
		// A unix socket's path is short.
		dir, err := os.MkdirTemp("", "pdh")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		t.Setenv("HOME", dir)
		t.Setenv("PDMUX_STATE_DIR", filepath.Join(dir, "state"))
		recorded := make(chan string, 8)
		// Grants every probe and takes what was granted.
		url := probeServer(t, func(conn *websocket.Conn, _ string) {
			conn.SetReadLimit(1 << 20)
			granted := map[string]bool{}
			for {
				_, data, err := conn.Read(context.Background())
				if err != nil {
					return
				}
				frame, err := protocol.DecodeUpstream(data)
				if err != nil {
					t.Errorf("the contract rejects a frame: %v", err)
					return
				}
				asked, ok := frame.(*protocol.LocalFrame)
				if !ok {
					continue
				}
				result := protocol.AgentLocalResult{RequestID: asked.Local.RequestID, Op: asked.Local.Op, Code: "ok"}
				c := asked.Local.Conversation
				switch {
				case asked.Local.Op == "conversationProbe" && c.Text == nil:
					granted[c.EventID] = true
					result.Conversation = &protocol.LocalConversationResult{ID: id}
				case asked.Local.Op == "conversationAppend" && granted[c.EventID]:
					delete(granted, c.EventID)
					recorded <- c.Role + ": " + *c.Text
				default:
					t.Errorf("asked %s", asked.Local.Op)
				}
				sendDownstream(t, conn, &protocol.LocalResultFrame{Result: result})
			}
		})
		env := map[string]string{"PDMUX_SESSION_ID": id, "PDMUX_STATE_DIR": filepath.Join(dir, "state")}
		running := agent.New(agent.Options{
			URL: url, Token: "agent-token-value", Hostname: "spec-host",
			LedgerStore: git.NewFileStore(t.TempDir()), LinkStore: state.NewLinkStore(t.TempDir()),
			HeartbeatDeps: &collect.Deps{},
			LocalSocket:   local.SocketPath(env),
			LocalSessions: func(context.Context, int) (protocol.LocalSession, bool, bool) {
				time.Sleep(1500 * time.Millisecond)
				return protocol.LocalSession{Backend: "native", SessionID: new(id), CreatedAt: 124}, true, true
			},
		})
		ctx, stop := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); _ = running.Run(ctx) }()
		t.Cleanup(func() { stop(); <-done })
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			if _, err := os.Lstat(local.SocketPath(env)); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("no local socket")
			}
		}

		var out bytes.Buffer
		for _, payload := range []string{
			`{"session_id":"s1","prompt_id":"1","hook_event_name":"UserPromptSubmit","prompt":"a question"}`,
			`{"session_id":"s1","prompt_id":"1","hook_event_name":"Stop","last_assistant_message":"the answer"}`,
		} {
			began := time.Now()
			// Codex's, which asks the agent for nothing else.
			if code := commandHook(context.Background(), []string{"codex"}, Deps{Env: env, Stdin: strings.NewReader(payload), Stdout: &out, Stderr: &out, LocalAsk: local.Ask}); code != 0 || out.Len() > 0 {
				t.Fatalf("the hook ended with %d and said %q", code, out.String())
			}
			// Measured at 10 ms and less. It gives up after 900.
			if took := time.Since(began); took > 700*time.Millisecond {
				t.Errorf("the hook took %s", took)
			}
		}
		for _, want := range []string{"user: a question", "assistant: the answer"} {
			select {
			case got := <-recorded:
				if got != want {
					t.Errorf("recorded %q, want %q", got, want)
				}
			case <-time.After(10 * time.Second):
				t.Fatalf("%q is missing in the record", want)
			}
		}
	})

	t.Run("[TC-PDCOORD-371] only an agent that does not know the hand-over is asked the old way, and all of it has the time one question had", func(t *testing.T) {
		t.Setenv("HOME", t.TempDir())
		for answer, want := range map[string]string{
			local.CodeOK:             "conversationReport",
			local.CodeBusy:           "conversationReport",
			local.CodeNotConnected:   "conversationReport",
			local.CodeRequestInvalid: "conversationReport conversationProbe conversationAppend",
		} {
			var ops []string
			began := time.Now()
			deps := Deps{Env: map[string]string{"PDMUX_SESSION_ID": id}, Stdin: strings.NewReader(`{"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"a question"}`), Stdout: &bytes.Buffer{}, Stderr: &bytes.Buffer{},
				LocalAsk: func(ctx context.Context, _ string, r local.Request) (local.Response, error) {
					if ops = append(ops, r.Op); r.Op == local.OpConversationReport {
						return local.Refuse(answer, ""), nil
					}
					if until, ok := ctx.Deadline(); !ok || until.After(began.Add(2*time.Second)) {
						t.Errorf("%s may take until %s", r.Op, until)
					}
					return local.Response{Code: "ok", Conversation: &protocol.LocalConversationResult{ID: id}, Session: &protocol.LocalSession{Backend: "native", SessionID: new(id)}}, nil
				}}
			if code := commandHook(context.Background(), []string{"codex"}, deps); code != 0 || strings.Join(ops, " ") != want {
				t.Errorf("%s: asked %v", answer, ops)
			}
		}
	})
}
