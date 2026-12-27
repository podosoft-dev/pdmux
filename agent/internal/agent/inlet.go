package agent

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// A person's words from pdmux's chat reach an AI CLI by its own means (AgentDispatch.Inlet), and
// no key is pressed (docs/CONVERSATIONS.md):
//
//   - Claude Code: a mod in the agent's own folder starts a helper beside the session, and
//     submits what the helper prints as the person's prompt.
//   - opencode: the plugin does the same through opencode's own client.
//   - Codex: its queue, over `codex app-server` (inlet_codex.go).
//
// ⚠ ONLY A DISPATCH FROM THE SERVER PUTS A TEXT HERE. A note of another session, the sentence
// that wakes a CLI for its notes and a workflow's prompt have no path to it: they would stand as
// the person's words, which a CLI that asks for no confirmation carries out.
//
// ⚠ HANDED OVER ONLY WHILE THE CLI IS IDLE, and never typed when that fails: until then the
// server holds the text, and the person can take it back.

const (
	// inletAnswerGrace is how much longer an answer may take whose helper is gone: it comes on
	// a connection of its own.
	inletAnswerGrace = 5 * time.Second
	// inletPromptWait is how long the CLI's hook may take to report a prompt it took, so that
	// the prompt is known as the agent's (activity.Observer.OwnPrompt).
	inletPromptWait = 2 * time.Second
)

// inletLine is one helper: it stands beside the AI CLI with process pid, in the terminal key.
type inletLine struct {
	cli, session, key string
	pid               int
	send              func(any) error
	end               context.CancelFunc
	gone              <-chan struct{}
	// helper is the helper's process, born when it started; 0 and "" where that is not known.
	helper int
	born   string
}

// inletGiver carries out a dispatch with Inlet.
type inletGiver func(ctx context.Context, d dispatcher, target dispatchTarget, command protocol.AgentDispatch) (dispatchLook, error)

type inlets struct {
	mu    sync.Mutex
	lines map[*inletLine]bool
	// waits are the prompts whose outcome a dispatch waits for.
	waits  map[string]chan string
	ledger inletLedger
	store  *activity.HookStore
	codex  codexInlets
	// touches is what was typed in each session, by inletSession (inlet_keys.go): since the agent
	// started (since), or since touches was last emptied (forgot).
	touches       map[string]*inletTouch
	since, forgot int64
	// tmuxLook is held for a whole look at the tmux server, and marks (with mu) where it stood.
	tmuxLook sync.Mutex
	marks    tmuxMarks
	watch    tmuxWatch
	// kept is what the file keptPath holds, "" for none, and recalled that it was read. With
	// tmuxLook.
	keptPath string
	kept     tmuxKept
	recalled bool
	// askTmux is the function of that name, viewers the processes of pdmux's own clients of a
	// tmux session, and engineInputs how many inputs of a person a native session's engine last
	// counted.
	askTmux      func(ctx context.Context, mark string) string
	viewers      func(tmuxID string) []int
	engineInputs func(session string) uint64
	// grace is inletAnswerGrace and prompt inletPromptWait; a test shortens them.
	grace, prompt time.Duration
}

func inletSession(session protocol.LocalSession) string {
	return session.Backend + ":" + local.SessionKey(session)
}

// add registers line and gives back the ones it replaces: a CLI that loaded its extension
// again has a new helper, and the old one's reader is gone.
//
// ⚠ A HELPER THAT COMES BACK WHILE A NEWER ONE IS CONNECTED IS GIVEN BACK ITSELF, and not
// registered: the two would replace each other without end.
func (i *inlets) add(line *inletLine) (replaced []*inletLine) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.lines == nil {
		i.lines = map[*inletLine]bool{}
	}
	for old := range i.lines {
		if old.pid == line.pid && old.key == line.key && old.newerHelper(line) {
			return []*inletLine{line}
		}
	}
	for old := range i.lines {
		if old.pid == line.pid && old.key == line.key {
			replaced = append(replaced, old)
			delete(i.lines, old)
		}
	}
	i.lines[line] = true
	return replaced
}

// newerHelper is whether line's helper started after other's. The same process is neither.
func (line *inletLine) newerHelper(other *inletLine) bool {
	if line.born == "" || other.born == "" || line.helper == other.helper {
		return false
	}
	// Seconds or clock ticks, and on macOS the microseconds behind a point.
	whole, part, _ := strings.Cut(line.born, ".")
	otherWhole, otherPart, _ := strings.Cut(other.born, ".")
	number := func(text string) int64 {
		n, _ := strconv.ParseInt(text, 10, 64)
		return n
	}
	return cmp.Or(cmp.Compare(number(whole), number(otherWhole)), cmp.Compare(number(part), number(otherPart)), cmp.Compare(line.helper, other.helper)) > 0
}

