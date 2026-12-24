//go:build linux || darwin

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const specDigest = "sha256:0000000000000000000000000000000000000000000000000000000000000000"

// saysWho is a CLI that prints who it is, and the PATH it got.
func saysWho(t *testing.T, path, who string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\necho \""+who+" $*\"\necho \"$PATH\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

// pinnedHost is a folder in which an earlier agent installed Claude Code, and a login PATH on
// which a person has their own.
func pinnedHost(t *testing.T) (dir, login string) {
	t.Helper()
	dir, login = filepath.Join(t.TempDir(), "ai-cli"), t.TempDir()
	saysWho(t, filepath.Join(login, "claude"), "own")
	saysWho(t, filepath.Join(login, "codex"), "own codex")
	saysWho(t, filepath.Join(dir, "claude", "2.1.100", "claude"), "pinned")
	raw, _ := json.Marshal(map[string]any{"programs": map[string]any{"claude": map[string]any{
		"revision": credentialID(1), "current": map[string]any{"folder": "2.1.100", "version": "2.1.100", "digest": specDigest, "entry": "claude", "launcher": map[string]any{"args": []string{}, "env": []any{}}}}}})
	if err := os.WriteFile(filepath.Join(dir, "installed.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, login
}

func pinnedAgent(t *testing.T, dir, login string, mutate func(*Options)) *harness {
	t.Helper()
	h := start(t, func(o *Options) {
		o.AiCliDir = dir
		o.LoginPath = func(context.Context) string { return login + ":/usr/bin:/bin" }
		if mutate != nil {
			mutate(o)
		}
	})
	h.welcome(nil)
	waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.HostID() == testHostID })
	if dir != "" {
		launcher := filepath.Join(dir, "bin", "claude")
		waitUntil(t, "the launcher", func() bool { _, err := os.Stat(launcher); return err == nil })
	}
	return h
}

// says runs a command and gives the lines it prints.
func (h *harness) says(command string, args ...string) []string {
	h.t.Helper()
	count := len(framesOf[*protocol.ExecResultFrame](h)) + 1
	exec := protocol.NewAgentExec()
	exec.CommandID, exec.Command, exec.Args, exec.TimeoutMs = fmt.Sprintf("00000000-0000-4000-8000-%012d", count), command, append([]string{}, args...), 10_000
	h.session.send(&protocol.ExecFrame{Exec: exec})
	waitUntil(h.t, "the result", func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == count })
	return strings.Split(strings.TrimSpace(framesOf[*protocol.ExecResultFrame](h)[count-1].Result.Stdout), "\n")
}

func (h *harness) cliAnswer(sync string) string {
	h.t.Helper()
	text := ""
	waitUntil(h.t, "the answer to the list", func() bool {
		for _, frame := range framesOf[*protocol.AiCliStateFrame](h) {
			if frame.State.SyncID == sync {
				raw, _ := json.Marshal(frame.State.Items)
				text = string(raw)
				return true
			}
		}
		return false
	})
	return text
}

func TestInstallsAiClis(t *testing.T) {
	t.Run("[TC-PDAGENT-566] the hello offers installs, each list is answered, and again on the next connection", func(t *testing.T) {
		dir, login := pinnedHost(t)
		var looks atomic.Int32
		h := pinnedAgent(t, dir, login, func(o *Options) {
			o.Programs = func(context.Context) protocol.AiPrograms { looks.Add(1); return protocol.NewAiPrograms() }
		})
		hello := framesOf[*protocol.HelloFrame](h)[0].Hello
		if hello.AiClis == nil || !hello.AiClis.Install {
			t.Errorf("the hello says %+v", hello.AiClis)
		}
		waitUntil(t, "the first look at the programs", func() bool { return looks.Load() == 1 })
		h.reconnect()
		h.session.send(&protocol.AiClisFrame{AiClis: protocol.AgentAiClis{SyncID: credentialID(2), Items: []protocol.AgentAiCli{}}})
		if got := h.cliAnswer(credentialID(2)); !strings.Contains(got, `"state":"removing"`) && got != "[]" {
			t.Errorf("answered %s", got)
		}
		waitUntil(t, "the CLI is gone", func() bool { _, err := os.Stat(dir); return os.IsNotExist(err) })
		waitUntil(t, "a look at the programs, which changed", func() bool { return looks.Load() == 2 })
		if got := h.says("claude"); got[0] != "own " {
			t.Errorf("the command printed %q", got)
		}
	})

	t.Run("[TC-PDAGENT-566] an agent without a folder says that it installs none", func(t *testing.T) {
		h := start(t, nil)
		if hello := framesOf[*protocol.HelloFrame](h)[0].Hello; hello.AiClis == nil || hello.AiClis.Install {
			t.Errorf("the hello says %+v", hello.AiClis)
		}
	})
}

