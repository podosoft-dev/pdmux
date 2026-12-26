package agent

import (
	"context"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// A hook hands over a message of a conversation (local.OpConversationReport) and ends. The agent
// finds the session and asks the server.
//
// ⚠ THE HOOK CANNOT WAIT FOR THAT. The CLI waits for its hook, so a hook has under a second, and
// finding a session can take longer: a tmux server was measured to stop for 0.7 to 1.1 seconds now
// and then. More than half of the answers were missing from the record on a host with nine
// sessions.
//
// ⚠ THE TEXT IS IN THIS PROCESS'S MEMORY AND NOWHERE ELSE, for handoverLife at most: never in a
// file, a log or a command line. An agent that stops drops it. And it leaves the host only after
// the server has said, to a question without the text, that a chat keeps this conversation.

const (
	// handoverLife is how long a message is tried for, from when it was handed over. The server
	// matches a prompt it delivered with a report that comes up to 30 seconds late
	// (REPORT_WINDOW_MS), and takes the same words after that for a new prompt.
	handoverLife = 20 * time.Second
	// handoverAsk is how long one question waits for the server. Shorter than localAnswerWait, so
	// that a lost answer to it never marks the server as one that does not know local requests.
	handoverAsk = 4 * time.Second
	// handoverPause is the wait before the second try; it doubles up to handoverPauseMax.
	handoverPause, handoverPauseMax = 250 * time.Millisecond, 4 * time.Second
	// What is held at once, for all sessions. The longest message has 65,536 UTF-16 units, at most
	// 192 KiB.
	handoverCount, handoverBytes = 256, 8 << 20
	// handoverTell is how often at most the log says that messages were dropped.
	handoverTell = time.Minute
)

// handoverAgain are the refusals that can pass within handoverLife. Every other answer is the
// last word.
var handoverAgain = map[string]bool{
	local.CodeNotConnected: true, local.CodeTimeout: true, local.CodeServerUnsupported: true,
	"LOCAL_RATE_LIMITED": true, "LOCAL_FAILED": true,
}

// handedProcess is a process and when it started: a number alone can be another process later.
type handedProcess struct {
	pid  int
	born string
	// unread: when it started could not be read, which does not make it another process.
	unread bool
	// tmux: it is, or may be, one of tmux's own (isTmux). engine: this agent or a session engine
	// (isEngine), below which a native session can run that no list named.
	tmux, engine bool
}

// callerOf reads pid and the processes that started it, nearest first.
func callerOf(pid int) []handedProcess {
	var caller []handedProcess
	for _, pid := range ancestry(pid) {
		born, err := activity.Started(pid)
		unread := err != nil
		caller = append(caller, handedProcess{pid: pid, born: born, unread: unread, tmux: unread || isTmux(pid), engine: unread || isEngine(pid)})
	}
	return caller
}

// handedText is one message.
type handedText struct {
	// caller is the hook and the processes that started it, nearest first.
	caller []handedProcess
	// named is the session the hook says it runs in, "" when it says none.
	named   string
	event   protocol.LocalConversation
	until   time.Time
	session protocol.LocalSession
}

// handover holds the messages under way.
type handover struct {
	life, ask, pause, quiet time.Duration
	logger                  *log.Logger
	// find looks for the sessions of several callers at once. ok is false where it could not be
	// told whether there is one.
	find func(ctx context.Context, texts []*handedText) (sessions []*protocol.LocalSession, ok []bool)

	mu sync.Mutex
	// ctx is the run they belong to; nil before and after it.
	ctx  context.Context
	work sync.WaitGroup
	// fresh are the ones whose session is not known yet, and finding is that somebody looks.
	fresh   []*handedText
	finding bool
	// lanes are the ones of each session, the oldest first. A lane that is there has a worker.
	lanes        map[string][]*handedText
	count, bytes int
	lost         int
	telling      *time.Timer
}

func (h *handover) settle(logger *log.Logger) {
	h.life, h.ask, h.pause, h.quiet = handoverLife, handoverAsk, handoverPause, handoverTell
	h.logger, h.lanes = logger, map[string][]*handedText{}
}

func (h *handover) begin(ctx context.Context) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.ctx = ctx
}