func (i *inlets) remove(line *inletLine) {
	i.mu.Lock()
	defer i.mu.Unlock()
	delete(i.lines, line)
}

// open is the helper of the CLI that holds conversation in session now: the terminal's record
// names that conversation and that process. A helper of a CLI that ended, is suspended behind
// another one, or left the conversation (`/clear`, a resume) is not it.
func (i *inlets) open(session, cli, conversation string) *inletLine {
	i.mu.Lock()
	var lines []*inletLine
	for line := range i.lines {
		if line.session == session && line.cli == cli {
			lines = append(lines, line)
		}
	}
	i.mu.Unlock()
	for _, line := range lines {
		if record, ok := i.store.Read(line.key); ok && record.PID == line.pid && record.Adapter == cli && record.Conversation == conversation {
			return line
		}
	}
	return nil
}

func (i *inlets) wait(id string) (outcome <-chan string, done func()) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.waits == nil {
		i.waits = map[string]chan string{}
	}
	answer := make(chan string, 1)
	i.waits[id] = answer
	return answer, func() {
		i.mu.Lock()
		defer i.mu.Unlock()
		if i.waits[id] == answer {
			delete(i.waits, id)
		}
	}
}

// inletTerminal is the hook store's key of the terminal the caller runs in, "" for none; sure is
// false when tmux did not say.
func inletTerminal(ctx context.Context, session protocol.LocalSession, above []int) (key string, sure bool) {
	if session.Backend == "native" {
		return activity.NativeKey(local.SessionKey(session)), true
	}
	panes, sure := activity.ListPanes(ctx, sys.ResolveBinary("tmux", ""))
	for _, pid := range above {
		for _, pane := range panes {
			if pane.PID == pid && !pane.Dead && pane.Session == local.SessionKey(session) {
				return pane.Key(), true
			}
		}
	}
	return "", sure
}

// ancestry is pid and the processes that started it, nearest first.
func ancestry(pid int) []int {
	var out []int
	for len(out) < 128 && pid > 1 && !slices.Contains(out, pid) {
		out = append(out, pid)
		parent, ok := localParentOf(pid)
		if !ok {
			break
		}
		pid = parent
	}
	return out
}

// holdInlet serves one helper until it, its CLI or this agent ends.
//
// ⚠ WHERE IT STANDS IS READ FROM ITS PROCESS, as for every local request (internal/local): it
// is of the session that runs it, and the CLI it names has to be the process that started it. Claude
// Code 2.1.358 and opencode 1.19.6 start it so (measured); what their tools run stands lower.
func (a *Agent) holdInlet(ctx context.Context, peer local.Peer, request local.Request, send func(any) error) {
	hello := request.Inlet
	if hello == nil || hello.CLI != "claude" && hello.CLI != "opencode" || hello.PID <= 1 {
		_ = send(local.Refuse(local.CodeRequestInvalid, "This agent gives no prompts to that program."))
		return
	}
	session, ok, sure := a.localSessions(ctx, peer.PID)
	above := ancestry(peer.PID)
	key := ""
	if ok && len(above) > 1 && above[1] == hello.PID {
		key, sure = inletTerminal(ctx, session, above)
	}
	if key == "" {
		_ = send(noSession(sure, "This process does not run beside an AI CLI in a session of this agent."))
		return
	}
	// After the look: the helper in another agent's session is told so, and goes there.
	if a.dispatchOff || a.activity == nil || a.inlets.store == nil {
		_ = send(local.Refuse(local.CodeRequestInvalid, "This agent gives no prompts to an AI CLI."))
		return
	}
	ctx, end := context.WithCancel(ctx)
	defer end()
	born, _ := activity.Started(peer.PID)
	line := &inletLine{cli: hello.CLI, session: inletSession(session), key: key, pid: hello.PID, send: send, end: end, gone: ctx.Done(), helper: peer.PID, born: born}
	// Before it is registered: the first line a helper reads is the answer to its question.
	if send(local.Response{Code: local.CodeOK}) != nil {
		return
	}
	replaced := a.inlets.add(line)
	for _, old := range replaced {
		_ = old.send(local.Response{Code: local.CodeInletReplaced})
		old.end()
	}
	// ⚠ ONLY THE REFUSED ONE WAS NOT REGISTERED. One that ended meanwhile was, and has to be
	// removed below, or a helper that comes back is refused for it.
	if slices.Contains(replaced, line) {
		return
	}
	a.requestHeartbeat()
	<-ctx.Done()
	a.inlets.remove(line)
	a.requestHeartbeat()
}

