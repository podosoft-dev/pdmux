package agent

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

// The local endpoint's half in the agent: find the caller's session, forward the
// question over the server connection as that session, and wait for the answer.
// The socket, the caller's credentials and the bounds are internal/local's.

// localAnswerWait is how long a request waits for the server. A server older than
// local requests drops the frame as one it does not know and never answers, so this
// is also how long the command takes to say the server does not support it.
const localAnswerWait = 5 * time.Second

// sessionUnknown are the server's codes for "that session is not in the host's last
// heartbeat": a session opened a moment ago, before the beat that lists it. Nothing was
// done when the server says so, so the same question can be asked again.
var sessionUnknown = map[string]bool{"CLAIM_SESSION_NOT_FOUND": true, "NOTE_SESSION_NOT_FOUND": true}

// localWaits pairs each `localResult` with the caller waiting for it, and keeps
// what the server on the current connection has shown about local requests.
//
// ⚠ A SERVER THAT NEVER ANSWERED IS REMEMBERED AS ONE THAT WILL NOT. An older server
// drops the frame without a word, so the first caller waits localAnswerWait to learn
// it; every later caller on the same connection is told at once. A hook that gates
// a push cannot pay five seconds each time. The memory ends with the connection: the
// next one may reach an upgraded server. A server that answered once on this
// connection is never taken for an old one, however slow a later answer is.
type localWaits struct {
	reminders map[string]noteReminder
	mu        sync.Mutex
	waiting   map[string]chan protocol.AgentLocalResult
	grants    map[conversationGrant]time.Time
	// conn counts connections; answered and silent describe the current one.
	conn     uint64
	answered bool
	silent   bool
}

// current is the connection a request leaves on, and whether its server is known
// not to answer.
func (w *localWaits) current() (conn uint64, silent bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.conn, w.silent
}

// noteSilence records that a request sent on conn got no answer in time.
func (w *localWaits) noteSilence(conn uint64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if conn == w.conn && !w.answered {
		w.silent = true
	}
}

func (w *localWaits) add(id string) chan protocol.AgentLocalResult {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.waiting == nil {
		w.waiting = map[string]chan protocol.AgentLocalResult{}
	}
	answer := make(chan protocol.AgentLocalResult, 1)
	w.waiting[id] = answer
	return answer
}

func (w *localWaits) remove(id string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	delete(w.waiting, id)
}

// settle hands a result to its caller; false when nobody waits for it (the wait
// ended, or the server answered a request this agent never sent).
func (w *localWaits) settle(result protocol.AgentLocalResult) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	// Late or not, an answer says this server knows the frame.
	w.answered, w.silent = true, false
	answer, ok := w.waiting[result.RequestID]
	if !ok {
		return false
	}
	delete(w.waiting, result.RequestID)
	answer <- result
	return true
}

// dropAll answers every caller that the connection their question left on is gone:
// the answer can no longer come back on it. What that connection's server showed
// is forgotten with it.
func (w *localWaits) dropAll() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.conn++
	w.grants = nil
	w.reminders = nil
	w.answered, w.silent = false, false
	for id, answer := range w.waiting {
		answer <- protocol.AgentLocalResult{RequestID: id, Code: local.CodeNotConnected, Message: "The connection to the server closed before it answered; ask again."}
		delete(w.waiting, id)
	}
}

// serveLocal runs the endpoint until ctx ends. A platform that cannot name its
// caller, or a socket another agent already serves, leaves this agent without one.
func (a *Agent) serveLocal(ctx context.Context) {
	a.handed.begin(ctx)
	defer a.handed.end()
	server, err := local.Listen(a.localSocket, a.answerLocal, local.Options{Holder: a.holdInlet})
	if errors.Is(err, local.ErrUnsupported) {
		a.logger.Info("No local endpoint: this platform cannot name a local caller")
		return
	}
	if err != nil {
		a.logger.Warn("No local endpoint", log.F("path", a.localSocket), log.F("error", err))
		return
	}
	a.logger.Info("Local endpoint listening", log.F("path", a.localSocket))
	server.Serve(ctx)
}