// end drops what is left, once the run is over.
func (h *handover) end() {
	h.mu.Lock()
	h.ctx = nil
	if h.telling != nil {
		h.telling.Stop()
	}
	h.mu.Unlock()
	h.work.Wait()
	h.mu.Lock()
	defer h.mu.Unlock()
	h.fresh, h.lanes, h.count, h.bytes = nil, map[string][]*handedText{}, 0, 0
}

// drop counts messages that ran out of time or room.
func (h *handover) drop(n int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.lost += n
	h.tell()
}

// tell logs how many, and nothing about them. The caller holds mu.
func (h *handover) tell() {
	if h.lost == 0 || h.telling != nil {
		return
	}
	h.logger.Warn("Chat messages were not recorded: no answer in time, or too many at once", log.F("count", h.lost))
	h.lost = 0
	h.telling = time.AfterFunc(h.quiet, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.telling = nil
		if h.ctx != nil {
			h.tell()
		}
	})
}

// done gives back the room of a message.
func (h *handover) done(text *handedText) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.count--
	h.bytes -= len(*text.event.Text)
}

// takeConversation takes a message from a hook, and is answered before anything is asked.
//
// ⚠ ONLY WHAT CANNOT WAIT IS DONE HERE: the hook's process is gone a moment after the answer, so
// its parents are read now. No tmux, no session engine, no server.
func (a *Agent) takeConversation(peer local.Peer, request local.Request) local.Response {
	invalid := local.Refuse(local.CodeRequestInvalid, "Not a message of a conversation.")
	c := request.Conversation
	if c == nil || c.ID != nil || c.Text == nil || c.ConversationID == nil || request.Reminder != "" {
		return invalid
	}
	text := &handedText{named: request.Session, event: *c, until: time.Now().Add(a.handed.life)}
	// The contract's own bounds, with any session in the frame.
	id, err := newLocalRequestID()
	if err != nil {
		return invalid
	}
	frame := &protocol.LocalFrame{Local: protocol.AgentLocalRequest{
		RequestID: id, Op: "conversationAppend", Session: protocol.LocalSession{Backend: "tmux", TmuxID: new("$0")}, Conversation: &text.event,
	}}
	if _, err := protocol.EncodeUpstream(frame); err != nil {
		return invalid
	}
	if text.caller = callerOf(peer.PID); len(text.caller) == 0 {
		return local.Refuse(local.CodeNotInSession, "This process does not run in a session of this agent.")
	}
	size := len(*c.Text)
	h := &a.handed
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ctx == nil || h.ctx.Err() != nil {
		return local.Refuse(local.CodeNotConnected, "The agent is stopping.")
	}
	if h.count >= handoverCount || h.bytes+size > handoverBytes {
		h.lost++
		h.tell()
		return local.Refuse(local.CodeBusy, "The agent holds as many messages as it can.")
	}
	h.count++
	h.bytes += size
	h.fresh = append(h.fresh, text)
	if !h.finding {
		h.finding = true
		ctx := h.ctx
		h.work.Go(func() { a.findHanded(ctx) })
	}
	return local.Response{Code: local.CodeOK}
}

// findHanded puts the messages into the lanes of their sessions, in the order they came. One
// look serves all that wait for it.
func (a *Agent) findHanded(ctx context.Context) {
	h := &a.handed
	for {
		h.mu.Lock()
		texts := h.fresh
		h.fresh = nil
		if len(texts) == 0 || ctx.Err() != nil {
			h.finding = false
			h.mu.Unlock()
			return
		}
		h.mu.Unlock()
		sessions, sure := h.find(ctx, texts)
		var again []*handedText
		late := 0
		for i, text := range texts {
			switch found := sessions[i]; {
			case !time.Now().Before(text.until):
				late++
				h.done(text)
			case found != nil && (text.named == "" || text.named == local.SessionKey(*found)):
				text.session = *found
				a.enqueueHanded(ctx, text)
			case found == nil && !sure[i]:
				again = append(again, text)
			default:
				// Not counted: a CLI that runs outside pdmux reports too, and each of its messages
				// ends here.
				h.done(text)
			}
		}
		if late > 0 {
			h.drop(late)
		}
		if len(again) == 0 {
			continue
		}
		h.mu.Lock()
		// Before the ones that came meanwhile.
		h.fresh = append(again, h.fresh...)
		h.mu.Unlock()
		select {
		case <-ctx.Done():
		case <-time.After(h.pause):
		}
	}
}

