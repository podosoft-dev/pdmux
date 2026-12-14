package agent

import (
	"context"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/fs"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

// resolveBudget is the whole `fsResolve` request, base directory included.
const resolveBudget = time.Duration(protocol.FsResolveCapsBudgetMs) * time.Millisecond

var nativeSessionID = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// PathResolver answers which printed paths are files, seen from one session
// (`fsResolve`). Every dependency is a field so a spec can run it against a
// private tmux server and an engine of its own.
type PathResolver struct {
	Home string
	// Temp answers absolute paths outside the home that are the agent user's own
	// files under the system temporary folder; nil when the host's setting is off.
	Temp   *fs.Temp
	Native *nativeSession.Client
	// Tmux runs one tmux command and returns its standard output; ok=false when
	// it failed, which includes "no such session".
	Tmux func(ctx context.Context, args ...string) (string, bool)
	// Budget defaults to FS_RESOLVE_CAPS.budgetMs.
	Budget time.Duration
	// ProcessDir and Foreground default to the platform's (sys.ProcessDir,
	// sys.TerminalForeground).
	ProcessDir func(ctx context.Context, pid int) string
	Foreground func(pid int) int
}

func (a *Agent) fsResolvePass(ctx context.Context, id, session string, paths []string) {
	r := PathResolver{
		Home:   term.HomeDir(),
		Temp:   a.temp,
		Native: a.nativeClient,
		Tmux:   HostTmux,
	}
	resolved := protocol.NewFsResolved()
	resolved.RequestID = id
	resolved.Entries = r.Resolve(ctx, session, paths)
	a.client.Send(protocol.NewFsResolvedFrame(resolved))
}

// HostTmux runs the host's tmux the way every other caller in this agent does:
// on the default socket of the agent's own environment.
func HostTmux(ctx context.Context, args ...string) (string, bool) {
	result := sys.Run(ctx, sys.ResolveBinary("tmux", ""), sys.TmuxUTF8(args...), sys.Options{TimeoutMs: int(resolveBudget / time.Millisecond)})
	return result.Stdout, result.Code == 0
}

// Resolve answers every path, in order, within the budget. What is not answered
// in time is null: a link that appears a moment later costs nothing, a pointer
// that waits a second on a cold disk costs the person's trust.
func (r PathResolver) Resolve(ctx context.Context, session string, paths []string) []protocol.FsResolvedEntry {
	if len(paths) > protocol.FsResolveCapsMaxPaths {
		paths = paths[:protocol.FsResolveCapsMaxPaths]
	}
	entries := make([]protocol.FsResolvedEntry, len(paths))
	for i, path := range paths {
		entries[i] = protocol.NewFsResolvedEntry()
		entries[i].Path = path
	}
	budget := r.Budget
	if budget <= 0 {
		budget = resolveBudget
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	var mu sync.Mutex
	answers := make([]*string, len(paths))
	temps := make([]*string, len(paths))
	done := make(chan struct{})
	go func() {
		defer close(done)
		base, known := r.base(ctx, session)
		if !known || r.Home == "" {
			return
		}
		root, err := fs.Open(r.Home)
		if err != nil {
			return
		}
		defer root.Close()
		homes := fs.HomeSpellings(r.Home)
		for i, path := range paths {
			if ctx.Err() != nil {
				return
			}
			if name, ok := fs.Resolve(root, homes, base, path); ok {
				mu.Lock()
				answers[i] = &name
				mu.Unlock()
				continue
			}
			// ⚠ THE HOME DECIDES A PATH INSIDE IT, ALONE. Only a path outside the home goes on to the
			// temporary folder, so one path never has two answers from two sets of rules.
			if r.Temp != nil && !fs.InHome(homes, path) {
				if abs, ok := r.Temp.Resolve(path); ok {
					mu.Lock()
					temps[i] = &abs
					mu.Unlock()
				}
			}
		}
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
	mu.Lock()
	defer mu.Unlock()
	for i, answer := range answers {
		entries[i].File = answer
		entries[i].Temp = temps[i]
	}
	return entries
}

// base is the directory a relative path is read against, and whether the
// session is known at all. An unknown session answers null for every path,
// absolute ones included: the request names a session, and one this host does
// not have is not a place to resolve anything from.
//
// The order is the contract's: the foreground program's directory, else the
// shell's, else the directory the session was started in.
func (r PathResolver) base(ctx context.Context, session string) (string, bool) {
	switch {
	case tmuxSessionID.MatchString(session):
		return r.tmuxBase(ctx, session)
	case nativeSessionID.MatchString(session):
		return r.nativeBase(ctx, strings.ToLower(session))
	}
	return "", false
}

// tmuxBase asks tmux, which already answers the question: `pane_current_path`
// is the directory of the active pane's foreground process (tmux reads it from
// the terminal it holds), and `session_path` is where the session started.
func (r PathResolver) tmuxBase(ctx context.Context, id string) (string, bool) {
	if r.Tmux == nil {
		return "", false
	}
	// ⚠ THE TARGET IS THE VALIDATED ID, never a name: `$3` cannot be read as an
	// option or as a pattern, and an exact id cannot match a second session.
	output, ok := r.Tmux(ctx, "display-message", "-p", "-t", id, "#{session_id}\t#{pane_current_path}\t#{session_path}")
	if !ok {
		return "", false
	}
	fields := strings.Split(strings.TrimRight(output, "\r\n"), "\t")
	if len(fields) < 3 || fields[0] != id {
		return "", false
	}
	for _, dir := range fields[1:] {
		if filepath.IsAbs(dir) {
			return dir, true
		}
	}
	return "", true
}

func (r PathResolver) nativeBase(ctx context.Context, id string) (string, bool) {
	if r.Native == nil {
		return "", false
	}
	// `list` with activity: every engine of any age answers `list` (an older one
	// ignores the activity flag and leaves it out), so no action is needed that a
	// helper started weeks ago would not know.
	reply, err := r.Native.Request(ctx, nativeSession.Request{Action: "list", Activity: true})
	if err != nil {
		return "", false
	}
	var info *nativeSession.Info
	for i := range reply.Sessions {
		if strings.EqualFold(reply.Sessions[i].ID, id) {
			info = &reply.Sessions[i]
			break
		}
	}
	if info == nil {
		return "", false
	}
	started, _ := r.Native.StartedDirectory(info.ID)
	if runtime.GOOS == "windows" || info.PID == nil {
		return r.startedOrHome(started), true
	}
	processDir, foreground := r.ProcessDir, r.Foreground
	if processDir == nil {
		processDir = sys.ProcessDir
	}
	if foreground == nil {
		foreground = sys.TerminalForeground
	}
	pgid := 0
	if info.Activity != nil {
		pgid = info.Activity.ForegroundPgid
	}
	if pgid <= 0 {
		pgid = foreground(*info.PID)
	}
	// A process group is named after its leader. A leader that already exited
	// (the first command of a pipeline) has no directory to read, and the shell's
	// stands in.
	if pgid > 0 && pgid != *info.PID {
		if dir := processDir(ctx, pgid); dir != "" {
			return dir, true
		}
	}
	if dir := processDir(ctx, *info.PID); dir != "" {
		return dir, true
	}
	return r.startedOrHome(started), true
}

func (r PathResolver) startedOrHome(started string) string {
	if filepath.IsAbs(started) {
		return started
	}
	return r.Home
}
