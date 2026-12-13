package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// TestLinkServiceLive installs a real link service on THIS machine (systemd
// --user, a LaunchAgent, or a start at logon on Windows), against a fake server
// in this process, and proves that a program started through the link survives
// the service restarting and the link removing itself. It changes the user's
// service manager, so it runs only when asked: tools/verify-link-service.sh.
func TestLinkServiceLive(t *testing.T) {
	if os.Getenv("PDMUX_LINK_SERVICE_TEST") != "1" {
		t.Skip("set PDMUX_LINK_SERVICE_TEST=1 to install a real per-user service (tools/verify-link-service.sh)")
	}
	t.Run("[TC-PDAGENT-149] install, restart and self-removal keep the engine and its program", func(t *testing.T) {
		directory, err := os.MkdirTemp("", "pdmux-link-live-")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(directory)
		directory, _ = filepath.EvalSymlinks(directory)
		binary := buildAgent(t, directory)
		random := make([]byte, 3)
		_, _ = rand.Read(random)
		name := "verify" + hex.EncodeToString(random)
		profile := filepath.Join(directory, "profile")
		if err := os.MkdirAll(profile, 0o700); err != nil {
			t.Fatal(err)
		}
		root := filepath.Join(directory, "engines")

		program := "sleep 99999\r"
		if runtime.GOOS == "windows" {
			program = "Start-Sleep -Seconds 99999\r"
		}
		// What the fake server answers an upgrade with: accept, an ordinary refusal
		// of an unknown token (any server), or the link-revoked refusal.
		const (
			answerAccept = iota
			answerUnknownToken
			answerLinkRevoked
		)
		var answer atomic.Int32
		var refused atomic.Int32
		var current atomic.Pointer[websocket.Conn]
		var welcomes atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != protocol.AgentWSPath {
				http.NotFound(w, r)
				return
			}
			switch answer.Load() {
			case answerUnknownToken:
				refused.Add(1)
				http.Error(w, "invalid agent key", http.StatusUnauthorized)
				return
			case answerLinkRevoked:
				refused.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusGone)
				_, _ = w.Write([]byte(`{"success":false,"error":{"code":"DESKTOP_LINK_REVOKED","message":"This desktop link was revoked"}}`))
				return
			}
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			current.Store(conn)
			ctx := r.Context()
			if _, _, err := conn.Read(ctx); err != nil { // hello
				return
			}
			send := func(frame protocol.DownstreamFrame) {
				raw, err := protocol.EncodeDownstream(frame)
				if err == nil {
					_ = conn.Write(ctx, websocket.MessageText, raw)
				}
			}
			send(&protocol.WelcomeFrame{HostID: "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b", Config: protocol.NewAgentConfig(), ServerVersion: "0.0.0-verify", TerminalScreenProtocol: 1})
			first := welcomes.Add(1) == 1
			backend, intent, session := "native", "ensure", "verify"
			send(&protocol.TerminalDownstream{Frame: &protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t1", Target: protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Intent: &intent, Session: &session, Cols: 80, Rows: 24}}})
			if first {
				time.Sleep(time.Second)
				send(&protocol.TerminalDownstream{Frame: &protocol.TerminalInput{Type: protocol.TermInput, TermID: "t1", Data: program}})
			}
			for {
				if _, _, err := conn.Read(context.Background()); err != nil {
					return
				}
			}
		}))
		defer server.Close()

		config := filepath.Join(profile, "link.json")
		document, _ := json.Marshal(map[string]string{"server": server.URL, "token": "verify-not-a-secret", "role": "link", "sessionRoot": root})
		if err := os.WriteFile(config, document, 0o600); err != nil {
			t.Fatal(err)
		}
		link := func(args ...string) map[string]any {
			t.Helper()
			command := exec.Command(binary, append([]string{"link"}, append(args, "--config", config, "--name", name)...)...)
			var stderr bytes.Buffer
			command.Stderr = &stderr
			output, _ := command.Output()
			var result map[string]any
			if err := json.Unmarshal(bytes.TrimSpace(output), &result); err != nil {
				t.Fatalf("link %v: %q %s", args, output, stderr.String())
			}
			return result
		}
		removed := false
		defer func() {
			if !removed {
				link("remove")
			}
		}()
		client := &session.Client{Root: root}
		defer stopEngines(client)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		programPID := func() (string, int) {
			reply, err := client.Request(ctx, session.Request{Action: "list"})
			if err != nil || len(reply.Sessions) != 1 || reply.Sessions[0].PID == nil {
				return "", 0
			}
			return reply.Sessions[0].ID, *reply.Sessions[0].PID
		}
		wait := func(label string, check func() bool) {
			t.Helper()
			for ctx.Err() == nil {
				if check() {
					return
				}
				time.Sleep(200 * time.Millisecond)
			}
			t.Fatalf("timed out: %s", label)
		}

		if result := link("install"); result["running"] != true {
			t.Fatalf("install: %v", result)
		}
		wait("the link opened a session", func() bool { _, pid := programPID(); return pid != 0 })
		id, pid := programPID()
		wait("connected", func() bool { return link("status", "--json")["connected"] == true })

		// Install again: the service restarts in place.
		if result := link("install"); result["running"] != true {
			t.Fatalf("reinstall: %v", result)
		}
		wait("reconnected", func() bool { return welcomes.Load() >= 2 && link("status", "--json")["connected"] == true })
		if againID, againPID := programPID(); againID != id || againPID != pid {
			t.Fatalf("the restart changed the session: %s/%d -> %s/%d", id, pid, againID, againPID)
		}

		unchanged := func(when string) {
			t.Helper()
			if againID, againPID := programPID(); againID != id || againPID != pid {
				t.Fatalf("%s changed the session: %s/%d -> %s/%d", when, id, pid, againID, againPID)
			}
		}
		stillInstalled := func(when string) {
			t.Helper()
			if status := link("status", "--json"); status["installed"] != true || status["running"] != true {
				t.Fatalf("%s removed the link: %v", when, status)
			}
		}
		unchanged("the restart")

		// Answers an older server, a proxy or a restart also gives are retried and
		// never remove the service.
		for _, close := range []struct {
			code   websocket.StatusCode
			reason string
		}{
			{protocol.AgentCloseTokenRevoked, "agent token revoked"},
			{protocol.AgentCloseHostDeleted, "host deleted"},
			{4005, "another reason"},
		} {
			before := welcomes.Load()
			if conn := current.Load(); conn != nil {
				_ = conn.Close(close.code, close.reason)
			}
			wait(fmt.Sprintf("reconnected after close %d", close.code), func() bool { return welcomes.Load() > before })
			stillInstalled(fmt.Sprintf("close %d", close.code))
		}
		answer.Store(answerUnknownToken)
		if conn := current.Load(); conn != nil {
			_ = conn.Close(websocket.StatusGoingAway, "server shutting down")
		}
		wait("two refused reconnects", func() bool { return refused.Load() >= 2 })
		stillInstalled("401 invalid agent key")
		before := welcomes.Load()
		answer.Store(answerAccept)
		wait("reconnected after 401", func() bool { return welcomes.Load() > before })
		unchanged("the retried refusals")

		// The live socket closes with the link-revoked answer: it removes itself.
		removedItself := func(when string) {
			t.Helper()
			wait(when, func() bool {
				status := link("status", "--json")
				return status["installed"] == false && status["running"] == false
			})
			time.Sleep(2 * time.Second)
			unchanged(when)
			if _, err := os.Stat(filepath.Join(profile, "pdmux-link-"+name+exeSuffix())); err == nil && runtime.GOOS != "windows" {
				t.Fatalf("%s: the binary copy is left", when)
			}
		}
		answer.Store(answerLinkRevoked)
		if conn := current.Load(); conn != nil {
			_ = conn.Close(4005, "desktop link revoked")
		}
		removedItself("close 4005 desktop link revoked")
		removed = true

		// Installed again with the revoked token: the reconnect's 410 removes it.
		removed = false
		refusedBefore := refused.Load()
		if result := link("install"); result["installed"] != true {
			t.Fatalf("install with the revoked token: %v", result)
		}
		wait("the 410 reached the link", func() bool { return refused.Load() > refusedBefore })
		removedItself("410 DESKTOP_LINK_REVOKED")
		removed = true
		fmt.Fprintf(os.Stderr, "link %s: session %s kept program pid %d through restart and removal\n", name, id, pid)
	})
}