func (a *Agent) enqueueHanded(ctx context.Context, text *handedText) {
	h := &a.handed
	key := text.session.Backend + ":" + local.SessionKey(text.session)
	h.mu.Lock()
	defer h.mu.Unlock()
	lane, working := h.lanes[key]
	h.lanes[key] = append(lane, text)
	if !working {
		h.work.Go(func() { a.recordLane(ctx, key) })
	}
}

// recordLane brings the messages of one session to the server, one after the other: a prompt is
// recorded before the answer to it. A session that is stuck holds up no other.
func (a *Agent) recordLane(ctx context.Context, key string) {
	h := &a.handed
	for {
		h.mu.Lock()
		lane := h.lanes[key]
		if len(lane) == 0 || ctx.Err() != nil {
			delete(h.lanes, key)
			h.mu.Unlock()
			return
		}
		text := lane[0]
		lane[0] = nil
		h.lanes[key] = lane[1:]
		h.mu.Unlock()
		if !a.recordHanded(ctx, text) && ctx.Err() == nil {
			h.drop(1)
		}
		h.done(text)
	}
}

// recordHanded tries until the server has said its last word; false when time ran out first.
func (a *Agent) recordHanded(ctx context.Context, text *handedText) bool {
	ctx, cancel := context.WithDeadline(ctx, text.until)
	defer cancel()
	for pause := a.handed.pause; ctx.Err() == nil; pause = min(2*pause, handoverPauseMax) {
		if a.tryHanded(ctx, text) {
			return true
		}
		select {
		case <-ctx.Done():
		case <-time.After(pause):
		}
	}
	return false
}

// tryHanded asks whether a chat keeps this conversation and, if so, sends the message; false
// when another try can end differently.
//
// ⚠ EVERY TRY BEGINS WITH THE QUESTION, AND THE EVENT KEEPS ITS ID. The server grants one append
// for each question, forgets the grants when it restarts, and grants none for an event it has:
// a try whose answer was lost is not recorded a second time.
func (a *Agent) tryHanded(ctx context.Context, text *handedText) bool {
	probe := text.event
	// Never the hook's word: the session that was found says when it began.
	probe.Text, probe.CreatedAt = nil, &text.session.CreatedAt
	conn, _ := a.localWaits.current()
	granted := a.askHanded(ctx, "conversationProbe", probe, text.session)
	if granted.Code != local.CodeOK || granted.Conversation == nil || granted.Conversation.ID == "" {
		return !handoverAgain[granted.Code]
	}
	// Granted on that connection only.
	if now, _ := a.localWaits.current(); now != conn {
		return false
	}
	message := probe
	message.ID, message.Text = &granted.Conversation.ID, text.event.Text
	kept := a.askHanded(ctx, "conversationAppend", message, text.session)
	if now, _ := a.localWaits.current(); kept.Code != local.CodeOK && now != conn {
		return false
	}
	return !handoverAgain[kept.Code]
}

func (a *Agent) askHanded(ctx context.Context, op string, event protocol.LocalConversation, session protocol.LocalSession) local.Response {
	ctx, cancel := context.WithTimeout(ctx, a.handed.ask)
	defer cancel()
	return a.askServer(ctx, local.Request{Op: op, Conversation: &event}, session)
}

// findCallers is the real lookup: the sessions are listed once, for all of them.
func (a *Agent) findCallers(ctx context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
	var natives nativeLister
	if a.nativeClient != nil {
		natives = a.nativeClient
	}
	return lookupCallers(ctx, natives, texts)
}

func lookupCallers(ctx context.Context, natives nativeLister, texts []*handedText) ([]*protocol.LocalSession, []bool) {
	listed := listNatives(ctx, natives)
	if slices.ContainsFunc(texts, func(text *handedText) bool {
		return !listed.inNative(text.caller[0].pid, parentsIn(text.caller), func(pid int) bool {
			return slices.ContainsFunc(text.caller, func(p handedProcess) bool { return p.pid == pid && p.tmux })
		})
	}) {
		listed.askTmux(ctx)
	}
	found, sure := make([]*protocol.LocalSession, len(texts)), make([]bool, len(texts))
	for i, text := range texts {
		found[i], sure[i] = listed.of(text.caller)
	}
	return found, sure
}

// localListing is what starts a session on this host now, and whether tmux and the session
// engines each gave an answer.
type localListing struct {
	local.Sessions
	created       map[string]int64
	tmux, natives bool
}

