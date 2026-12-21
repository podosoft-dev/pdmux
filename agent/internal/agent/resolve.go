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
	// Tmux runs one tmux command.
	Tmux func(ctx context.Context, args ...string) sys.Result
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
	if frame := r.frame(ctx, id, session, paths); frame != nil {
		a.client.Send(frame)
	}
}

// frame answers one `fsResolve`.
//
// ⚠ NONE WHEN THE HOST COULD NOT BE ASKED WHERE THE SESSION IS. The terminal remembers a path
// answered `null` as no file. Without an answer the server says that the host did not answer in
// time, and the terminal asks again later.
func (r PathResolver) frame(ctx context.Context, id, session string, paths []string) *protocol.FsResolvedFrame {
	entries, err := r.Resolve(ctx, session, paths)
	if err != nil {
		return nil
	}
	resolved := protocol.NewFsResolved()
	resolved.RequestID, resolved.Entries = id, entries
	return protocol.NewFsResolvedFrame(resolved)
}

// HostTmux runs the host's tmux the way every other caller in this agent does:
// on the default socket of the agent's own environment.
func HostTmux(ctx context.Context, args ...string) sys.Result {
	return sys.Run(ctx, sys.ResolveBinary("tmux", ""), sys.TmuxUTF8(args...), sys.Options{TimeoutMs: int(resolveBudget / time.Millisecond)})
}

// Resolve answers every path, in order, within the budget. What is not answered
// in time is null: a link that appears a moment later costs nothing, a pointer
// that waits a second on a cold disk costs the person's trust.
//
// The error is for a session whose directory could not be asked for in time, or at all: nothing is
// known of any path then (base).
func (r PathResolver) Resolve(ctx context.Context, session string, paths []string) ([]protocol.FsResolvedEntry, error) {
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
	unsaid := timeout("the session's host")
	answers := make([]*string, len(paths))
	temps := make([]*string, len(paths))
	done := make(chan struct{})
	go func() {
		defer close(done)
		base, err := r.base(ctx, session)
		mu.Lock()
		unsaid = err
		if err == errNoSession {
			unsaid = nil
		}
		mu.Unlock()
		if err != nil || r.Home == "" {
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
	if unsaid != nil {
		return entries, unsaid
	}
	for i, answer := range answers {
		entries[i].File = answer
		entries[i].Temp = temps[i]
	}
	return entries, nil
}

// base is the directory a relative path is read against. errNoSession is for a
// session this host does not have: it answers null for every path, absolute
// ones included, because the request names a session, and one that is not here
// is not a place to resolve anything from. Any other error says nothing of the
// session: tmux or an engine could not be asked.
//
// The order is the contract's: the foreground program's directory, else the
// shell's, else the directory the session was started in.
func (r PathResolver) base(ctx context.Context, session string) (string, error) {
	switch {
	case tmuxSessionID.MatchString(session):
		return r.tmuxBase(ctx, session)
	case nativeSessionID.MatchString(session):
		return r.nativeBase(ctx, strings.ToLower(session))
	}
	return "", errNoSession
}

// tmuxBase asks tmux, which already answers the question: `pane_current_path`
// is the directory of the active pane's foreground process (tmux reads it from
// the terminal it holds), and `session_path` is where the session started.
func (r PathResolver) tmuxBase(ctx context.Context, id string) (string, error) {
	if r.Tmux == nil {
		return "", errNoSession
	}
	// ⚠ THE TARGET IS THE VALIDATED ID, never a name: `$3` cannot be read as an
	// option or as a pattern, and an exact id cannot match a second session.
	result := r.Tmux(ctx, "display-message", "-p", "-t", id, "#{session_id}\t#{pane_current_path}\t#{session_path}")
	if err := unanswered(ctx, result); err != nil && !result.NotFound {
		return "", err
	}
	fields := strings.Split(strings.TrimRight(result.Stdout, "\r\n"), "\t")
	if result.Code != 0 || len(fields) < 3 || fields[0] != id {
		return "", errNoSession
	}
	for _, dir := range fields[1:] {
		if filepath.IsAbs(dir) {
			return dir, nil
		}
	}
	return "", nil
}

func (r PathResolver) nativeBase(ctx context.Context, id string) (string, error) {
	if r.Native == nil {
		return "", errNoSession
	}
	// Find lists the sessions with their activity: every engine of any age answers `list` (an
	// older one ignores the activity flag and leaves it out), so no action is needed that a
	// helper started weeks ago would not know.
	info, err := r.Native.Find(ctx, id)
	if err = unheard(ctx, err); err != nil {
		if code, _ := codeOf(err); code == "SESSION_NOT_FOUND" || code == "SESSION_ENGINE_NOT_RUNNING" {
			return "", errNoSession
		}
		return "", err
	}
	return r.nativeDir(ctx, info), nil
}

// nativeDir is the directory of a session an engine runs.
func (r PathResolver) nativeDir(ctx context.Context, info nativeSession.Info) string {
	started, _ := r.Native.StartedDirectory(info.ID)
	if runtime.GOOS == "windows" || info.PID == nil {
		return r.startedOrHome(started)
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
			return dir
		}
	}
	if dir := processDir(ctx, *info.PID); dir != "" {
		return dir
	}
	return r.startedOrHome(started)
}

func (r PathResolver) startedOrHome(started string) string {
	if filepath.IsAbs(started) {
		return started
	}
	return r.Home
}
