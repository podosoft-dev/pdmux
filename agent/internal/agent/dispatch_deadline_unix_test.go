//go:build !windows

package agent

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

// silentTarget is a session whose tmux gives no answer from the look after the first answers
// on, so that the dispatch's deadline ends that look.
type silentTarget struct {
	scripted
	answers int
}

func (s *silentTarget) look(ctx context.Context) (dispatchLook, error) {
	if s.looked >= s.answers {
		<-ctx.Done()
		return dispatchLook{}, refuse("DISPATCH_TIMEOUT", "the time ended while tmux was asked")
	}
	return s.scripted.look(ctx)
}

func TestDeadlineInALook(t *testing.T) {
	asked := asking("claude", "Which folder?")
	question := ask353(activity.AskQuestion, "", "Which name should the new function use: sum_all or total?")
	id, label := "occ-1", "total"
	question.ID = &id
	dialog := at("waiting", "claude")
	dialog.activity.Ask = question
	dialog.screen.Lines = recordedScreen(t, "cl353-ask-question", "")
	choose := answerOf("choose", func(command *protocol.AgentDispatch) { command.Answer.Label = &label })
	for _, c := range []struct {
		name, want string
		look       dispatchLook
		answers    int
		run        func(context.Context, dispatchTarget) (dispatchLook, error)
	}{
		{"keys", "KEYS_NO_EFFECT", asked, 1, func(ctx context.Context, target dispatchTarget) (dispatchLook, error) {
			return quick().keys(ctx, target, []string{"1"}, "", false, "claude")
		}},
		{"an answer", "ANSWER_STILL_OPEN", dialog, 1, func(ctx context.Context, target dispatchTarget) (dispatchLook, error) {
			return quick().run(ctx, target, choose)
		}},
		{"a stop key", "INTERRUPT_NO_EFFECT", at("busy", "claude"), 1, func(ctx context.Context, target dispatchTarget) (dispatchLook, error) {
			return quick().interrupt(ctx, target, "claude", false)
		}},
		{"a prompt", "DISPATCH_TIMEOUT", at("idle", "claude"), 1, func(ctx context.Context, target dispatchTarget) (dispatchLook, error) {
			return quick().send(ctx, target, "fix the test", true)
		}},
	} {
		t.Run("[TC-PDAUTO-623] a deadline in the middle of a look answers as one between two looks: "+c.name, func(t *testing.T) {
			ctx, stop := context.WithTimeout(context.Background(), 60*time.Millisecond)
			defer stop()
			target := &silentTarget{scripted: scripted{looks: []dispatchLook{c.look}}, answers: c.answers}
			seen, err := c.run(ctx, target)
			codeIs(t, err, c.want)
			if len(target.writes) == 0 {
				t.Error("nothing was written before the deadline")
			}
			if c.want != "DISPATCH_TIMEOUT" && seen.activity == nil {
				t.Error("the answer does not carry the last look")
			}
		})
	}
}

