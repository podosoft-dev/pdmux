package local

import "github.com/podosoft-dev/pdmux/agent/internal/protocol"

// maxAncestors bounds the walk up a caller's parents. A real chain is a handful
// deep; the bound only stops a table that loops.
const maxAncestors = 128

// Parents reads a process's parent: ok is false when the process is unknown.
type Parents func(pid int) (ppid int, ok bool)

// Sessions are the processes that start a session: each tmux pane's process (by the
// session it belongs to, `$3`) and each native session's shell (by its id).
type Sessions struct {
	TmuxPanes map[int]string
	Natives   map[int]string
}

// Resolve finds the session a process runs in: the nearest of its ancestors,
// itself included, that starts a session. ok is false for a process outside every
// session — a daemon, another user's terminal, a process whose parent exited and
// was adopted by init.
func Resolve(pid int, parents Parents, sessions Sessions) (protocol.LocalSession, bool) {
	seen := map[int]bool{}
	for step := 0; step < maxAncestors && pid > 1 && !seen[pid]; step++ {
		seen[pid] = true
		if id, ok := sessions.Natives[pid]; ok {
			return protocol.LocalSession{Backend: "native", SessionID: &id}, true
		}
		if id, ok := sessions.TmuxPanes[pid]; ok {
			return protocol.LocalSession{Backend: "tmux", TmuxID: &id}, true
		}
		parent, ok := parents(pid)
		if !ok {
			break
		}
		pid = parent
	}
	return protocol.LocalSession{}, false
}

// SessionKey is the id that names a session to a caller: the tmux id or the native id.
func SessionKey(session protocol.LocalSession) string {
	if session.Backend == "tmux" && session.TmuxID != nil {
		return *session.TmuxID
	}
	if session.SessionID != nil {
		return *session.SessionID
	}
	return ""
}
