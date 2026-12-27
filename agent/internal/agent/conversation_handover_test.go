//go:build linux || darwin

package agent

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

// chatServer answers as the server does (apps/api/src/conversations): a probe grants one append of
// that very event, the grants are gone with the server, and an event that is recorded is granted
// no more.
type chatServer struct {
	h *harness
	// chat is whether one is connected.
	chat bool
	// act, when it says something of a request, does it instead: "lost" (never arrived), "unsaid"
	// (done, and the answer lost), "late", "drop" (the connection goes, nothing done), "then drop"
	// (done and answered, and the connection goes), or a code to refuse with.
	act func(request protocol.AgentLocalRequest, n int) string

	mu       sync.Mutex
	asked    []protocol.AgentLocalRequest
	grants   map[string]bool
	recorded []protocol.AgentLocalRequest
}

func serveChat(t *testing.T, h *harness, act func(protocol.AgentLocalRequest, int) string) *chatServer {
	t.Helper()
	s := &chatServer{h: h, chat: true, act: act, grants: map[string]bool{}}
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		on, seen := h.session, 0
		for {
			select {
			case <-stop:
				return
			case on = <-h.accepted:
				seen = 0
				s.mu.Lock()
				s.grants = map[string]bool{}
				s.mu.Unlock()
			case <-time.After(2 * time.Millisecond):
			}
			frames := on.sent()
			for ; seen < len(frames); seen++ {
				if frame, ok := frames[seen].(*protocol.LocalFrame); ok {
					s.answer(on, frame.Local)
				}
			}
		}
	}()
	t.Cleanup(func() { close(stop); <-done })
	return s
}

func (s *chatServer) answer(on *session, request protocol.AgentLocalRequest) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.asked = append(s.asked, request)
	act := ""
	if s.act != nil {
		act = s.act(request, len(s.asked))
	}
	result := protocol.AgentLocalResult{RequestID: request.RequestID, Op: request.Op, Code: "ok"}
	switch {
	case act == "lost":
		return
	case act == "drop":
		_ = on.conn.CloseNow()
		return
	case strings.ToUpper(act) == act && act != "":
		result.Code = act
	default:
		s.do(request, &result)
	}
	raw, err := protocol.EncodeDownstream(&protocol.LocalResultFrame{Result: result})
	if err != nil {
		s.h.t.Errorf("encoding the answer: %v", err)
	}
	say := func() { _ = on.conn.Write(context.Background(), 1, raw) }
	switch act {
	case "unsaid":
	case "late":
		time.AfterFunc(400*time.Millisecond, say)
	case "then drop":
		say()
		_ = on.conn.CloseNow()
	default:
		say()
	}
}

func (s *chatServer) do(request protocol.AgentLocalRequest, result *protocol.AgentLocalResult) {
	c := request.Conversation
	key := fmt.Sprint(c.EventID, c.Role, c.Provider, *c.ConversationID, *c.CreatedAt, local.SessionKey(request.Session))
	had := slices.ContainsFunc(s.recorded, func(r protocol.AgentLocalRequest) bool { return r.Conversation.EventID == c.EventID })
	switch {
	case request.Op == "conversationProbe" && c.Text == nil && c.ID == nil:
		if s.chat && !had {
			s.grants[key] = true
			result.Conversation = &protocol.LocalConversationResult{ID: testHostID}
		}
	case request.Op == "conversationAppend" && s.chat && s.grants[key] && !had && *c.ID == testHostID:
		delete(s.grants, key)
		s.recorded = append(s.recorded, request)
	default:
		result.Code = "CONVERSATION_INACTIVE"
	}
}

func (s *chatServer) texts(session string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []string{}
	for _, request := range s.recorded {
		if session == "" || local.SessionKey(request.Session) == session {
			out = append(out, *request.Conversation.Text)
		}
	}
	return out
}

func (s *chatServer) requests() []protocol.AgentLocalRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.asked)
}

// logged is what the agent wrote to its log.
type logged struct {
	mu   sync.Mutex
	text strings.Builder
}