// inletTry is the id under which prompt id goes to the CLI this time.
//
// ⚠ ANOTHER ONE FOR EACH TRY: the CLI's side says its answer again until it is heard, and
// `later` to the first try must not settle the second, which the CLI may have taken.
func inletTry(id string) string {
	var random [4]byte
	_, _ = rand.Read(random[:])
	return id + "-" + hex.EncodeToString(random[:])
}

// inletPromptOf is the prompt that a try is of.
func inletPromptOf(try string) string {
	return try[:max(0, strings.LastIndexByte(try, '-'))]
}

// settleInlet takes the CLI's word on a prompt it was given, from a process of the session the
// prompt went to.
func (a *Agent) settleInlet(ctx context.Context, peer local.Peer, said *local.Inlet) local.Response {
	if said == nil || said.ID == "" {
		return local.Refuse(local.CodeRequestInvalid, "The answer names no prompt.")
	}
	id := inletPromptOf(said.ID)
	given, ok, err := a.inlets.ledger.get(id)
	session, inside, sure := a.localSessions(ctx, peer.PID)
	if err != nil || !ok || !inside || given.Session != inletSession(session) {
		// Only the agent that gave the prompt has to look.
		return noSession(sure || err != nil || !ok, "No such prompt went to this session.")
	}
	if given.Try != said.ID {
		return local.Refuse(local.CodeRequestInvalid, "The answer is to an earlier try.")
	}
	switch said.Outcome {
	case local.InletTaken:
		err = a.inlets.ledger.settle(id, true)
	case local.InletLater, local.InletGone:
		err = a.inlets.ledger.settle(id, false)
	case local.InletUnsure:
	default:
		return local.Refuse(local.CodeRequestInvalid, "The answer is not one the agent knows.")
	}
	if err != nil {
		a.logger.Warn("Could not record what became of a prompt", log.F("error", err))
	}
	a.inlets.mu.Lock()
	answer := a.inlets.waits[id]
	delete(a.inlets.waits, id)
	a.inlets.mu.Unlock()
	if answer != nil {
		answer <- said.Outcome
	} else if said.Outcome == local.InletTaken {
		// Nobody waits any more, and the prompt went in just now: still the agent's.
		a.activity.OwnPrompt(given.Key)()
	}
	return local.Response{Code: local.CodeOK}
}

// takesPrompts is whether the AI CLI seen in the session backend:id can be given a person's
// words by its own means now. look is a look at the tmux server (lookTmux).
func (a *Agent) takesPrompts(ctx context.Context, session string, seen *protocol.MuxActivity, look func() tmuxSight) bool {
	if a.dispatchOff || a.inlets.store == nil || seen == nil || seen.Profile == nil {
		return false
	}
	if seen.Conversation == nil {
		if *seen.Profile == "codex" || *seen.Profile == "opencode" {
			// Followed from its start, so that its first prompt already proves something.
			a.inlets.untouched(session, "", look, seen, activity.HookRecord{})
		}
		return false
	}
	if a.inlets.ledger.ready() != nil {
		return false
	}
	switch *seen.Profile {
	case "claude":
		return a.inlets.open(session, "claude", seen.Conversation.ID) != nil
	case "opencode":
		line := a.inlets.open(session, "opencode", seen.Conversation.ID)
		return line != nil && a.inlets.shows(session, line.key, look, seen)
	case "codex":
		way, ok := a.inlets.codex.ready(ctx, session, seen.Conversation.ID)
		return ok && a.inlets.shows(session, way.key, look, seen)
	}
	return false
}

func (i *inlets) shows(session, key string, look func() tmuxSight, seen *protocol.MuxActivity) bool {
	record, ok := i.store.Read(key)
	return ok && i.untouched(session, key, look, seen, record)
}

// markInlet says in what was seen of a session whether its CLI takes prompts; absent for no.
func (a *Agent) markInlet(ctx context.Context, session string, seen *protocol.MuxActivity, look func() tmuxSight) {
	if a.takesPrompts(ctx, session, seen, look) {
		seen.TakesPrompts = new(true)
	}
}

// tmuxOnce is one look at the tmux server, taken when it is first needed.
func (a *Agent) tmuxOnce(ctx context.Context) func() tmuxSight {
	return sync.OnceValue(func() tmuxSight { return a.inlets.lookTmux(ctx) })
}