// buildAgent builds this agent once per test, or copies PDMUX_NATIVE_TEST_AGENT.
func buildAgent(t *testing.T, directory string) string {
	t.Helper()
	binary := filepath.Join(directory, "pdmux-agent"+exeSuffix())
	if supplied := os.Getenv("PDMUX_NATIVE_TEST_AGENT"); supplied != "" {
		data, err := os.ReadFile(supplied)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(binary, data, 0o700); err != nil {
			t.Fatal(err)
		}
		return binary
	}
	if output, err := exec.Command("go", "build", "-o", binary, ".").CombinedOutput(); err != nil {
		t.Fatalf("build real agent: %v: %s", err, output)
	}
	return binary
}

func eventuallyTrue(t *testing.T, label string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out: %s", label)
}

// stopEngines terminates every session under root and shuts its engines down.
func stopEngines(client *session.Client) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reply, _ := client.Request(ctx, session.Request{Action: "list"})
	for _, info := range reply.Sessions {
		_, _ = client.Request(ctx, session.Request{Action: "terminate", ID: info.ID})
	}
	for i := 0; i < 100; i++ {
		if _, err := client.Request(ctx, session.Request{Action: "shutdown"}); err == nil || err.Error() == "SESSION_ENGINE_NOT_RUNNING" {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func exeSuffix() string {
	if runtime.GOOS == "windows" {
		return ".exe"
	}
	return ""
}
