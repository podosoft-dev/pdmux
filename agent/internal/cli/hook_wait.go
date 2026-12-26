package cli

import (
	"context"
	"fmt"
	"io"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
)

// `pdmux-agent hook claude|opencode wait`: a process that waits, beside an AI CLI, for a note
// to its session and ends when there is one to tell. Claude Code runs it as a background hook
// (`asyncRewake`): exit code 2 wakes the session, idle or not, with what stderr says. The
// opencode plugin runs it itself and puts the line in its session.
//
// ⚠ IT SAYS HOW MANY NOTES WAIT AND HOW TO READ THEM, NEVER WHAT THEY SAY, as the hook does. But
// not in the hook's words (waitingLine): those only tell, and of a session they woke with nothing
// else to do a small model read no note. local.NoteSentence asks for the reading.
//
// ⚠ IT ENDS WITH THE CLI, BY ITS OWN LOOK. Measured with Claude Code 2.1.358: a CLI that is
// killed (SIGKILL) leaves its background hooks running with no parent.
//
// Each CLI has one. Of those in one session, as in two panes of a tmux session, one asks and
// wakes; the others stand by and ask nothing until it ends or its CLI is put in the background.

const (
	// hookWaitWord is the argument. An older agent takes it for a payload it cannot read and
	// exits 0, so a hook written by a newer one does no harm there.
	hookWaitWord = "wait"
	// hookWaitAgain follows it when a waiter starts the binary that replaced its own.
	hookWaitAgain = "again"
	// hookWoke is how Claude Code wants a hook that wakes it to end.
	hookWoke = 2
	// hookMoved ends a run whose answer was for another session than the one it asks for.
	hookMoved = -1
	// hookWaitFirst is the time before the first question. The hook of the same event asks at
	// once and may tell the model (hookNotes); two that ask together would both tell it.
	hookWaitFirst = noteHookWait + time.Second
	// hookWaitLook is how often it looks whether its CLI still runs, and is in front, and
	// whether the hooks and the binary that started it are still there.
	hookWaitLook = time.Second
	// hookWaitOff is the time between two questions while notes may not wake the session.
	hookWaitOff = time.Minute
	// hookWaitKeep is how often one that stands by says that its files are in use.
	hookWaitKeep = time.Hour
)

// hookWaitClock is the time the waiter goes by; a test replaces it, and the rest below.
var (
	hookWaitClock  waitClock = wallClock{}
	hookCLIStarted           = activity.Started
	hookCLIInFront           = activity.InFront
	hookWaitExec             = syscall.Exec
)