// markInlets is read, with markInlet for every session.
func (a *Agent) markInlets(read func(context.Context) collect.SessionReading) func(context.Context) collect.SessionReading {
	return func(ctx context.Context) collect.SessionReading {
		reading, look := read(ctx), a.tmuxOnce(ctx)
		for _, session := range reading.Sessions {
			if session.SessionID != nil {
				a.markInlet(ctx, "native:"+*session.SessionID, session.Activity, look)
			} else if session.TmuxID != nil {
				a.markInlet(ctx, "tmux:"+*session.TmuxID, session.Activity, look)
			}
		}
		return reading
	}
}

// inletRefusal is err, from before anything was handed over, as a code that says so.
//
// ⚠ OTHER CODES ARE READ AS "SOMETHING MAY HAVE GONE IN" where they come from typing
// (halfSaid), and the text would then never be sent again.
func inletRefusal(err error) error {
	code, message := codeOf(err)
	switch code {
	case "CONVERSATION_CHANGED", "SEND_EMPTY", "SEND_TOO_LONG", "INLET_LATER", "INLET_GONE", "INLET_UNSURE":
		return err
	case "DISPATCH_TIMEOUT", "TMUX_PANE_IN_MODE":
		return refuse("INLET_LATER", "%s (%s); nothing was handed over", message, code)
	}
	return refuse("INLET_GONE", "%s (%s); nothing was handed over", message, code)
}

func inletUnsure() error {
	return refuse("INLET_UNSURE", "The text was handed over, and the CLI did not say what became of it")
}

// giveInlet carries out a dispatch with Inlet: once for its commandId, whatever happened to an
// earlier try of it.
func (a *Agent) giveInlet(ctx context.Context, d dispatcher, target dispatchTarget, command protocol.AgentDispatch) (dispatchLook, error) {
	if command.Action != "send" || !command.Submit || strings.TrimSpace(command.Text) == "" {
		return dispatchLook{}, refuse("SEND_EMPTY", "Only a text to submit can be handed to the CLI")
	}
	if len(command.Text) > protocol.DispatchTextMax {
		return dispatchLook{}, refuse("SEND_TOO_LONG", "The text is longer than %d bytes", protocol.DispatchTextMax)
	}
	if a.inlets.store == nil {
		return dispatchLook{}, refuse("INLET_GONE", "This agent reads no hooks; nothing was handed over")
	}
	answer, done := a.inlets.wait(command.CommandID)
	defer done()
	a.inlets.codex.settleLeft(ctx, command.CommandID)
	given, went, err := a.inlets.ledger.get(command.CommandID)
	if err != nil {
		return dispatchLook{}, refuse("INLET_LATER", "The agent could not read which prompts it handed over; nothing was handed over")
	}
	if went {
		outcome := local.InletTaken
		if !given.Taken {
			// The answer to the earlier try may still be on its way.
			outcome = a.inletOutcome(ctx, answer, nil)
		}
		return dispatchLook{}, inletResult(outcome)
	}
	seen, err := target.look(ctx)
	if err != nil {
		return seen, inletRefusal(err)
	}
	if t, ok := target.(conversationTarget); ok {
		if err := t.check(seen); err != nil {
			return seen, err
		}
	}
	switch seen.state() {
	case activity.StateIdle, activity.StateDraft:
	case activity.StateBusy, activity.StateWaiting:
		return seen, refuse("INLET_LATER", "The CLI is %s; nothing was handed over", seen.state())
	default:
		return seen, refuse("INLET_GONE", "No AI CLI is in front; nothing was handed over")
	}
	// The one this terminal's record is of has to be the one in front.
	record, ok := a.inlets.store.Read(seen.key)
	if !ok || !slices.Contains(seen.front, record.PID) || record.Conversation == "" || record.Adapter != seen.profile() {
		return seen, refuse("INLET_GONE", "The CLI in front is not the one whose hooks named its conversation; nothing was handed over")
	}
	give, err := a.inletWay(ctx, dispatchKey(command), seen, record, command)
	if err != nil {
		return seen, err
	}
	try := inletTry(command.CommandID)
	// Anew: an answer to an earlier try is not one to this.
	answer, done = a.inlets.wait(command.CommandID)
	defer done()
	if err := a.inlets.ledger.hand(command.CommandID, try, dispatchKey(command), seen.key); err != nil {
		return seen, refuse("INLET_LATER", "The agent could not record the prompt (%s); nothing was handed over", truncate(err.Error(), 200))
	}
	// From here to the CLI's answer, a prompt its hooks report is this one.
	own := d.ownPrompt(seen)
	defer own()
	d.marked(seen, seen.profile())
	d.observer.NoteSent(seen.key, command.Text)
	outcome := give(try, answer)
	if outcome != local.InletUnsure {
		if err := a.inlets.ledger.settle(command.CommandID, outcome == local.InletTaken); err != nil {
			a.logger.Warn("Could not record what became of a prompt", log.F("error", err))
		}
	}
	if outcome == local.InletTaken {
		// opencode reports no time of a prompt to wait for.
		if seen.profile() != "opencode" {
			a.inletReported(ctx, d, seen.key, record.PromptAt)
		}
		if now, err := target.look(ctx); err == nil {
			seen = now
		}
	}
	return seen, inletResult(outcome)
}

