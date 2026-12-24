package activity

import (
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// These are labels for display only. Never copy an arbitrary command name,
// argument or path into a session, or add a name to the prompt detector.
func displayName(raw string) string {
	name := strings.TrimSuffix(strings.TrimPrefix(strings.ToLower(baseName(raw)), "-"), ".exe")
	switch name {
	case "vim.basic", "vim.tiny", "vim.nox", "vim.gtk3":
		return "vim"
	case "nodejs":
		return "node"
	case ".opencode":
		return "opencode"
	}
	if minor, ok := strings.CutPrefix(name, "python3."); ok && minor != "" && strings.Trim(minor, "0123456789") == "" {
		return "python3"
	}
	return name
}

func displayShell(name string) *string {
	if shells[name] || name == "powershell" || name == "cmd" {
		return &name
	}
	return nil
}

func displayProgram(name string) *string {
	switch name {
	case "claude", "codex", "opencode", "gemini", "vim", "nvim", "nano", "emacs", "git", "ssh", "docker", "kubectl", "tmux", "python", "python3", "node", "bun", "go", "top", "htop", "btop":
		return &name
	}
	return nil
}

// DisplayNames uses the same snapshot as Observe. Walk back from the
// foreground process, so even an unknown program leaves the nearest shell
// visible. A missing link must not point at somebody else's program.
func (p *Pass) DisplayNames(target Target, judged *protocol.MuxActivity, createdAt int64) (shell, program *string) {
	if !p.ok {
		if !p.displayRead {
			p.display = snapshotDisplayTree()
			p.displayRead = true
		}
		return p.display.namesFor(target.ShellPID, createdAt)
	}
	if target.ShellPID <= 0 {
		return nil, nil
	}
	root, ok := p.table.Proc(target.ShellPID)
	if !ok || root.Zombie {
		return nil, nil
	}
	fallback := displayShell(displayName(root.Comm))
	pgid := target.ForegroundPgid
	if pgid <= 0 {
		pgid = root.TPGID
	}
	if pgid <= 0 {
		return fallback, nil
	}
	pid := pgid
	if judged != nil && judged.Profile != nil {
		profile, front, known := p.findAI(p.table.Members(pgid))
		if known && profile.ID == *judged.Profile {
			pid = front
			program = displayProgram(profile.ID)
		}
	}
	for range 64 {
		current, found := p.table.Proc(pid)
		if !found || current.Zombie {
			return fallback, nil
		}
		name := displayName(current.Comm)
		if shell == nil {
			shell = displayShell(name)
		}
		if current.PID == pgid && program == nil {
			program = displayProgram(name)
		}
		if current.PID == root.PID {
			return shell, program
		}
		if current.PPID <= 1 || current.PPID == current.PID {
			return fallback, nil
		}
		pid = current.PPID
	}
	return fallback, nil
}
