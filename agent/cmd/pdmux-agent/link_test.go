//go:build !windows

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"github.com/podosoft-dev/pdmux/agent/internal/agent"
	"github.com/podosoft-dev/pdmux/agent/internal/cli"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func environ(values map[string]string) []string {
	out := make([]string, 0, len(values))
	for name, value := range values {
		out = append(out, name+"="+value)
	}
	sort.Strings(out)
	return out
}

func TestLinkShellEnvironment(t *testing.T) {
	t.Run("[TC-PDAGENT-145] a shell is the same whether the desktop or the link service started its engine", func(t *testing.T) {
		directory, err := os.MkdirTemp("/tmp", "pdmux-link-env-")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(directory)
		binary := buildAgent(t, directory)
		home := filepath.Join(directory, "home")
		tools := filepath.Join(directory, "tools")
		for _, dir := range []string{home, tools} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		// What the desktop app's own process has (Electron's environment).
		desktop := map[string]string{
			"HOME": home, "USER": "someone", "LOGNAME": "someone", "SHELL": "/bin/sh",
			"PATH": tools + ":/usr/bin:/bin", "LANG": "en_US.UTF-8", "LC_TIME": "C",
			"TMUX": "/tmp/tmux-1/default,1,0", "NO_COLOR": "1", "TERM": "dumb", "TERM_PROGRAM": "vscode",
			"PDMUX_TOKEN": "secret-desktop", "DISPLAY": ":0",
		}
		// apps/desktop/src/local-agent.ts launch(): its inherited terminal state
		// removed, then its own values.
		embedded := map[string]string{}
		for name, value := range desktop {
			switch name {
			case "TMUX", "PDMUX_TOKEN", "NO_COLOR", "TERM", "TERM_PROGRAM":
				continue
			}
			embedded[name] = value
		}
		for name, value := range map[string]string{
			"TERM": "xterm-256color", "COLORTERM": "truecolor", "TERM_PROGRAM": "PDMux",
			"PDMUX_STATE_DIR": filepath.Join(directory, "desktop-state"), "PDMUX_DESKTOP_AGENT": "1", "PDMUX_RESTART": "none",
		} {
			embedded[name] = value
		}
		// What systemd --user gives a unit, plus what the link's unit carries.
		service := map[string]string{
			"HOME": home, "USER": "someone", "LOGNAME": "someone", "PATH": "/usr/local/bin:/usr/bin:/bin",
			"XDG_RUNTIME_DIR": filepath.Join(directory, "run"), "INVOCATION_ID": "0123",
			// A link's own settings, which no shell may see.
			"PDMUX_TOKEN": "secret-link", "PDMUX_CONFIG": filepath.Join(directory, "link.json"),
			"PDMUX_STATE_DIR": filepath.Join(directory, "link.state"),
		}
		for _, pair := range cli.LinkServiceEnv(desktop, "linux") {
			service[pair[0]] = pair[1]
		}

		shellEnv := func(label string, env map[string]string) map[string]string {
			root := filepath.Join(directory, "engine-"+label)
			serve := exec.Command(binary, "session", "serve", "--root", root)
			serve.Env = environ(env)
			if err := serve.Start(); err != nil {
				t.Fatal(err)
			}
			exited := make(chan struct{})
			go func() { _ = serve.Wait(); close(exited) }()
			client := &session.Client{Root: root, Executable: binary, Version: cli.AgentVersion}
			defer func() { stopEngines(client); _ = serve.Process.Kill(); <-exited }()
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			eventuallyTrue(t, label+" engine", func() bool {
				_, err := client.Request(ctx, session.Request{Action: "ping"})
				return err == nil
			})
			view, err := client.Attach(ctx, session.Request{Action: "create", Name: "env", Cols: 120, Rows: 30})
			if err != nil {
				t.Fatal(err)
			}
			defer view.Close()
			out := filepath.Join(directory, label+".env")
			if err := view.Send(session.Request{Action: "input", Data: "env > " + out + ".tmp && mv " + out + ".tmp " + out + "\r"}); err != nil {
				t.Fatal(err)
			}
			eventuallyTrue(t, label+" shell env", func() bool { _, err := os.Stat(out); return err == nil })
			file, err := os.Open(out)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			values := map[string]string{}
			scanner := bufio.NewScanner(file)
			for scanner.Scan() {
				if name, value, ok := strings.Cut(scanner.Text(), "="); ok {
					values[name] = value
				}
			}
			return values
		}
		fromDesktop := shellEnv("desktop", embedded)
		fromService := shellEnv("service", service)

		for _, name := range []string{"PATH", "HOME", "SHELL", "LANG", "LC_TIME", "LC_CTYPE", "LC_ALL", "TERM", "COLORTERM", "TERM_PROGRAM"} {
			if fromDesktop[name] != fromService[name] {
				t.Errorf("%s: started by the desktop %q, by the service %q", name, fromDesktop[name], fromService[name])
			}
		}
		if fromService["COLORTERM"] != "truecolor" || fromService["TERM"] != "xterm-256color" || !strings.Contains(fromService["PATH"], tools) {
			t.Errorf("service shell: COLORTERM=%q TERM=%q PATH=%q", fromService["COLORTERM"], fromService["TERM"], fromService["PATH"])
		}
		for _, shell := range []map[string]string{fromDesktop, fromService} {
			for name, value := range shell {
				if strings.HasPrefix(name, "PDMUX_") && name != "PDMUX_SESSION_ID" || name == "TMUX" || name == "NO_COLOR" || strings.Contains(value, "secret-") {
					t.Errorf("a shell sees %s=%s", name, value)
				}
			}
		}
	})
}

