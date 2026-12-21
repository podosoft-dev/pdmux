//go:build !windows

package cli

import (
	"context"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func TestTypedRequests(t *testing.T) {
	text := func(data string) session.Request { return session.Request{Action: "input", Data: data} }
	click := func(column int) string { return mouseReport + string([]byte{32, byte(column + 32), 37}) }
	for _, c := range []struct {
		name, data string
		old        bool
		want       []session.Request
		rest       string
	}{
		{name: "text", data: "ls 漢字\r", want: []session.Request{text("ls 漢字\r")}},
		{name: "a report that is all text", data: click(95), want: []session.Request{text(click(95))}},
		{name: "a report past column 95 between two texts", data: "a" + click(96) + "b", want: []session.Request{text("a"), {Action: "mouse", X: 96, Y: 5}, text("b")}},
		{name: "two reports past it", data: click(223) + click(120), want: []session.Request{{Action: "mouse", X: 223, Y: 5}, {Action: "mouse", X: 120, Y: 5}}},
		{name: "a report past it for an engine without the action", data: "a" + click(96) + "b", old: true, want: []session.Request{text("a"), text("b")}},
		{name: "a report read halfway", data: "a" + click(96)[:4], want: []session.Request{text("a")}, rest: click(96)[:4]},
		{name: "a character read halfway", data: "a漢"[:3], want: []session.Request{text("a")}, rest: "漢"[:2]},
		{name: "a report and half a character", data: click(96) + "漢"[:1], want: []session.Request{{Action: "mouse", X: 96, Y: 5}}, rest: "漢"[:1]},
	} {
		t.Run("[TC-PDTERM-285] "+c.name, func(t *testing.T) {
			got, rest := typedRequests(c.data, !c.old)
			if !reflect.DeepEqual(got, c.want) || rest != c.rest {
				t.Errorf("%+v and %q left, want %+v and %q", got, rest, c.want, c.rest)
			}
		})
	}
}

// TestAttachedMouse opens a session the way a person does, `session new` in a terminal
// of their own, and clicks in it.
func TestAttachedMouse(t *testing.T) {
	if os.Getenv("PDMUX_SPEC_SESSION_NEW") != "" {
		client := &session.Client{Root: os.Getenv("PDMUX_SPEC_SESSION_NEW"), Version: "0.1.0-spec"}
		os.Exit(attachSession(context.Background(), client, "new", "mouse", Deps{Stdout: os.Stdout, Stderr: os.Stderr}))
	}
	root := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = session.ServeWithSpawn(ctx, root, "0.1.0-spec", nativeShell)
	}()
	t.Cleanup(func() { cancel(); <-done })
	client := &session.Client{Root: root, Version: "0.1.0-spec"}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if _, err := client.Request(ctx, session.Request{Action: "ping"}); err == nil {
			break
		} else if time.Now().After(deadline) {
			t.Fatal(err)
		}
	}
	read := filepath.Join(root, "read")
	command := exec.Command(os.Args[0], "-test.run=^TestAttachedMouse$")
	command.Env = append(os.Environ(), "PDMUX_SPEC_SESSION_NEW="+root, "SHELL=/bin/sh", "ENV=")
	terminal, err := pty.StartWithSize(command, &pty.Winsize{Cols: 230, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = terminal.Close(); _ = command.Process.Kill(); _ = command.Wait() })
	shown := make(chan struct{})
	go func() {
		buffer, seen, told := make([]byte, 65536), "", false
		for {
			n, err := terminal.Read(buffer)
			if seen += string(buffer[:n]); !told && strings.Contains(seen, "\x1b[?1000h") {
				told = true
				close(shown)
			}
			if err != nil {
				return
			}
		}
	}()
	time.Sleep(300 * time.Millisecond)
	// The program asks for the mouse and keeps the 18 bytes of three reports.
	fmt.Fprintf(terminal, "stty raw -echo; printf '\\033[?1000h'; dd bs=1 count=18 of='%s' 2>/dev/null; stty sane; exit\r", read)
	select {
	case <-shown:
	case <-time.After(10 * time.Second):
		t.Fatal("the program never asked for the mouse")
	}
	want := ""
	for _, column := range []int{95, 96, 223} {
		report := mouseReport + string([]byte{32, byte(column + 32), 37})
		want += hex.EncodeToString([]byte(report))
		if _, err := terminal.Write([]byte(report)); err != nil {
			t.Fatal(err)
		}
	}
	got := ""
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline) && len(got) < len(want); time.Sleep(20 * time.Millisecond) {
		data, _ := os.ReadFile(read)
		got = hex.EncodeToString(data)
	}
	t.Run("[TC-PDTERM-285] a program in a session opened by `session new` reads a click past column 95 as its bytes", func(t *testing.T) {
		if got != want {
			t.Errorf("read %s, want %s", got, want)
		}
	})
}
