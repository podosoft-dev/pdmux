package agent

import (
	"cmp"
	"context"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/check"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

// checkSlots bounds how many session checks run at once; each holds a few git
// calls at most.
const checkSlots = 2

// runNoteDir is the state folder's subfolder of run notes.
const runNoteDir = "run-notes"

// checkTmuxTimeout bounds the one tmux call a check makes.
const checkTmuxTimeout = 2 * time.Second

// checkTerminal is the terminal a check reads: its tool record's key and its
// working folder ("" when unknown).
type checkTerminal struct {
	key, folder string
}

// sessionChecker answers session checks. Every dependency is a field so a spec
// can run it against a private tmux server and a record directory of its own.
type sessionChecker struct {
	records activity.ToolRecord
	native  *nativeSession.Client
	// tmux runs one tmux command.
	tmux func(ctx context.Context, args ...string) sys.Result
	// newGit measures git in a folder; nil uses check.NewGit.
	newGit func(dir string) *check.Git
	// notes are the run notes scope "run" rules compare with.
	notes check.NoteStore
	now   func() time.Time
}

// paneFormat names what a check reads of each pane of a tmux session.
const paneFormat = "#{session_id}\t#{pane_id}\t#{pane_active}\t#{window_active}\t#{socket_path}\t#{pane_current_path}\t#{pid}"

// tmuxTerminals are the panes of the tmux session id, active one first.
func (c sessionChecker) tmuxTerminals(ctx context.Context, id string) ([]checkTerminal, error) {
	if c.tmux == nil || !tmuxSessionID.MatchString(id) {
		return nil, errNoSession
	}
	// ⚠ THE TARGET IS THE VALIDATED ID, never a name (see PathResolver.tmuxBase).
	result := c.tmux(ctx, "list-panes", "-s", "-t", id, "-F", paneFormat)
	if err := unanswered(ctx, result); err != nil && !result.NotFound {
		return nil, err
	}
	if result.Code != 0 {
		return nil, errNoSession
	}
	var panes []checkTerminal
	for _, line := range strings.Split(strings.TrimRight(result.Stdout, "\r\n"), "\n") {
		fields := strings.Split(line, "\t")
		if len(fields) < 7 || fields[0] != id {
			continue
		}
		server, _ := strconv.Atoi(fields[6])
		pane := checkTerminal{key: activity.TmuxKey(fields[4], activity.ServerIdentity(server), fields[1])}
		if filepath.IsAbs(fields[5]) {
			pane.folder = fields[5]
		}
		if fields[2] == "1" && fields[3] == "1" {
			panes = append([]checkTerminal{pane}, panes...)
		} else {
			panes = append(panes, pane)
		}
	}
	if len(panes) == 0 {
		return nil, errNoSession
	}
	return panes, nil
}

// errNoSession is the error of terminal for a session this host does not have.
var errNoSession = refuse("SESSION_NOT_FOUND", "The session is not on this host")

// terminal is the terminal a check reads: for tmux, the pane whose record holds
// the prompt counted from (a person may have moved to another pane since), else
// the active pane.
func (c sessionChecker) terminal(ctx context.Context, command protocol.SessionCheck) (checkTerminal, error) {
	switch {
	case command.Backend == "native" && command.SessionID != nil:
		id := strings.ToLower(*command.SessionID)
		if !nativeSessionID.MatchString(id) || c.native == nil {
			return checkTerminal{}, errNoSession
		}
		info, err := c.native.Find(ctx, id)
		if err = unheard(ctx, err); err != nil {
			if code, _ := codeOf(err); code == "SESSION_NOT_FOUND" || code == "SESSION_ENGINE_NOT_RUNNING" {
				return checkTerminal{}, errNoSession
			}
			return checkTerminal{}, err
		}
		return checkTerminal{key: activity.NativeKey(id), folder: PathResolver{Home: term.HomeDir(), Native: c.native}.nativeDir(ctx, info)}, nil
	case command.Backend == "tmux" && command.TmuxID != nil:
		panes, err := c.tmuxTerminals(ctx, *command.TmuxID)
		if err != nil {
			return checkTerminal{}, err
		}
		if command.Since != nil {
			for _, pane := range panes {
				lines, err := c.records.Read(pane.key, c.now())
				if err != nil {
					continue
				}
				if _, _, found := check.Since(lines, *command.Since); found {
					return pane, nil
				}
			}
		}
		return panes[0], nil
	}
	return checkTerminal{}, errNoSession
}

// run answers one check.
func (c sessionChecker) run(ctx context.Context, command protocol.SessionCheck) protocol.SessionCheckResult {
	result := protocol.NewSessionCheckResult()
	result.CommandID = command.CommandID
	if len(command.Rules) == 0 || len(command.Rules) > protocol.SessionCheckLimitsRules {
		result.Code, result.Message = "CHECK_INVALID", "The check has no rules, or more than the contract allows"
		return result
	}
	timeout := time.Duration(command.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	terminal, err := c.terminal(ctx, command)
	if err != nil {
		// ⚠ A HOST THAT DID NOT ANSWER IS BUSY, NOT ONE WITHOUT THE SESSION. The server asks a busy
		// one again, and a check only reads (dispatch_deadline.go).
		if result.Code, result.Message = codeOf(err); result.Code != "SESSION_NOT_FOUND" {
			result.Code, result.Message = "AGENT_BUSY", cmp.Or(result.Message, "The session engine did not answer")
		}
		return result
	}
	session := check.Session{}
	session.Record.Lines, session.Record.Err = c.records.Read(terminal.key, c.now())
	if runtime.GOOS == "windows" {
		session.Record.Err = activity.ErrRecordUnreadable
	}
	if terminal.folder != "" {
		if c.newGit != nil {
			session.Git = c.newGit(terminal.folder)
		} else {
			session.Git = check.NewGit(terminal.folder)
		}
	}
	session.Run = c.runNote(command)
	since := ""
	if command.Since != nil {
		since = *command.Since
	}
	result.Code = "ok"
	result.Verdicts = check.Evaluate(ctx, session, since, command.Rules)
	return result
}

// runNote is the note the check's scope "run" rules compare with, read only
// when one of them asks.
func (c sessionChecker) runNote(command protocol.SessionCheck) check.RunNote {
	asked := false
	for _, rule := range command.Rules {
		asked = asked || rule.Scope != nil && *rule.Scope == check.ScopeRun
	}
	if !asked {
		return check.RunNote{}
	}
	run := check.RunNote{Backend: command.Backend, Session: deref(command.TmuxID), Err: check.ErrNoteUnreadable}
	if command.Backend == "native" {
		run.Session = strings.ToLower(deref(command.SessionID))
	}
	run.Others = func(made map[string]int64) map[string]*check.Note {
		return c.notes.Firsts(run.Backend, run.Session, made)
	}
	if command.StartNote != nil {
		run.Note, run.Err = c.notes.Read(*command.StartNote)
	}
	return run
}

// handleSessionCheck answers one sessionCheck frame, whatever happens: the
// caller waits on commandId.
func (a *Agent) handleSessionCheck(ctx context.Context, command protocol.SessionCheck) {
	if !a.client.Connected() {
		return
	}
	var result protocol.SessionCheckResult
	select {
	case a.checkSlots <- struct{}{}:
		result = a.checker().run(ctx, command)
		<-a.checkSlots
	default:
		result = protocol.NewSessionCheckResult()
		result.CommandID = command.CommandID
		result.Code, result.Message = "AGENT_BUSY", "The agent is already running the maximum number of checks"
	}
	passed := 0
	for _, verdict := range result.Verdicts {
		if verdict.Passed {
			passed++
		}
	}
	// Counts only: the rules and the record stay on this host.
	a.logger.Info("Ran session check",
		log.F("backend", command.Backend),
		log.F("code", result.Code),
		log.F("rules", len(command.Rules)),
		log.F("passed", passed))
	a.client.Send(&protocol.SessionCheckResultFrame{Result: result})
}

func (a *Agent) checker() sessionChecker {
	checker := sessionChecker{native: a.nativeClient, notes: a.notes, now: time.Now, tmux: func(ctx context.Context, args ...string) sys.Result {
		return sys.Run(ctx, sys.ResolveBinary("tmux", ""), sys.TmuxUTF8(args...), sys.Options{TimeoutMs: int(checkTmuxTimeout / time.Millisecond)})
	}}
	if a.activity != nil {
		checker.records = activity.ToolRecord{Dir: a.activity.HookDir()}
	}
	return checker
}