func TestLinkSharesEngines(t *testing.T) {
	t.Run("[TC-PDAGENT-146] the embedded agent and the link share engines and keep separate state", func(t *testing.T) {
		directory, err := os.MkdirTemp("/tmp", "pdmux-link-share-")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(directory)
		binary := buildAgent(t, directory)
		desktopState := filepath.Join(directory, "desktop-state")
		embeddedConfig := filepath.Join(directory, "agent.json")
		if err := os.WriteFile(embeddedConfig, []byte(`{"server":"https://pdmux.example","token":"a"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		run := func(env []string, args ...string) string {
			t.Helper()
			command := exec.Command(binary, args...)
			command.Env = append(os.Environ(), env...)
			output, err := command.Output()
			if err != nil {
				t.Fatalf("%v: %v", args, err)
			}
			return strings.TrimSpace(string(output))
		}
		root := run([]string{"PDMUX_STATE_DIR=" + desktopState}, "session", "root", "--config", embeddedConfig)
		linkConfig := filepath.Join(directory, "link.json")
		document, _ := json.Marshal(map[string]string{"server": "https://pdmux.example", "token": "b", "role": "link", "sessionRoot": root})
		if err := os.WriteFile(linkConfig, document, 0o600); err != nil {
			t.Fatal(err)
		}
		// The link resolves to the same root whatever its own state directory is.
		linkState := cli.LinkStateDir(linkConfig)
		if got := run([]string{"PDMUX_STATE_DIR=" + linkState}, "session", "root", "--config", linkConfig); got != root {
			t.Fatalf("link root %q, embedded root %q", got, root)
		}
		if linkState == desktopState || strings.HasPrefix(linkState, desktopState) {
			t.Fatalf("state directories overlap: %s %s", linkState, desktopState)
		}
		embedded := &session.Client{Root: root, Executable: binary, Version: cli.AgentVersion}
		link := session.LocalClient(linkConfig, root, binary, cli.AgentVersion)
		defer stopEngines(embedded)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()

		view, err := embedded.Attach(ctx, session.Request{Action: "create", Name: "shared", Cols: 100, Rows: 30})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		if err := view.Send(session.Request{Action: "input", Data: "KEPT=from-desktop\r"}); err != nil {
			t.Fatal(err)
		}
		other, err := link.Attach(ctx, session.Request{Action: "attach", Name: "shared", Cols: 60, Rows: 20})
		if err != nil {
			t.Fatal(err)
		}
		defer other.Close()
		if other.Info.ID != view.Info.ID || *other.Info.PID != *view.Info.PID {
			t.Fatalf("the link attached to another program: %+v %+v", other.Info, view.Info)
		}
		if err := other.Send(session.Request{Action: "input", Data: "printf 'SEEN_%s\\n' \"$KEPT\"\r"}); err != nil {
			t.Fatal(err)
		}
		eventuallyTrue(t, "input from the link reaches the shared shell", func() bool {
			reply, err := embedded.Request(ctx, session.Request{Action: "history", ID: view.Info.ID})
			return err == nil && strings.Contains(ansi.Strip(strings.Join(reply.Lines, "\n")), "SEEN_from-desktop")
		})
		if _, err := link.Request(ctx, session.Request{Action: "rename", ID: view.Info.ID, Name: "renamed"}); err != nil {
			t.Fatal(err)
		}
		listed := run([]string{"PDMUX_STATE_DIR=" + linkState}, "session", "list", "--config", linkConfig, "--json")
		var sessions []session.Info
		if err := json.Unmarshal([]byte(listed), &sessions); err != nil || len(sessions) != 1 || sessions[0].Name != "renamed" {
			t.Fatalf("the link's CLI lists %s (%v)", listed, err)
		}
	})
}

// A real helper from origin/main beside this build: a desktop update restarts
// the embedded agent and the link while the old engine still runs programs.
func TestLinkVersionSkew(t *testing.T) {
	legacy, candidate := os.Getenv("PDMUX_LINK_MAIN_AGENT"), os.Getenv("PDMUX_LINK_CANDIDATE_AGENT")
	if legacy == "" || candidate == "" {
		t.Skip("requires an agent built from origin/main and a candidate built with a newer AgentVersion")
	}
	t.Run("[TC-PDAGENT-147] a newer link serves an older engine's sessions and an older client reads a newer engine", func(t *testing.T) {
		directory, err := os.MkdirTemp("/tmp", "pdmux-link-skew-")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(directory)
		root := filepath.Join(directory, "engines")
		version := func(binary string) string {
			output, err := exec.Command(binary, "--version").Output()
			if err != nil {
				t.Fatal(err)
			}
			return strings.TrimSpace(string(output))
		}
		oldVersion, newVersion := version(legacy), version(candidate)
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		env := append(os.Environ(), "HOME="+directory, "SHELL=/bin/sh", "TMUX=")
		serve := exec.Command(legacy, "session", "serve", "--root", root)
		serve.Env = env
		if err := serve.Start(); err != nil {
			t.Fatal(err)
		}
		exited := make(chan struct{})
		go func() { _ = serve.Wait(); close(exited) }()
		oldClient := &session.Client{Root: root, Executable: legacy, Version: oldVersion}
		newClient := &session.Client{Root: root, Executable: candidate, Version: newVersion}
		defer func() { stopEngines(newClient); stopEngines(oldClient); _ = serve.Process.Kill(); <-exited }()
		eventuallyTrue(t, "old engine", func() bool { _, err := oldClient.Request(ctx, session.Request{Action: "ping"}); return err == nil })
		old, err := oldClient.Attach(ctx, session.Request{Action: "create", Name: "old", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer old.Close()
		if err := old.Send(session.Request{Action: "input", Data: "KEPT=old-engine\r"}); err != nil {
			t.Fatal(err)
		}
		// The newer link starts its own engine beside the busy old one.
		if err := newClient.Ensure(ctx); err != nil {
			t.Fatal(err)
		}
		fresh, err := newClient.Attach(ctx, session.Request{Action: "create", Name: "fresh", Cols: 80, Rows: 24})
		if err != nil || fresh.Version != newVersion {
			t.Fatalf("new session not on the candidate: %v", err)
		}
		defer fresh.Close()
		attached, err := newClient.Attach(ctx, session.Request{Action: "attach", Name: "old", Cols: 100, Rows: 30})
		if err != nil {
			t.Fatal(err)
		}
		defer attached.Close()
		if attached.Version != oldVersion || *attached.Info.PID != *old.Info.PID {
			t.Fatalf("the old program moved: %s %d %d", attached.Version, *attached.Info.PID, *old.Info.PID)
		}
		if err := attached.Send(session.Request{Action: "input", Data: "printf 'OLD_%s\\n' \"$KEPT\"\r"}); err != nil {
			t.Fatal(err)
		}
		eventuallyTrue(t, "the link types into the old engine", func() bool {
			reply, err := newClient.Request(ctx, session.Request{Action: "history", ID: old.Info.ID})
			return err == nil && strings.Contains(ansi.Strip(strings.Join(reply.Lines, "\n")), "OLD_old-engine")
		})
		// The older embedded agent's CLI still sees both engines' sessions.
		output, err := exec.Command(legacy, "session", "list", "--root", root, "--json").Output()
		var listed []session.Info
		if err != nil || json.Unmarshal(output, &listed) != nil || len(listed) != 2 {
			t.Fatalf("old CLI lists %s (%v)", output, err)
		}
		select {
		case <-exited:
			t.Fatal("the busy old engine was replaced")
		default:
		}
		t.Logf("old engine %s kept PID %d beside candidate %s", oldVersion, *old.Info.PID, newVersion)
	})
}

func TestLinkUpdater(t *testing.T) {
	t.Run("[TC-PDAGENT-148] a link refuses a server-requested update with a code the server can show", func(t *testing.T) {
		var got []protocol.UpdateStatus
		update := protocol.AgentUpdate{CommandID: "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b", Version: "9.9.9"}
		linkUpdater{}.HandleUpdate(context.Background(), agent.UpdateRequest{
			Update: update, CurrentVersion: "0.1.45",
			Report: func(status protocol.UpdateStatus) { got = append(got, status) },
		})
		if len(got) != 1 || got[0].Phase != protocol.PhaseFailed || got[0].Code == nil || *got[0].Code != UpdateCodeLinkManaged ||
			got[0].CommandID != update.CommandID || got[0].Message == "" {
			t.Fatalf("got %s", fmt.Sprint(got))
		}
		if _, err := protocol.EncodeUpstream(&protocol.UpdateStatusFrame{Update: got[0]}); err != nil {
			t.Fatalf("the refusal fails the contract: %v", err)
		}
	})
}