// listNatives lists the native sessions alone.
func listNatives(ctx context.Context, natives nativeLister) localListing {
	listed := localListing{Sessions: local.Sessions{TmuxPanes: map[int]string{}, Natives: map[int]string{}}, created: map[string]int64{}, natives: natives == nil}
	if natives != nil {
		reply, err := natives.Request(ctx, nativeSession.Request{Action: "list"})
		listed.natives = !reply.Partial && (err == nil || err.Error() == "SESSION_ENGINE_NOT_RUNNING")
		if err == nil {
			for _, info := range reply.Sessions {
				if info.PID != nil {
					listed.Natives[*info.PID] = info.ID
					listed.created[info.ID] = info.CreatedAt
				}
			}
		}
	}
	return listed
}

// askTmux adds the panes of the tmux server.
func (l *localListing) askTmux(ctx context.Context) {
	panes, result := activity.AskPanes(ctx, sys.ResolveBinary("tmux", ""))
	l.tmux = result.Code == 0 || result.NotFound || sys.NoTmuxServer(result)
	for _, pane := range panes {
		if !pane.Dead {
			l.TmuxPanes[pane.PID] = pane.Session
			l.created[pane.Session] = pane.CreatedAt
		}
	}
}

// isTmux is whether pid is tmux itself: "tmux: server" on Linux, "tmux" on macOS.
func isTmux(pid int) bool { return strings.Contains(activity.CommOf(pid), "tmux") }

// isEngine is whether pid is this agent or a session engine: `<agent> session serve …`, as the agent
// and the command start it.
func isEngine(pid int) bool {
	argv := activity.ArgvOf(pid)
	return pid == os.Getpid() || len(argv) > 2 && argv[1] == "session" && argv[2] == "serve"
}

// inNative is whether pid runs in a native session with no pane nearer to it, so that tmux need
// not be asked: a tmux server can take a second to answer, now and then, and a caller in a native
// session has nothing to learn from it.
//
// ⚠ A PANE CAN BE NEARER. A pane is started by its tmux server, which mostly leaves the process that
// started it, but stays below a native session's shell with `tmux -D`, or where a process there
// adopts what is orphaned. That server is then between the two.
func (l localListing) inNative(pid int, parents local.Parents, tmux func(pid int) bool) bool {
	for range 128 {
		if pid <= 1 || tmux(pid) {
			return false
		}
		if _, ok := l.Natives[pid]; ok {
			return true
		}
		parent, ok := parents(pid)
		if !ok {
			return false
		}
		pid = parent
	}
	return false
}

// parentsIn reads parents out of what was read earlier.
func parentsIn(caller []handedProcess) local.Parents {
	return func(pid int) (int, bool) {
		at := slices.IndexFunc(caller, func(p handedProcess) bool { return p.pid == pid })
		if at < 0 || at+1 >= len(caller) {
			return 0, false
		}
		return caller[at+1].pid, true
	}
}

// of is the session of a caller whose processes were read earlier: the nearest that starts one, as
// for local.Resolve. sure is false when what gave no answer might have named a nearer one, or when
// a process could not be read.
//
// ⚠ ONLY WHAT STANDS IN THE CHAIN CAN HAVE STARTED THE CALLER. An engine that cannot be listed stays
// so for days (a cleaned /tmp takes its socket), and must not keep the panes beside it from their
// chat. An agent can itself run in a pane, above the native sessions it started: there the engine
// is between the two.
//
// ⚠ A PROCESS THAT STARTS A SESSION MUST BE THE ONE THAT WAS READ. The caller's session can have
// ended since, and its number can belong to the shell of another.
func (l localListing) of(caller []handedProcess) (found *protocol.LocalSession, sure bool) {
	alone := func(int) (int, bool) { return 0, false }
	var tmux, engine, unread bool
	for _, process := range caller {
		tmux, engine, unread = tmux || process.tmux, engine || process.engine, unread || process.unread
		session, starts := local.Resolve(process.pid, alone, l.Sessions)
		if !starts {
			continue
		}
		born, err := activity.Started(process.pid)
		if err != nil || process.unread {
			return nil, false
		}
		if born == "" || born != process.born {
			return nil, true
		}
		if session.Backend == "tmux" && engine && !l.natives || session.Backend == "native" && tmux && !l.tmux {
			return nil, false
		}
		session.CreatedAt = l.created[local.SessionKey(session)]
		return &session, true
	}
	return nil, l.tmux && (l.natives || !engine) && !unread
}