func (l *logged) add(line string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.text.WriteString(line + "\n")
}

func (l *logged) read() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

// handoverHost is an agent whose callers run in the session they name.
func handoverHost(t *testing.T) (*harness, string, *logged) {
	t.Helper()
	path := filepath.Join(shortLocalDir(t), "state", local.SocketName)
	said := &logged{}
	h := start(t, func(options *Options) {
		options.LocalSocket = path
		options.Logger = log.New(log.Options{Sink: said.add})
	})
	h.agent.handed.find = func(_ context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
		found, sure := make([]*protocol.LocalSession, len(texts)), make([]bool, len(texts))
		for i, text := range texts {
			found[i], sure[i] = tmuxSession(text.named), true
			found[i].CreatedAt = 124
		}
		return found, sure
	}
	h.agent.handed.ask, h.agent.handed.pause = 200*time.Millisecond, 20*time.Millisecond
	waitUntil(t, "the local socket", func() bool { return answersAt(path) })
	return h, path, said
}

func handed(session, event, role, text string) local.Request {
	return local.Request{Op: local.OpConversationReport, Session: session, Conversation: &protocol.LocalConversation{
		Provider: "claude", ConversationID: new("private-id"), EventID: event, Role: role, Text: &text,
	}}
}

func give(t *testing.T, path string, request local.Request) {
	t.Helper()
	began := time.Now()
	if response := <-ask(path, request); response.Code != local.CodeOK {
		t.Fatalf("not taken: %+v", response)
	}
	if took := time.Since(began); took > time.Second {
		t.Errorf("the hook waited %s", took)
	}
}

func (h *handover) empty() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.count == 0 && h.bytes == 0 && len(h.fresh) == 0 && len(h.lanes) == 0
}

func TestHandoverOrder(t *testing.T) {
	t.Run("[TC-PDCOORD-372] a prompt is recorded before the answer that follows it, and a session that is stuck holds up no other", func(t *testing.T) {
		h, path, _ := handoverHost(t)
		free := make(chan struct{})
		server := serveChat(t, h, func(request protocol.AgentLocalRequest, _ int) string {
			select {
			case <-free:
			default:
				if local.SessionKey(request.Session) == "$3" {
					return "lost"
				}
			}
			return ""
		})
		give(t, path, handed("$3", "p", "user", "a question"))
		time.Sleep(5 * time.Millisecond)
		give(t, path, handed("$3", "a", "assistant", "the answer"))
		give(t, path, handed("$4", "o", "user", "another"))
		waitUntil(t, "the other session's", func() bool { return slices.Equal(server.texts("$4"), []string{"another"}) })
		if got := server.texts("$3"); len(got) != 0 {
			t.Fatalf("recorded %q of the stuck one: this shows nothing", got)
		}
		close(free)
		waitUntil(t, "all", h.agent.handed.empty)
		if got := server.texts("$3"); !slices.Equal(got, []string{"a question", "the answer"}) {
			t.Errorf("recorded %q", got)
		}
	})

	t.Run("[TC-PDCOORD-372] messages wait for a look at the sessions that gave no answer, and keep their order", func(t *testing.T) {
		h, path, _ := handoverHost(t)
		server := serveChat(t, h, nil)
		find, looks := h.agent.handed.find, 0
		h.agent.handed.find = func(ctx context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
			if looks++; looks < 4 {
				time.Sleep(25 * time.Millisecond) // others come meanwhile
				return make([]*protocol.LocalSession, len(texts)), make([]bool, len(texts))
			}
			return find(ctx, texts)
		}
		var want []string
		for i := range 5 {
			want = append(want, fmt.Sprint("text ", i))
			give(t, path, handed("$3", fmt.Sprint(i), "user", want[i]))
			time.Sleep(10 * time.Millisecond)
		}
		waitUntil(t, "all", h.agent.handed.empty)
		if got := server.texts(""); !slices.Equal(got, want) {
			t.Errorf("recorded %q", got)
		}
	})
}