func TestTmuxWithoutAnAnswer(t *testing.T) {
	server := newOwnTmux(t)
	observer := activity.NewObserver(activity.Options{})
	id, _ := server.open("cat")
	// at answers what a look says of the session while tmux does script for one of its commands.
	at := func(id, command, script string, left time.Duration) string {
		server.script(`case "$*" in *` + command + `*) ` + script + `;; esac; exec ` + server.command() + ` "$@"`)
		ctx, stop := context.WithTimeout(context.Background(), left)
		defer stop()
		_, err := tmuxDispatch{tmux: server.wrapper, observer: observer, snapshot: activity.Snapshot, id: id}.look(ctx)
		if err == nil {
			return "ok"
		}
		code, _ := codeOf(err)
		return code
	}

	t.Run("[TC-PDAUTO-623] a deadline that ends while tmux is asked is not a session that is gone", func(t *testing.T) {
		for _, command := range []string{"display-message", "list-panes", "capture-pane"} {
			if got := at(id, command, "exec sleep 20", 700*time.Millisecond); got != "DISPATCH_TIMEOUT" {
				t.Errorf("stopped in %s: %s", command, got)
			}
		}
		if got := at(id, "nothing", "true", 10*time.Second); got != "ok" {
			t.Errorf("the session itself: %s", got)
		}
	})

	t.Run("[TC-PDAUTO-623] a tmux that ends without an answer is not a session that is gone", func(t *testing.T) {
		for _, command := range []string{"display-message", "list-panes"} {
			if got := at(id, command, "kill -9 $$", 10*time.Second); got != "DISPATCH_FAILED" {
				t.Errorf("killed in %s: %s", command, got)
			}
		}
	})

	t.Run("[TC-PDAUTO-623] a session that tmux says is not there is not found", func(t *testing.T) {
		if got := at("$99", "nothing", "true", 10*time.Second); got != "SESSION_NOT_FOUND" {
			t.Errorf("another id: %s", got)
		}
		for _, command := range []string{"display-message", "list-panes"} {
			if got := at(id, command, "echo 'no server running' >&2; exit 1", 10*time.Second); got != "SESSION_NOT_FOUND" {
				t.Errorf("no server in %s: %s", command, got)
			}
		}
	})

	t.Run("[TC-PDAUTO-623] keys whose last look the deadline ended say that the question is still open", func(t *testing.T) {
		rows := filepath.Join(server.root, "question")
		if err := os.WriteFile(rows, []byte(strings.Join(recordedScreen(t, "cl353-ask-question", ""), "\r\n")), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(server.box(), []byte("#!/bin/sh\nstty raw -echo\nprintf '\\033[2J\\033[H'\ncat '"+rows+"'\ncat > \"$1\"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		pressed := filepath.Join(server.root, "pressed")
		server.script(`case "$*" in *send-keys*) : > '` + pressed + `';; *display-message*) [ -f '` + pressed + `' ] && exec sleep 20;; esac; exec ` + server.command() + ` "$@"`)
		id := server.run(append([]string{"new-session", "-d", "-P", "-F", "#{session_id}", "-x", "110", "-y", "45"}, server.boxProgram(filepath.Join(server.root, "read"))...)...)
		looks := tmuxDispatch{tmux: server.wrapper, observer: observer, snapshot: activity.Snapshot, profiles: observer.Profiles(), id: id}
		waitUntil(t, "the question", func() bool {
			seen, err := looks.look(context.Background())
			return err == nil && seen.state() == activity.StateWaiting && seen.pgid > 0
		})
		got := Dispatch(context.Background(), observer, nil, protocol.AgentDispatch{CommandID: "c", Backend: "tmux", TmuxID: &id, Action: "keys", Keys: []string{"left"}, TimeoutMs: 1500})
		if _, err := os.Stat(pressed); err != nil {
			t.Fatalf("no key was pressed: %s (%s)", got.Code, got.Message)
		}
		if got.Code != "KEYS_NO_EFFECT" || got.Activity == nil || got.Activity.State != activity.StateWaiting {
			t.Errorf("answered %s (%s) with %+v", got.Code, got.Message, got.Activity)
		}
	})
}

func TestEngineWithoutAnAnswer(t *testing.T) {
	const elsewhere = "1f0e0d0c-0b0a-4908-8706-050403020100"
	look := func(ctx context.Context, client *nativeSession.Client, id string) string {
		_, err := nativeDispatch{client: client, observer: activity.NewObserver(activity.Options{}), id: id}.look(ctx)
		if err == nil {
			return "ok"
		}
		code, _ := codeOf(err)
		return code
	}
	// second puts another engine beside the client's, which takes connections and says nothing.
	second := func(t *testing.T, client *nativeSession.Client) {
		t.Helper()
		listener, err := net.Listen("unix", filepath.Join(t.TempDir(), "s.sock"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { listener.Close() })
		go func() {
			for {
				connection, err := listener.Accept()
				if err != nil {
					return
				}
				connection.Close()
			}
		}()
		dir := filepath.Join(client.Root, "slots", strings.Repeat("a", 24))
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		endpoint, _ := json.Marshal(map[string]any{"protocol": nativeSession.Protocol, "address": listener.Addr().String(), "secret": strings.Repeat("0", 64), "version": "0.1.0-old"})
		if err := os.WriteFile(filepath.Join(dir, "endpoint.json"), endpoint, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("[TC-PDAUTO-623] a session no engine has is not found", func(t *testing.T) {
		client, _ := standInEngine(t, func() string { return "" })
		if got := look(context.Background(), client, elsewhere); got != "SESSION_NOT_FOUND" {
			t.Errorf("answered %s", got)
		}
		if got := look(context.Background(), client, standInSession); got != "ok" {
			t.Errorf("the session itself: %s", got)
		}
	})

	t.Run("[TC-PDAUTO-623] a deadline that ends before every engine was asked is not a session that is gone", func(t *testing.T) {
		ctx, stop := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer stop()
		client, _ := standInEngine(t, func() string { <-ctx.Done(); return "" })
		second(t, client)
		if got := look(ctx, client, elsewhere); got != "DISPATCH_TIMEOUT" {
			t.Errorf("between two engines: %s", got)
		}
		if got := look(ctx, client, standInSession); got != "DISPATCH_TIMEOUT" {
			t.Errorf("before the first: %s", got)
		}
	})

	t.Run("[TC-PDAUTO-623] a session that an engine without an answer may run is not one that is gone", func(t *testing.T) {
		client, _ := standInEngine(t, func() string { return "" })
		second(t, client)
		if got := look(context.Background(), client, elsewhere); got != "DISPATCH_FAILED" {
			t.Errorf("answered %s", got)
		}
		// Every other caller of the engines reads the code it always had.
		if _, err := client.Request(context.Background(), nativeSession.Request{Action: "terminate", ID: elsewhere}); err == nil || err.Error() != "SESSION_NOT_FOUND" {
			t.Errorf("ending it answered %v", err)
		}
	})
}