// commandHookWait is the waiter. again is one that took the place of a waiter whose binary was
// replaced: the same process, which has read its payload already.
func commandHookWait(ctx context.Context, adapter string, again bool, deps Deps) int {
	if adapter == "claude" && !again {
		stdin := deps.Stdin
		if stdin == nil {
			stdin = os.Stdin
		}
		payload, _ := io.ReadAll(io.LimitReader(stdin, hookPayloadMax))
		if update, ok := activity.ParseHook(adapter, payload); !ok || update.Sub || update.End {
			return exitOK
		}
	} else if adapter != "claude" && adapter != "opencode" {
		return exitOK
	}
	getenv := os.Getenv
	if deps.Env != nil {
		getenv = func(name string) string { return deps.Env[name] }
	}
	key, ok := activity.KeyFromEnv(getenv)
	if !ok || deps.LocalAsk == nil || !hookWaits(adapter, deps.Home, getenv) {
		return exitOK
	}
	session, _ := activity.SessionKey(getenv)
	store := &activity.HookStore{Dir: activity.DefaultHookDir()}
	pid, ok := hookCLIProcess(adapter)
	if !ok || hookCLIDetached(pid) || hookCLIInside(store, key, pid) || headless(adapter, hookCLIArgs(pid), getenv) {
		return exitOK
	}
	started, inFront := hookCLIStarted, hookCLIInFront
	born, err := started(pid)
	if err != nil || born == "" {
		return exitOK // no way to see it end, or it has
	}
	holder := strconv.Itoa(pid) + " " + born
	release, ok := store.HoldWait(key, holder)
	if !ok {
		return exitOK
	}
	defer release()

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var gone, replaced atomic.Bool
	binary := watchFile(deps.Executable)
	go func() {
		defer cancel()
		for (wallClock{}).Sleep(ctx, hookWaitLook) {
			if now, err := started(pid); err != nil || now != born {
				gone.Store(true)
				return
			}
			if !hookWaits(adapter, deps.Home, getenv) {
				return
			}
			if binary.replaced() {
				replaced.Store(true)
				return
			}
		}
	}()

	hookWaitClock.Sleep(ctx, hookWaitFirst)
	var kept time.Time
	for ctx.Err() == nil {
		if now := hookWaitClock.Now(); now.Sub(kept) >= hookWaitKeep {
			store.KeepWait(key, holder, session, now)
			kept = now
		}
		var free func()
		if inFront(pid) {
			free, _ = store.HoldAsk(session)
		}
		if free == nil {
			hookWaitClock.Sleep(ctx, hookWaitLook)
			continue
		}
		asked, line := hookWaitClock.Now(), ""
		asking, stop := context.WithCancel(ctx)
		go func() {
			// A CLI behind another job of its shell hears nothing: another one may, meanwhile.
			for (wallClock{}).Sleep(asking, hookWaitLook) {
				if !inFront(pid) {
					stop()
				}
			}
		}()
		quiet := deps
		quiet.Stdout, quiet.Stderr = io.Discard, io.Discard
		waiter := noteWaiter{deps: quiet, path: local.SocketPath(deps.Env), timeout: hookWaitSeconds * time.Second, clock: hookWaitClock}
		waiter.ask = func(ctx context.Context, path string, request local.Request) (local.Response, error) {
			asked = hookWaitClock.Now()
			store.KeepWait(key, holder, session, asked)
			return deps.LocalAsk(ctx, path, request)
		}
		waiter.judge = func(response local.Response) (int, bool, time.Duration) {
			on, known := local.NoteWakes(response)
			if !known || response.NoteList == nil {
				return exitOK, true, 0
			}
			if is := activity.SessionKeyIn(session, response.Session); is != session {
				session = is
				return hookMoved, true, 0
			}
			if !on {
				return exitOK, false, hookWaitOff
			}
			found := activity.NoteMark{Unread: response.NoteList.Unread, NewestAt: noteTime(response.NoteList.NewestAt), KnownAt: asked.UnixMilli()}
			if tell, _ := store.TellByWake(session, found, response.HumanInputAt*1000, hookWaitClock.Now()); !tell {
				return exitOK, false, 0
			}
			line = local.NoteSentence(found.Unread, ownCommand(deps))
			return hookWoke, true, 0
		}
		code, behind := waiter.run(asking), asking.Err() != nil
		stop()
		if gone.Load() {
			// The CLI that was told has ended. Whoever waits on tells the next one.
			store.ForgetTold(session, asked.UnixMilli())
		}
		free()
		if code == hookWoke {
			fmt.Fprintln(deps.Stderr, line)
			return hookWoke
		}
		if code != hookMoved && !behind {
			return exitOK
		}
	}
	if replaced.Load() {
		// ⚠ THE SAME PROCESS GOES ON AS THE NEW BINARY, since the CLI waits for this one: after an
		// update a session would have none until somebody types. An agent from before `again`
		// was known ends at once, as it cannot read it.
		_ = hookWaitExec(deps.Executable, []string{deps.Executable, "hook", adapter, hookWaitWord, hookWaitAgain}, os.Environ())
	}
	return exitOK
}

// hookWaits is whether what starts a waiter is still installed. A CLI goes on with the hooks it
// read when it started, so a waiter it starts after they were taken out ends here too.
func hookWaits(adapter, home string, getenv func(string) string) bool {
	file := hookFileFor(adapter, "", home, getenv)
	if adapter == "opencode" {
		return readOpencode(file.path, ledgerPlace{}).ours
	}
	events, _ := readFolderHooks(file.folder)
	return slices.Contains(events, hookWaitEvent)
}

// watchedFile is a program's file as it was, and as it was at the last look.
type watchedFile struct {
	path      string
	was, last os.FileInfo
}

func watchFile(path string) *watchedFile {
	info, _ := os.Stat(path)
	return &watchedFile{path: path, was: info, last: info}
}

// replaced is whether another program is at the path, the same one at two looks: a file that is
// away or still being written is not it yet.
func (f *watchedFile) replaced() bool {
	now, err := os.Stat(f.path)
	if err != nil || f.was == nil {
		return false
	}
	settled := sameProgram(now, f.last)
	f.last = now
	return settled && !sameProgram(now, f.was) && now.Mode()&0o111 != 0
}

// changed is whether another program is at the path now, be it still on its way there.
func (f *watchedFile) changed() bool {
	now, err := os.Stat(f.path)
	return err == nil && f.was != nil && !sameProgram(now, f.was) && now.Mode()&0o111 != 0
}

func sameProgram(a, b os.FileInfo) bool {
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

// headless is whether the CLI runs one task with no person and no next turn: a waiter there
// would hold the run open, or wake it after its work.
func headless(adapter string, args []string, getenv func(string) string) bool {
	if adapter == "opencode" {
		for _, word := range []string{"run", "serve", "web", "acp"} {
			if len(args) > 1 && slices.Contains(args[1:], word) {
				return true
			}
		}
		return false
	}
	// Measured with 2.1.358: `sdk-cli` under `claude -p`, `cli` with a person.
	return slices.Contains(args, "-p") || slices.Contains(args, "--print") || strings.HasPrefix(getenv("CLAUDE_CODE_ENTRYPOINT"), "sdk")
}