func TestHandoverAgain(t *testing.T) {
	first := func(op, act string) func(protocol.AgentLocalRequest, int) string {
		done := false
		return func(request protocol.AgentLocalRequest, _ int) string {
			if done || request.Op != op {
				return ""
			}
			done = true
			return act
		}
	}
	for _, op := range []string{"conversationProbe", "conversationAppend"} {
		for _, act := range []string{"lost", "unsaid", "late", "drop", "then drop", "LOCAL_RATE_LIMITED", "LOCAL_FAILED", "LOCAL_SERVER_UNSUPPORTED"} {
			t.Run(fmt.Sprintf("[TC-PDCOORD-372] a message is recorded once when the first %s is met with: %s", op, act), func(t *testing.T) {
				h, path, _ := handoverHost(t)
				server := serveChat(t, h, first(op, act))
				give(t, path, handed("$3", "p", "user", "a question"))
				give(t, path, handed("$3", "a", "assistant", "the answer"))
				waitUntil(t, "both", h.agent.handed.empty)
				if got := server.texts("$3"); !slices.Equal(got, []string{"a question", "the answer"}) {
					t.Errorf("recorded %q", got)
				}
				if len(server.requests()) < 4 {
					t.Error("asked too few times")
				}
			})
		}
	}

	// Between a question and the use of its answer the agent can be on another connection, whose
	// server has granted nothing.
	for op, want := range map[string][]string{
		"conversationProbe":  {"conversationProbe", "conversationProbe", "conversationAppend"},
		"conversationAppend": {"conversationProbe", "conversationAppend", "conversationProbe", "conversationAppend"},
	} {
		t.Run("[TC-PDCOORD-372] a grant is used on its own connection only, which changed during the first "+op, func(t *testing.T) {
			h, path, _ := handoverHost(t)
			changed := false
			server := serveChat(t, h, func(request protocol.AgentLocalRequest, _ int) string {
				if changed || request.Op != op {
					return ""
				}
				changed = true
				waits := &h.agent.localWaits
				waits.mu.Lock()
				waits.conn++
				waits.mu.Unlock()
				if op == "conversationAppend" {
					return "CONVERSATION_INACTIVE"
				}
				return ""
			})
			give(t, path, handed("$3", "p", "user", "a question"))
			waitUntil(t, "the end", h.agent.handed.empty)
			var ops []string
			for _, request := range server.requests() {
				ops = append(ops, request.Op)
			}
			if !slices.Equal(ops, want) || len(server.texts("")) != 1 {
				t.Errorf("asked %q, recorded %q", ops, server.texts(""))
			}
		})
	}

	t.Run("[TC-PDCOORD-372] an event that a hook reports twice is recorded once", func(t *testing.T) {
		h, path, _ := handoverHost(t)
		server := serveChat(t, h, nil)
		for range 2 {
			give(t, path, handed("$3", "p", "user", "a question"))
		}
		waitUntil(t, "both", h.agent.handed.empty)
		if got := server.texts(""); len(got) != 1 {
			t.Errorf("recorded %q", got)
		}
	})

	t.Run("[TC-PDCOORD-372] an answer that will not change is not asked for again, and no text leaves without a chat", func(t *testing.T) {
		h, path, said := handoverHost(t)
		server := serveChat(t, h, nil)
		server.mu.Lock()
		server.chat = false
		server.mu.Unlock()
		give(t, path, handed("$3", "p", "user", "a question"))
		waitUntil(t, "the end", h.agent.handed.empty)
		if asked := server.requests(); len(asked) != 1 || asked[0].Op != "conversationProbe" || asked[0].Conversation.Text != nil || *asked[0].Conversation.CreatedAt != 124 {
			t.Errorf("asked %+v", asked)
		}
		if strings.Contains(said.read(), "not recorded") {
			t.Error("a conversation without a chat is logged")
		}
	})
}