// answerLocal answers one caller the endpoint has checked is this agent's user.
func (a *Agent) answerLocal(ctx context.Context, peer local.Peer, request local.Request) local.Response {
	if request.Op == local.OpInletAck {
		return a.settleInlet(ctx, peer, request.Inlet)
	}
	if request.Op == local.OpTyped {
		_ = a.inlets.typing(request.Session)(0)
		return local.Response{Code: local.CodeOK}
	}
	if request.Op == local.OpConversationReport {
		return a.takeConversation(peer, request)
	}
	session, ok, sure := a.localSessions(ctx, peer.PID)
	if request.Reminder != "" {
		var looked bool
		session, ok, looked = a.reminderSession(ctx, peer.PID, request, session, ok, activity.Snapshot)
		if !ok {
			return noSession(sure && looked, "This note reminder is no longer available to this process. Ask pdmux for a fresh reminder.")
		}
	}
	if !ok {
		return noSession(sure, "This process does not run in a session of this agent: run it in a tmux session of the agent's tmux server, or in a native session.")
	}
	refuse := func(code, message string) local.Response {
		response := local.Refuse(code, message)
		response.Session = &session
		return response
	}
	if request.Session != "" && request.Session != local.SessionKey(session) {
		return refuse(local.CodeSessionMismatch, fmt.Sprintf("This process runs in session %s, not %s; a session asks only as itself.", local.SessionKey(session), request.Session))
	}
	if request.Conversation == nil && (request.Op == "conversationProbe" || request.Op == "conversationAppend") {
		return refuse(local.CodeRequestInvalid, "Missing conversation.")
	}
	var conn uint64
	if c := request.Conversation; c != nil {
		// Resolve both calls from their peers. Never trust a session timestamp from the hook.
		probe := request.Op == "conversationProbe" && c.ID == nil && c.Text == nil
		appendText := request.Op == "conversationAppend" && c.ID != nil && c.Text != nil
		if (!probe && !appendText) || c.ConversationID == nil || session.CreatedAt <= 0 {
			return refuse(local.CodeRequestInvalid, "The conversation or its session is unknown.")
		}
		c.CreatedAt = &session.CreatedAt
		conn, _ = a.localWaits.current()
		if appendText && !a.localWaits.consume(grantFor(peer, session, c, *c.ID)) {
			return refuse(local.CodeRequestInvalid, "The conversation grant is missing or expired.")
		}
	}
	response := a.askServer(ctx, request, session)
	// ⚠ ONCE, AFTER A FRESH BEAT, AND NEVER AGAIN. A hook in a CLI that starts with
	// its session asks before any heartbeat has listed that session. The beat goes
	// out on the same connection before the second question, and the server stores
	// it before answering that question (`AgentIngestService.handle`). A second
	// "not found" is the answer: the session is gone, or the server disagrees.
	if request.Conversation == nil && sessionUnknown[response.Code] && a.beatNow(ctx) {
		response = a.askServer(ctx, request, session)
	}
	if request.Op == "conversationProbe" && request.Conversation != nil && response.Code == local.CodeOK && response.Conversation != nil {
		a.localWaits.grant(conn, grantFor(peer, session, request.Conversation, response.Conversation.ID))
	}
	if request.Op == "noteList" {
		response.HumanInputAt = a.typed.at(session)
	}
	response.Session = &session
	return response
}

// noSession is the answer to a caller whose session was not found.
//
// ⚠ LOCAL_NOT_IN_SESSION SENDS THE CALLER TO ANOTHER AGENT (cli/local_route.go), so it is said
// only after a look. When the look failed the caller asks again. Not LOCAL_TIMEOUT: after that
// one a note may have been left, and here nothing was done.
func noSession(sure bool, message string) local.Response {
	if !sure {
		return local.Refuse(local.CodeBusy, "The agent could not look for this process's session just now: tmux or the session engine gave no answer. Ask again.")
	}
	return local.Refuse(local.CodeNotInSession, message)
}

// beatNow sends a heartbeat that reads the sessions after this call: one already
// being built may have read them before the caller's session existed. false when
// none went out (no connection, or ctx ended first).
func (a *Agent) beatNow(ctx context.Context) bool {
	for {
		// Not cut short by the caller's deadline: a beat collected half-way would show
		// the host's measurements as missing until the next one.
		if ran, sent := a.beat(context.WithoutCancel(ctx)); ran {
			return sent
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(20 * time.Millisecond):
		}
	}
}