func TestPinnedCLI(t *testing.T) {
	t.Run("[TC-PDAUTO-824] a command and a job run the set version where a person has another", func(t *testing.T) {
		dir, login := pinnedHost(t)
		jobs := newJobHost(t)
		h := pinnedAgent(t, dir, login, func(o *Options) { o.JobsDir = jobs.dir })
		if got := h.says("claude", "-p", "a b"); got[0] != "pinned -p a b" || !strings.HasPrefix(got[1], filepath.Join(dir, "bin")+":"+login+":") {
			t.Errorf("the command printed %q", got)
		}
		if got := h.says("codex"); got[0] != "own codex " {
			t.Errorf("a CLI that is not set printed %q", got)
		}
		if got := h.says("sh", "-c", "command -v claude"); got[0] != filepath.Join(dir, "bin", "claude") {
			t.Errorf("a script finds %q", got)
		}
		job := jobs.shell("")
		job.Command, job.Args = "claude", []string{"-p"}
		h.session.send(&protocol.JobStartFrame{Job: job})
		waitUntil(t, "the job's output", func() bool {
			_, output, _ := told(h, job.JobID)
			text := ""
			for _, one := range output {
				text += one.Stdout
			}
			return strings.HasPrefix(text, "pinned -p\n")
		})
	})

	t.Run("[TC-PDAUTO-824] tmux is not given the folder, which its server would keep for a person's sessions", func(t *testing.T) {
		dir, login := pinnedHost(t)
		saysWho(t, filepath.Join(login, "tmux"), "tmux")
		h := pinnedAgent(t, dir, login, nil)
		if got := h.says("tmux"); got[1] != login+":/usr/bin:/bin" {
			t.Errorf("tmux got the PATH %q", got[1])
		}
	})

	t.Run("[TC-PDAUTO-824] a host on which nothing is set runs what it always ran", func(t *testing.T) {
		_, login := pinnedHost(t)
		for name, dir := range map[string]string{"no folder": "", "an empty one": filepath.Join(t.TempDir(), "ai-cli")} {
			h := start(t, func(o *Options) {
				o.AiCliDir = dir
				o.LoginPath = func(context.Context) string { return login + ":/usr/bin:/bin" }
			})
			h.welcome(nil)
			if got := h.says("claude", "x"); got[0] != "own x" || got[1] != login+":/usr/bin:/bin" {
				t.Errorf("%s: printed %q", name, got)
			}
			if h.agent.PinnedCLI("claude") != "" {
				t.Errorf("%s: something is set", name)
			}
		}
	})

	t.Run("[TC-PDAUTO-824] a start types the full path of the set version, and the bare name without one", func(t *testing.T) {
		_, project := ownHome(t)
		for pinned, want := range map[string]string{"/home/a/.local/share/pdmux/ai-cli/bin/claude": "/home/a/.local/share/pdmux/ai-cli/bin/claude ", "": "claude "} {
			cli := newWarningCLI(t, at("idle", "claude"))
			d := quick()
			asked := ""
			d.pinned = func(command string) string { asked = command; return pinned }
			startResult(t, d, cli, project(t))
			if len(cli.writes) == 0 || asked != "claude" || !strings.Contains(cli.writes[0], want) || pinned == "" && strings.Contains(cli.writes[0], "/claude ") {
				t.Errorf("asked for %q, typed %q", asked, cli.writes)
			}
		}
	})
}