func TestHandoverPrivate(t *testing.T) {
	const secret = "words of a person"

	t.Run("[TC-PDCOORD-373] a message whose time is over is dropped, and the log counts it without a word of it", func(t *testing.T) {
		h, path, said := handoverHost(t)
		h.agent.handed.life = 400 * time.Millisecond
		away := true
		server := serveChat(t, h, func(protocol.AgentLocalRequest, int) string {
			if away {
				return "lost"
			}
			return ""
		})
		for i := range 3 {
			give(t, path, handed("$3", fmt.Sprint("private-event", i), "user", secret))
		}
		waitUntil(t, "the end", h.agent.handed.empty)
		waitUntil(t, "the log", func() bool { return strings.Contains(said.read(), "not recorded") })
		if n := strings.Count(said.read(), "not recorded"); n != 1 {
			t.Errorf("%d lines within a minute", n)
		}
		for _, private := range []string{secret, "private", "$3"} {
			if strings.Contains(said.read(), private) {
				t.Errorf("the log tells %q", private)
			}
		}
		server.mu.Lock()
		away = false
		server.mu.Unlock()
		give(t, path, handed("$3", "later", "user", "later"))
		waitUntil(t, "a later one", func() bool { return slices.Equal(server.texts(""), []string{"later"}) })
	})

	t.Run("[TC-PDCOORD-373] a message whose session cannot be told is dropped and counted when its time is over", func(t *testing.T) {
		h, path, said := handoverHost(t)
		h.agent.handed.life = 100 * time.Millisecond
		h.agent.handed.find = func(_ context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
			return make([]*protocol.LocalSession, len(texts)), make([]bool, len(texts))
		}
		give(t, path, handed("", "p", "user", secret))
		waitUntil(t, "the end", h.agent.handed.empty)
		waitUntil(t, "the log", func() bool { return strings.Contains(said.read(), "not recorded") })
	})

	t.Run("[TC-PDCOORD-373] the log tells of later drops too, once its pause is over", func(t *testing.T) {
		h, _, said := handoverHost(t)
		h.agent.handed.quiet = 100 * time.Millisecond
		for n := range 3 {
			h.agent.handed.drop(1)
			waitUntil(t, "a line", func() bool { return strings.Count(said.read(), "not recorded") == n+1 })
		}
	})

	t.Run("[TC-PDCOORD-373] the times are the ones the documents give", func(t *testing.T) {
		var h handover
		h.settle(nil)
		if h.life != 20*time.Second || h.quiet != time.Minute {
			t.Errorf("docs/CONVERSATIONS.md says 20 seconds and once a minute, not %s and %s", h.life, h.quiet)
		}
		if h.ask >= localAnswerWait {
			t.Errorf("a question waits %s: one lost answer marks the server as too old after %s", h.ask, localAnswerWait)
		}
	})

	t.Run("[TC-PDCOORD-373] an agent that stops does not wait for a session engine that hangs", func(t *testing.T) {
		h, path, _ := handoverHost(t)
		root := shortLocalDir(t)
		// It takes connections, as a stopped process does, and says nothing.
		engine, err := net.Listen("unix", filepath.Join(root, "e"))
		if err != nil {
			t.Fatal(err)
		}
		defer engine.Close()
		endpoint := fmt.Sprintf(`{"protocol":%d,"address":%q,"secret":%q}`, nativeSession.Protocol, engine.Addr(), strings.Repeat("a", 64))
		if err := os.WriteFile(filepath.Join(root, "endpoint.json"), []byte(endpoint), 0o600); err != nil {
			t.Fatal(err)
		}
		h.agent.handed.find = func(ctx context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
			return lookupCallers(ctx, &nativeSession.Client{Root: root}, texts)
		}
		give(t, path, handed("", "p", "user", secret))
		connection, err := engine.Accept()
		if err != nil {
			t.Fatal(err)
		}
		defer connection.Close()
		began := time.Now()
		h.stop()
		<-h.done
		if took := time.Since(began); took > 2*time.Second {
			t.Errorf("took %s", took)
		}
	})

	t.Run("[TC-PDCOORD-373] what is over the limits or is no message is refused at once", func(t *testing.T) {
		h, path, said := handoverHost(t)
		server := serveChat(t, h, nil)
		free, find := make(chan struct{}), h.agent.handed.find
		h.agent.handed.find = func(ctx context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
			<-free
			return find(ctx, texts)
		}
		wrong := map[string]func(*local.Request){
			"too long":        func(r *local.Request) { r.Conversation.Text = new(strings.Repeat("x", 65537)) },
			"empty":           func(r *local.Request) { r.Conversation.Text = new("") },
			"no text":         func(r *local.Request) { r.Conversation.Text = nil },
			"an id":           func(r *local.Request) { r.Conversation.ID = new(testHostID) },
			"no conversation": func(r *local.Request) { r.Conversation.ConversationID = nil },
			"another role":    func(r *local.Request) { r.Conversation.Role = "system" },
			"nothing":         func(r *local.Request) { r.Conversation = nil },
			"a reminder":      func(r *local.Request) { r.Reminder = "x" },
		}
		for name, change := range wrong {
			request := handed("$3", "e", "user", secret)
			change(&request)
			if response := <-ask(path, request); response.Code != local.CodeRequestInvalid {
				t.Errorf("%s: %q", name, response.Code)
			}
		}
		if !h.agent.handed.empty() {
			t.Fatal("a refused one is held")
		}
		// Three bytes for each unit: as large as a message can be.
		largest := strings.Repeat("€", 65536)
		room := handoverBytes / len(largest)
		for i := range room {
			give(t, path, handed("$3", fmt.Sprint(i), "user", largest))
		}
		if response := <-ask(path, handed("$3", "over", "user", largest)); response.Code != local.CodeBusy {
			t.Errorf("over the bytes: %q", response.Code)
		}
		for i := range handoverCount - room {
			give(t, path, handed("$4", fmt.Sprint("small", i), "user", "x"))
		}
		if response := <-ask(path, handed("$4", "over", "user", "x")); response.Code != local.CodeBusy {
			t.Errorf("over the count: %q", response.Code)
		}
		if n := strings.Count(said.read(), "not recorded"); n != 1 {
			t.Errorf("%d lines in the log", n)
		}
		close(free)
		waitUntil(t, "all", h.agent.handed.empty)
		if got := len(server.texts("")); got != handoverCount {
			t.Errorf("recorded %d of %d", got, handoverCount)
		}
	})

	t.Run("[TC-PDCOORD-373] an agent that stops drops what it holds, at once", func(t *testing.T) {
		h, path, _ := handoverHost(t)
		server := serveChat(t, h, func(protocol.AgentLocalRequest, int) string { return "lost" })
		give(t, path, handed("$3", "p", "user", secret))
		waitUntil(t, "a try", func() bool { return len(server.requests()) > 0 })
		began := time.Now()
		h.stop()
		<-h.done
		if took := time.Since(began); took > 2*time.Second {
			t.Errorf("took %s", took)
		}
		if !h.agent.handed.empty() {
			t.Error("still held")
		}
		if response := h.agent.takeConversation(local.Peer{PID: os.Getpid()}, handed("$3", "q", "user", secret)); response.Code != local.CodeNotConnected {
			t.Errorf("taken after the end: %q", response.Code)
		}
	})

	t.Run("[TC-PDCOORD-373] the session is found from the hook's parents once the hook is gone, and what a process outside hands over is not recorded", func(t *testing.T) {
		tmux := newOwnTmux(t)
		only := os.Getenv("PATH")
		h, path, _ := handoverHost(t)
		// Before the harmless one of the harness.
		t.Setenv("PATH", only)
		server := serveChat(t, h, nil)
		looked := 0
		h.agent.handed.find = func(ctx context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
			for _, text := range texts {
				if hook := text.caller[0]; hook.pid != os.Getpid() {
					waitUntil(t, "the hook to end", func() bool { born, err := activity.Started(hook.pid); return err == nil && born != hook.born })
				}
				looked++
			}
			return h.agent.findCallers(ctx, texts)
		}
		// Named by nobody: it has to be found.
		give(t, path, handed("", "outside", "user", "from outside"))
		id, created := tmux.open("sh", "-c", fmt.Sprintf("PDMUX_TEST_HANDOVER=%q %q -test.run='^TestHandoverHook$'; exec cat", path, os.Args[0]))
		waitUntil(t, "the message", func() bool { return len(server.texts("")) > 0 })
		waitUntil(t, "both", h.agent.handed.empty)
		if got := server.texts(id); !slices.Equal(got, []string{"from the pane"}) || looked != 2 {
			t.Errorf("recorded %q after %d looks", got, looked)
		}
		asked := server.requests()
		if len(asked) != 2 || *asked[0].Conversation.CreatedAt != created {
			t.Errorf("asked %+v", asked)
		}
		for _, dir := range []string{filepath.Dir(path), tmux.root} {
			_ = filepath.WalkDir(dir, func(file string, entry os.DirEntry, err error) error {
				if err == nil && entry.Type().IsRegular() {
					if data, _ := os.ReadFile(file); bytes.Contains(data, []byte("from the pane")) {
						t.Errorf("%s holds the text", file)
					}
				}
				return nil
			})
		}
	})

	t.Run("[TC-PDCOORD-373] a session that ended, a number that another process has now and a hook that names another session give nothing", func(t *testing.T) {
		child := exec.Command("cat")
		in, _ := child.StdinPipe()
		if err := child.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = in.Close(); _ = child.Wait() }()
		pid := child.Process.Pid
		born, err := activity.Started(pid)
		if err != nil || born == "" {
			t.Fatal(born, err)
		}
		hook, shell := handedProcess{pid: 1 << 30, born: "1"}, handedProcess{pid: pid, born: born}
		listing := func(tmux, natives bool) localListing {
			return localListing{Sessions: local.Sessions{TmuxPanes: map[int]string{pid: "$3"}, Natives: map[int]string{}}, created: map[string]int64{"$3": 5}, tmux: tmux, natives: natives}
		}
		if found, _ := listing(true, true).of([]handedProcess{hook, shell}); found == nil || local.SessionKey(*found) != "$3" || found.CreatedAt != 5 {
			t.Errorf("found %+v", found)
		}
		if found, sure := listing(true, true).of([]handedProcess{hook, {pid: pid, born: "another"}}); found != nil || !sure {
			t.Errorf("a number used again: %+v, sure %v", found, sure)
		}
		if found, sure := listing(true, true).of([]handedProcess{hook}); found != nil || !sure {
			t.Errorf("outside: %+v, sure %v", found, sure)
		}
		if found, sure := listing(false, true).of([]handedProcess{hook}); found != nil || sure {
			t.Errorf("with no answer of tmux: %+v, sure %v", found, sure)
		}
		// An engine that cannot be listed matters only to a caller below an engine or this agent,
		// which can itself run in that pane.
		between, itself := handedProcess{pid: 1<<30 + 1, born: "1", engine: true}, shell
		itself.engine = true
		for name, c := range map[string]struct {
			caller      []handedProcess
			found, sure bool
		}{
			"a pane":                 {[]handedProcess{hook, shell}, true, true},
			"outside":                {[]handedProcess{hook}, false, true},
			"an engine in a pane":    {[]handedProcess{hook, between, shell}, false, false},
			"an engine as the pane":  {[]handedProcess{hook, itself}, false, false},
			"an engine above a pane": {[]handedProcess{hook, shell, between}, true, true},
			"an engine and no pane":  {[]handedProcess{hook, between}, false, false},
		} {
			if found, sure := listing(true, false).of(c.caller); (found != nil) != c.found || sure != c.sure {
				t.Errorf("%s, with the native sessions unknown: %+v, sure %v", name, found, sure)
			}
		}
		// What could not be read is not another process.
		for name, caller := range map[string][]handedProcess{
			"the pane":               {hook, {pid: pid, unread: true}},
			"the last that was read": {{pid: 1 << 30, unread: true}},
		} {
			if found, sure := listing(true, true).of(caller); found != nil || sure {
				t.Errorf("%s was not read: %+v, sure %v", name, found, sure)
			}
		}

		h, path, said := handoverHost(t)
		server := serveChat(t, h, nil)
		h.agent.handed.find = func(_ context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
			session := tmuxSession("$3")
			session.CreatedAt = 5
			return slices.Repeat([]*protocol.LocalSession{session}, len(texts)), slices.Repeat([]bool{true}, len(texts))
		}
		give(t, path, handed("$4", "other", "user", secret))
		waitUntil(t, "the end", h.agent.handed.empty)
		if len(server.requests()) != 0 {
			t.Error("asked for a hook that names another session")
		}
		h.agent.handed.find = func(_ context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
			return slices.Repeat([]*protocol.LocalSession{tmuxSession("$3")}, len(texts)), slices.Repeat([]bool{true}, len(texts))
		}
		give(t, path, handed("$3", "undated", "user", secret))
		waitUntil(t, "the end", h.agent.handed.empty)
		if len(server.requests()) != 0 {
			t.Error("asked for a session that nobody knows the start of")
		}
		if strings.Contains(said.read(), "not recorded") {
			t.Error("a hook without a session is logged")
		}
	})

	t.Run("[TC-PDCOORD-373] a process that cannot be read is not taken for another one", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("a process is read without a descriptor here")
		}
		pid := os.Getpid()
		caller := callerOf(pid)
		listed := localListing{Sessions: local.Sessions{TmuxPanes: map[int]string{pid: "$3"}}, created: map[string]int64{"$3": 5}, tmux: true, natives: true}
		// No descriptor is left, as on a host that ran out.
		var before syscall.Rlimit
		if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &before); err != nil {
			t.Fatal(err)
		}
		if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &syscall.Rlimit{Cur: 0, Max: before.Max}); err != nil {
			t.Fatal(err)
		}
		found, sure := listed.of(caller)
		blind := callerOf(pid)
		if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &before); err != nil {
			t.Fatal(err)
		}
		if found != nil || sure {
			t.Errorf("found %+v, sure %v", found, sure)
		}
		if len(blind) != 1 || !blind[0].unread || !blind[0].tmux || !blind[0].engine {
			t.Errorf("read %+v without a descriptor", blind)
		}
		if found, sure := listed.of(caller); found == nil || !sure {
			t.Errorf("a moment later: %+v, sure %v", found, sure)
		}
	})

	t.Run("[TC-PDCOORD-373] a listing says whether tmux and the session engines answered", func(t *testing.T) {
		server := newOwnTmux(t)
		list := func(natives nativeLister) localListing {
			listed := listNatives(t.Context(), natives)
			listed.askTmux(t.Context())
			return listed
		}
		if listed := list(listerOf()); !listed.tmux || !listed.natives {
			t.Errorf("no server: %+v", listed)
		}
		server.script("exit 1")
		if listed := list(failingLister{fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")}); listed.tmux || !listed.natives {
			t.Errorf("tmux failed: %+v", listed)
		}
		if listed := list(failingLister{context.DeadlineExceeded}); listed.natives {
			t.Error("engines that gave no answer are taken for none")
		}
		if listed := list(partialLister{}); listed.natives {
			t.Error("a list that leaves out an engine is taken for all of them")
		}
	})
}