func inletResult(outcome string) error {
	switch outcome {
	case local.InletTaken:
		return nil
	case local.InletLater:
		return refuse("INLET_LATER", "The CLI takes no prompt now; nothing was handed over")
	case local.InletGone:
		return refuse("INLET_GONE", "The CLI left that conversation or takes no prompt this way; nothing was handed over")
	}
	return inletUnsure()
}

// inletWay is how the CLI seen is given the text, or why it cannot be.
func (a *Agent) inletWay(ctx context.Context, session string, seen dispatchLook, record activity.HookRecord, command protocol.AgentDispatch) (func(try string, answer <-chan string) string, error) {
	gone := refuse("INLET_GONE", "The CLI has no way in open; nothing was handed over")
	if seen.profile() != "claude" && !a.inlets.untouched(session, seen.key, a.tmuxOnce(ctx), seen.activity, record) {
		return nil, refuse("INLET_GONE", "The terminal may show another conversation than the CLI last named; nothing was handed over")
	}
	switch seen.profile() {
	case "claude", "opencode":
		if seen.profile() == "claude" && strings.HasPrefix(strings.TrimSpace(command.Text), "/") {
			// Claude Code refuses it: as a prompt it would run a command.
			return nil, refuse("INLET_GONE", "Claude Code takes no text that starts with / this way; nothing was handed over")
		}
		line := a.inlets.open(session, seen.profile(), record.Conversation)
		if line == nil || line.key != seen.key {
			return nil, gone
		}
		return func(try string, answer <-chan string) string {
			if line.send(local.InletPrompt{ID: try, Conversation: record.Conversation, Text: command.Text}) != nil {
				// The line did not go out whole, and half a line is no prompt.
				return local.InletGone
			}
			return a.inletOutcome(ctx, answer, line.gone)
		}, nil
	case "codex":
		way, ok := a.inlets.codex.ready(ctx, session, record.Conversation)
		if !ok {
			return nil, gone
		}
		if ended := seen.activity.Ended; ended != nil && *ended == activity.EndedInterrupt {
			// Codex holds its queue after a turn the person stopped (0.180.0).
			return nil, refuse("INLET_LATER", "The person stopped the last turn; nothing was handed over")
		}
		return func(string, <-chan string) string {
			return a.inlets.codex.give(ctx, way, command.CommandID, command.Text, func() bool {
				now, ok := a.inlets.store.Read(seen.key)
				return ok && now.PID == record.PID && now.Conversation == record.Conversation &&
					a.inlets.untouched(session, seen.key, a.tmuxOnce(ctx), seen.activity, now)
			})
		}, nil
	}
	return nil, gone
}

// inletOutcome waits for the CLI's word on a prompt. gone is the end of its helper, after
// which the word has a little longer to come; nil is a helper that is not known.
func (a *Agent) inletOutcome(ctx context.Context, answer <-chan string, gone <-chan struct{}) string {
	var grace <-chan time.Time
	if gone == nil {
		grace = time.After(a.inlets.grace)
	}
	for {
		select {
		case outcome := <-answer:
			return outcome
		case <-gone:
			gone, grace = nil, time.After(a.inlets.grace)
		case <-grace:
			return local.InletUnsure
		case <-ctx.Done():
			return local.InletUnsure
		}
	}
}

// inletReported waits a moment for the hook that reports the prompt, while it is still known
// as the agent's: Codex's comes after its queue gave the prompt up.
func (a *Agent) inletReported(ctx context.Context, d dispatcher, key string, before int64) {
	deadline := time.Now().Add(a.inlets.prompt)
	for time.Now().Before(deadline) {
		if record, ok := a.inlets.store.Read(key); !ok || record.PromptAt != before {
			return
		}
		if d.wait(ctx, 50*time.Millisecond) != nil {
			return
		}
	}
}