// askServer sends one question as session and waits for its answer.
func (a *Agent) askServer(ctx context.Context, request local.Request, session protocol.LocalSession) local.Response {
	id, err := newLocalRequestID()
	if err != nil {
		return local.Refuse(local.CodeTimeout, "The agent could not name the request.")
	}
	frame := &protocol.LocalFrame{Local: protocol.AgentLocalRequest{
		RequestID: id, Op: request.Op, Session: session,
		ClaimSet: request.ClaimSet, ClaimCheck: request.ClaimCheck, ClaimRelease: request.ClaimRelease,
		GrantCheck: request.GrantCheck,
		NoteList:   request.NoteList, NoteAck: request.NoteAck, NoteSend: request.NoteSend,
		NoteTargets: request.NoteTargets, NoteSent: request.NoteSent, Conversation: request.Conversation,
	}}
	// Checked here, not left to Send: Send drops an invalid frame and says only
	// "not sent", which would read as a lost connection.
	if _, err := protocol.EncodeUpstream(frame); err != nil {
		if request.Conversation != nil {
			return local.Refuse(local.CodeRequestInvalid, "Invalid conversation event.")
		}
		return local.Refuse(local.CodeRequestInvalid, clip("The request is outside the contract's bounds: "+err.Error(), 400))
	}
	// The caller has been told that time ran out. A question sent now would do what it asks
	// with nobody to hear that it did, and the caller leaves its note a second time.
	if ctx.Err() != nil {
		return local.Refuse(local.CodeTimeout, "The agent did not get an answer in time.")
	}
	if !a.client.Connected() {
		return local.Refuse(local.CodeNotConnected, "The agent is not connected to its server right now; ask again once it is.")
	}
	conn, silent := a.localWaits.current()
	if silent {
		return local.Refuse(local.CodeServerUnsupported, "This server does not support it: it did not answer a local request on this connection (it is older than local requests).")
	}
	answer := a.localWaits.add(id)
	defer a.localWaits.remove(id)
	if !a.client.Send(frame) {
		return local.Refuse(local.CodeNotConnected, "The agent could not send the request to its server; ask again.")
	}
	timer := time.NewTimer(a.localAnswerWait)
	defer timer.Stop()
	select {
	case result := <-answer:
		response := local.Refuse(result.Code, result.Message)
		response.ClaimSet, response.ClaimCheck, response.ClaimRelease = result.ClaimSet, result.ClaimCheck, result.ClaimRelease
		response.GrantCheck = result.GrantCheck
		if result.Op == request.Op {
			response.Conversation = result.Conversation
		}
		response.NoteList, response.NoteAck, response.NoteSend = result.NoteList, result.NoteAck, result.NoteSend
		response.NoteTargets, response.NoteSent = result.NoteTargets, result.NoteSent
		return response
	case <-timer.C:
		a.localWaits.noteSilence(conn)
		return local.Refuse(local.CodeServerUnsupported, fmt.Sprintf("The server did not answer in %s: this server does not support it (it is older than local requests), or it is overloaded.", a.localAnswerWait))
	case <-ctx.Done():
		return local.Refuse(local.CodeTimeout, "The agent did not get an answer in time.")
	}
}

// nativeLister is the part of the native session client the lookup reads.
type nativeLister interface {
	Request(ctx context.Context, request nativeSession.Request) (nativeSession.Reply, error)
}

// findLocalSession is the real session lookup for this agent.
func (a *Agent) findLocalSession(ctx context.Context, pid int) (session protocol.LocalSession, ok, sure bool) {
	var natives nativeLister
	if a.nativeClient != nil {
		natives = a.nativeClient
	}
	return lookupLocalSession(ctx, natives, pid)
}

// localParentOf reads one process's parent; a spec counts the reads.
var localParentOf = activity.ParentOf

// lookupLocalSession finds the session pid runs in: the panes of the tmux server the
// agent's heartbeat reports, and the native sessions' shells. sure is
// false when none was found and one that could have named it gave no answer.
//
// ⚠ ONLY THE CALLER'S OWN PARENTS ARE READ, one process each, never the whole table:
// a hook can ask before every tool call, and a busy host has thousands of processes.
func lookupLocalSession(ctx context.Context, natives nativeLister, pid int) (session protocol.LocalSession, ok, sure bool) {
	type read struct {
		parent int
		ok     bool
	}
	known := map[int]read{}
	parents := func(pid int) (int, bool) {
		if _, had := known[pid]; !had {
			parent, ok := localParentOf(pid)
			known[pid] = read{parent, ok}
		}
		return known[pid].parent, known[pid].ok
	}
	listed := listNatives(ctx, natives)
	inside := listed.inNative(pid, parents, isTmux)
	if !inside {
		listed.askTmux(ctx)
	}
	session, ok = local.Resolve(pid, parents, listed.Sessions)
	// A tmux between the caller and that native session gave no answer: the caller may be in a pane.
	if ok && session.Backend == "native" && !inside && !listed.tmux {
		return protocol.LocalSession{}, false, false
	}
	session.CreatedAt = listed.created[local.SessionKey(session)]
	sure = ok || listed.tmux
	if !ok && !listed.natives {
		// As in localListing.of: only an engine above the caller can have started it.
		for above := range known {
			sure = sure && !isEngine(above)
		}
	}
	return session, ok, sure
}

func newLocalRequestID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}