func TestHandoverNative(t *testing.T) {
	t.Run("[TC-PDCOORD-371] tmux is not asked about a caller in a native session, unless tmux runs between the two", func(t *testing.T) {
		server := newOwnTmux(t)
		asked := filepath.Join(server.root, "asked")
		// The native session's shell, and in it a program that is named as tmux is, or not.
		for _, name := range []string{"program", "tmux-server"} {
			program := filepath.Join(server.root, name)
			if err := os.WriteFile(program, []byte("#!/bin/sh\nsleep 60 & echo $! > \"$1\"; wait\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			file := filepath.Join(server.root, name+".pid")
			shell := exec.Command("/bin/sh", "-c", `"$0" "$1"; true`, program, file)
			// A script's process is named after its shell on macOS, so the one that has to be
			// named as tmux is there is a copy of this test binary, running TestHandoverStandIn.
			if runtime.GOOS == "darwin" && name == "tmux-server" {
				copyExecutable(t, program)
				shell = exec.Command("/bin/sh", "-c", `"$0" -test.run='^TestHandoverStandIn$'; true`, program)
				shell.Env = append(os.Environ(), "PDMUX_TEST_STAND_IN="+file)
			}
			if err := shell.Start(); err != nil {
				t.Fatal(err)
			}
			hook, tmux := readPid(t, file), name != "program"
			t.Cleanup(func() {
				for _, pid := range []int{hook, shell.Process.Pid} {
					_ = syscall.Kill(pid, syscall.SIGKILL)
				}
				_ = shell.Wait()
			})
			natives := listerOf(nativeSession.Info{ID: inletNative, PID: &shell.Process.Pid, CreatedAt: 7})
			right := func(session protocol.LocalSession) bool {
				return local.SessionKey(session) == inletNative && session.CreatedAt == 7
			}
			for _, exit := range []string{"0", "1"} {
				server.script("echo x >> " + asked + "; exit " + exit)
				// A tmux in between that gives no answer may have a pane there.
				want := !tmux || exit == "0"
				_ = os.Remove(asked)
				if session, ok, looked := lookupLocalSession(t.Context(), natives, hook); ok != want || looked != want || ok && !right(session) {
					t.Errorf("%s, tmux ends with %s: %+v %v", name, exit, session, ok)
				}
				if _, err := os.Stat(asked); (err == nil) != tmux {
					t.Errorf("%s: tmux asked: %v", name, err == nil)
				}
				_ = os.Remove(asked)
				found, sure := lookupCallers(t.Context(), natives, []*handedText{{caller: callerOf(hook)}})
				if sure[0] != want || (found[0] != nil) != want || want && !right(*found[0]) {
					t.Errorf("handed over, %s, tmux ends with %s: %+v %v", name, exit, found[0], sure[0])
				}
				if _, err := os.Stat(asked); (err == nil) != tmux {
					t.Errorf("handed over, %s: tmux asked: %v", name, err == nil)
				}
			}
		}
	})

	t.Run("[TC-PDCOORD-371] a session engine is known by how it is started, and the agent by its number", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "session"), []byte("echo; read x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		for last, want := range map[string]bool{"serve": true, "list": false} {
			command := exec.Command("/bin/sh", "session", last)
			command.Dir = dir
			in, _ := command.StdinPipe()
			out, _ := command.StdoutPipe()
			if err := command.Start(); err != nil {
				t.Fatal(err)
			}
			_, _ = out.Read(make([]byte, 1)) // it runs
			if got := isEngine(command.Process.Pid); got != want {
				t.Errorf("session %s is an engine: %v", last, got)
			}
			_ = in.Close()
			_ = command.Wait()
		}
		if !isEngine(os.Getpid()) {
			t.Error("this process is not known")
		}
	})
}

type partialLister struct{}

func (partialLister) Request(context.Context, nativeSession.Request) (nativeSession.Reply, error) {
	return nativeSession.Reply{Partial: true}, nil
}

type failingLister struct{ err error }

func (f failingLister) Request(context.Context, nativeSession.Request) (nativeSession.Reply, error) {
	return nativeSession.Reply{}, f.err
}

// TestHandoverStandIn is the program between a shell and a hook in TestHandoverNative.
func TestHandoverStandIn(t *testing.T) {
	file := os.Getenv("PDMUX_TEST_STAND_IN")
	if file == "" {
		t.Skip("run by TestHandoverNative")
	}
	hook := exec.Command("sleep", "60")
	if err := hook.Start(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(strconv.Itoa(hook.Process.Pid)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = hook.Wait()
}

func copyExecutable(t *testing.T, to string) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(to, data, 0o755); err != nil {
		t.Fatal(err)
	}
}

// TestHandoverHook is the hook that TestHandoverPrivate runs in a pane.
func TestHandoverHook(t *testing.T) {
	path := os.Getenv("PDMUX_TEST_HANDOVER")
	if path == "" {
		t.Skip("run by TestHandoverPrivate")
	}
	if response := <-ask(path, handed("", "pane", "assistant", "from the pane")); response.Code != local.CodeOK {
		t.Fatal(response)
	}
}
