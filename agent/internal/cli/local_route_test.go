//go:build unix

package cli

import (
	"bytes"
	"context"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// routeMachine is a machine with a default agent and named instances, each on a real socket.
type routeMachine struct {
	t       *testing.T
	root    string
	primary string
	roots   InstanceRoots
	env     map[string]string
}

// inNative and inTmux put the commands of the machine in a session of that kind.
func (m *routeMachine) inNative() *routeMachine {
	m.env["PDMUX_SESSION_ID"] = "s1"
	return m
}

func (m *routeMachine) inTmux() *routeMachine {
	m.env["TMUX"], m.env["TMUX_PANE"] = "/none/default,2147483000,0", "%1"
	return m
}

func newRouteMachine(t *testing.T) *routeMachine {
	t.Helper()
	if !local.Supported() {
		t.Skip("no local endpoint on this platform")
	}
	// Short: a socket path has a limit.
	root, err := os.MkdirTemp("", "pdr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	m := &routeMachine{t: t, root: root, primary: filepath.Join(root, "d", local.SocketName), env: map[string]string{"HOME": root}}
	m.roots = InstanceRoots{UserConfig: filepath.Join(root, "c"), UserState: filepath.Join(root, "s"), SystemState: filepath.Join(root, "y"), UserSystemd: filepath.Join(root, "u")}
	if err := os.MkdirAll(m.roots.UserConfig, 0o700); err != nil {
		t.Fatal(err)
	}
	// ⚠ THE DEFAULT AGENT'S FOLDER IS FOUND ON THE MACHINE, which may run a real one.
	before := localSocketPath
	localSocketPath = func(env map[string]string) string {
		if env["PDMUX_STATE_DIR"] != "" {
			return local.SocketPath(env)
		}
		return m.primary
	}
	t.Cleanup(func() { localSocketPath = before })
	return m
}

// installed writes the config of a named instance, or of the default agent for "", and says
// where it listens.
func (m *routeMachine) installed(name string) string {
	m.t.Helper()
	config := filepath.Join(m.roots.UserConfig, strings.TrimSuffix("agent-"+name, "-")+".json")
	if err := os.WriteFile(config, []byte(`{"server":"https://pdmux.example.com"}`), 0o600); err != nil {
		m.t.Fatal(err)
	}
	if name == "" {
		return m.primary
	}
	return filepath.Join(m.roots.UserState, "i", name, local.SocketName)
}

// file writes text at a path below the machine's folder.
func (m *routeMachine) file(text string, path ...string) {
	m.t.Helper()
	at := filepath.Join(append([]string{m.root}, path...)...)
	if err := os.MkdirAll(filepath.Dir(at), 0o700); err != nil {
		m.t.Fatal(err)
	}
	if err := os.WriteFile(at, []byte(text), 0o600); err != nil {
		m.t.Fatal(err)
	}
}

// heard is what one agent was asked.
type heard struct {
	mu   sync.Mutex
	ops  []string
	stop func() // ends the agent
}

func (h *heard) add(op string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.ops = append(h.ops, op)
}

func (h *heard) all() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.ops)
}

// serve runs an agent's endpoint at path.
func (m *routeMachine) serve(path string, answer func(context.Context, local.Request) local.Response, holder local.Holder) *heard {
	m.t.Helper()
	asked := &heard{}
	server, err := local.Listen(path, func(ctx context.Context, _ local.Peer, request local.Request) local.Response {
		asked.add(request.Op)
		return answer(ctx, request)
	}, local.Options{Holder: holder})
	if err != nil {
		m.t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { server.Serve(ctx); close(done) }()
	asked.stop = func() { cancel(); <-done }
	m.t.Cleanup(asked.stop)
	return asked
}

// strangers answers as an agent that does not have the caller's session.
func strangers(_ context.Context, request local.Request) local.Response {
	if request.Op == local.OpConversationReport {
		return local.Response{Code: local.CodeOK} // as a real one, before it looks
	}
	return local.Refuse(local.CodeNotInSession, "not in a session of this agent")
}

// owners answers as the agent that has the caller's session.
func owners(_ context.Context, request local.Request) local.Response {
	id := "s1"
	session := &protocol.LocalSession{Backend: "native", SessionID: &id}
	if request.Session != "" && request.Session != id {
		return local.Response{Code: local.CodeSessionMismatch, Message: "another session", Session: session}
	}
	response := local.Response{Code: local.CodeOK, Session: session}
	switch request.Op {
	case "claimSet":
		response.ClaimSet = &protocol.LocalClaimSetResult{}
	case "grantCheck":
		response.GrantCheck = &protocol.LocalGrantCheckResult{Held: true}
	case "noteList":
		response.NoteList = &protocol.LocalNoteListResult{Unread: 1, Notes: []protocol.LocalNote{{ID: testNoteID, Kind: "note", Text: "hello", CreatedAt: "2026-01-01T00:00:00Z"}}}
	case "noteAck":
		response.NoteAck = &protocol.LocalNoteAckResult{}
	}
	return response
}

const testNoteID = "0b6f7f0e-2a1c-4a53-9d3e-6c1f0a9b8c11"

func (m *routeMachine) deps(stdout, stderr *bytes.Buffer) Deps {
	return Deps{Stdout: stdout, Stderr: stderr, Env: m.env, Home: m.root, InstanceRoots: &m.roots}
}

func (m *routeMachine) run(argv ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := Main(context.Background(), argv, m.deps(&stdout, &stderr))
	return code, stdout.String(), stderr.String()
}

func (m *routeMachine) route() *agentRoute {
	return &agentRoute{deps: m.deps(&bytes.Buffer{}, &bytes.Buffer{}), ask: local.Ask}
}

// says is an agent that answers a helper with code and hangs up.
func says(code string) local.Holder {
	return func(_ context.Context, _ local.Peer, _ local.Request, send func(any) error) {
		_ = send(local.Response{Code: code})
	}
}

// inlet opens the way in for prompts once, for 5 seconds at most.
func (m *routeMachine) inlet() (local.Response, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return m.route().openInlet(ctx, localSocketPath(m.env), local.Inlet{CLI: "claude", PID: os.Getpid()}, func(local.InletPrompt) error { return nil })
}

// turnEnds is the hook that hands over the answer of a turn.
func (m *routeMachine) turnEnds() {
	hookConversation(context.Background(), m.route().Ask, localSocketPath(m.env), "claude",
		activity.HookUpdate{Event: "Stop", Conversation: "c1"}, []byte(`{"last_assistant_message":"done","prompt_id":"p1"}`))
}

var claimArgs = []string{"claim", "set", "--repo", "org/app", "--stage", "plan"}

func TestAnotherAgentHasTheSession(t *testing.T) {
	for _, state := range []string{"refuses", "is not installed"} {
		t.Run("[TC-PDCOORD-377] claim, lease and note reach the agent with the session when the default one "+state, func(t *testing.T) {
			m := newRouteMachine(t).inTmux()
			var first *heard
			if state == "refuses" {
				m.installed("")
				first = m.serve(m.primary, strangers, nil)
			}
			own := m.serve(m.installed("blue"), owners, nil)
			for _, argv := range [][]string{claimArgs, {"lease", "can", "push-main"}, {"note", "list"}} {
				if code, stdout, stderr := m.run(argv...); code != 0 {
					t.Errorf("%v: exit %d, %s%s", argv, code, stdout, stderr)
				}
			}
			if want := []string{"claimSet", "grantCheck", "noteList", "noteAck"}; !slices.Equal(own.all(), want) {
				t.Errorf("the session's agent heard %v", own.all())
			}
			if first != nil && !slices.Equal(first.all(), []string{"claimSet", "grantCheck", "noteList", "noteAck"}) {
				t.Errorf("the default agent heard %v", first.all())
			}
		})
	}

	t.Run("[TC-PDCOORD-377] a hook's message of a conversation goes to the agent with the session, though every agent says ok", func(t *testing.T) {
		m := newRouteMachine(t).inNative()
		first := m.serve(m.primary, strangers, nil)
		own := m.serve(m.installed("blue"), owners, nil)
		m.turnEnds()
		// The one without the session drops it.
		if want := []string{local.OpConversationReport}; !slices.Equal(own.all(), want) || !slices.Equal(first.all(), want) {
			t.Errorf("the session's agent heard %v, the default one %v", own.all(), first.all())
		}
	})

	for _, state := range []string{"refuses", "is down"} {
		t.Run("[TC-PDCOORD-377] the way in for prompts of a native session is opened at its agent when the default one "+state, func(t *testing.T) {
			m := newRouteMachine(t).inNative()
			m.installed("")
			if state == "refuses" {
				m.serve(m.primary, strangers, says(local.CodeNotInSession))
			}
			m.serve(m.installed("blue"), owners, says(local.CodeOK))
			if response, err := m.inlet(); err != nil || response.Code != local.CodeOK {
				t.Fatalf("%+v %v", response, err)
			}
		})
	}

	t.Run("[TC-PDCOORD-377] a native session's agent is asked while the installed default one is down", func(t *testing.T) {
		m := newRouteMachine(t).inNative()
		m.installed("")
		own := m.serve(m.installed("blue"), owners, nil)
		if code, _, stderr := m.run(claimArgs...); code != 0 || len(own.all()) != 1 {
			t.Errorf("exit %d, %s, heard %v", code, stderr, own.all())
		}
	})
}

func TestOneAgentCarriesARequestOut(t *testing.T) {
	t.Run("[TC-PDCOORD-378] a state folder in the environment is the only agent asked", func(t *testing.T) {
		m := newRouteMachine(t)
		m.env["PDMUX_STATE_DIR"] = filepath.Join(m.root, "named")
		named := m.serve(filepath.Join(m.root, "named", local.SocketName), strangers, says(local.CodeNotInSession))
		first := m.serve(m.primary, owners, says(local.CodeOK))
		other := m.serve(m.installed("blue"), owners, says(local.CodeOK))
		if code, _, stderr := m.run(claimArgs...); code != claimExitRefused || !strings.Contains(stderr, local.CodeNotInSession) {
			t.Errorf("exit %d, %s", code, stderr)
		}
		m.turnEnds()
		if response, err := m.inlet(); err != nil || response.Code != local.CodeNotInSession {
			t.Errorf("the way in: %+v %v", response, err)
		}
		if len(named.all()) != 2 || len(first.all())+len(other.all()) != 0 {
			t.Errorf("heard %v %v %v", named.all(), first.all(), other.all())
		}
	})

	t.Run("[TC-PDCOORD-378] no other agent is asked where the default one has the session", func(t *testing.T) {
		m := newRouteMachine(t)
		m.serve(m.primary, owners, nil)
		other := m.serve(m.installed("blue"), owners, nil)
		if code, _, stderr := m.run(claimArgs...); code != 0 || len(other.all()) != 0 {
			t.Errorf("exit %d, %s, the other heard %v", code, stderr, other.all())
		}
	})

	t.Run("[TC-PDCOORD-378] the others are asked by name, and the first that does not refuse answers", func(t *testing.T) {
		m := newRouteMachine(t)
		m.serve(m.primary, strangers, nil)
		c := m.serve(m.installed("c"), owners, nil)
		a := m.serve(m.installed("a"), strangers, nil)
		b := m.serve(m.installed("b"), owners, nil)
		if code, _, stderr := m.run(claimArgs...); code != 0 {
			t.Fatalf("exit %d, %s", code, stderr)
		}
		if len(a.all()) != 1 || len(b.all()) != 1 || len(c.all()) != 0 {
			t.Errorf("heard %v %v %v", a.all(), b.all(), c.all())
		}
	})

	for name, code := range map[string]string{"a timeout": local.CodeTimeout, "busy": local.CodeBusy, "no server": local.CodeNotConnected, "another session": local.CodeSessionMismatch} {
		t.Run("[TC-PDCOORD-378] "+name+" from the default agent leads nowhere else", func(t *testing.T) {
			m := newRouteMachine(t)
			m.serve(m.primary, func(context.Context, local.Request) local.Response { return local.Refuse(code, "x") }, nil)
			other := m.serve(m.installed("blue"), owners, nil)
			response, err := m.route().Ask(context.Background(), m.primary, local.Request{Op: "claimSet"})
			if err != nil || response.Code != code || len(other.all()) != 0 {
				t.Errorf("%+v %v, the other heard %v", response, err, other.all())
			}
		})
	}

	t.Run("[TC-PDCOORD-378] a broken answer leads nowhere else: the change may have been made", func(t *testing.T) {
		m := newRouteMachine(t)
		if err := os.MkdirAll(filepath.Dir(m.primary), 0o700); err != nil {
			t.Fatal(err)
		}
		listener, err := net.Listen("unix", m.primary)
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		go func() {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			_, _ = conn.Read(make([]byte, 4096))
			_, _ = conn.Write([]byte(`{"code":`))
			conn.Close()
		}()
		other := m.serve(m.installed("blue"), owners, nil)
		_, err = m.route().Ask(context.Background(), m.primary, local.Request{Op: "claimSet"})
		if err == nil || len(other.all()) != 0 {
			t.Errorf("%v, the other heard %v", err, other.all())
		}
	})
}

func TestNoAgentHasTheSession(t *testing.T) {
	t.Run("[TC-PDCOORD-379] the answer is the default agent's, as before", func(t *testing.T) {
		m := newRouteMachine(t)
		m.serve(m.primary, func(context.Context, local.Request) local.Response {
			return local.Refuse(local.CodeNotInSession, "the first one's words")
		}, nil)
		m.serve(m.installed("blue"), strangers, nil)
		m.installed("stopped")
		code, _, stderr := m.run(claimArgs...)
		if code != claimExitRefused || !strings.Contains(stderr, "the first one's words") {
			t.Errorf("exit %d, %s", code, stderr)
		}
	})

	t.Run("[TC-PDCOORD-379] with nothing listening the error names the default socket", func(t *testing.T) {
		m := newRouteMachine(t)
		m.serve(m.installed("blue"), strangers, nil)
		code, _, stderr := m.run(claimArgs...)
		if code != claimExitUnreachable || !strings.Contains(stderr, m.primary) {
			t.Errorf("exit %d, %s", code, stderr)
		}
	})

	// The other agent takes the request and says nothing until the test ends.
	silent := func(t *testing.T) (*routeMachine, *heard) {
		m := newRouteMachine(t)
		m.serve(m.primary, strangers, nil)
		release := make(chan struct{})
		asked := m.serve(m.installed("blue"), func(context.Context, local.Request) local.Response {
			<-release
			return local.Response{Code: local.CodeOK}
		}, nil)
		t.Cleanup(func() { close(release) }) // before the server's own, which waits for it
		return m, asked
	}

	t.Run("[TC-PDCOORD-379] a hook's note count stays in its time when another agent is silent", func(t *testing.T) {
		m, asked := silent(t)
		store := &activity.HookStore{Dir: filepath.Join(m.root, "h")}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		start := time.Now()
		line := hookNotes(ctx, "PostToolUse", "k", store, m.route().Ask, m.primary, time.Now(), "pdmux-agent")
		// hookNotes gives itself noteHookWait, whatever the number of agents.
		if took := time.Since(start); line != "" || took > noteHookWait+time.Second || len(asked.all()) != 1 {
			t.Errorf("%q in %s, asked %v", line, took, asked.all())
		}
	})

	t.Run("[TC-PDCOORD-379] a hook's message stays in its time when another agent is silent", func(t *testing.T) {
		m, _ := silent(t)
		start := time.Now()
		m.turnEnds()
		// hookConversation gives itself 900 ms.
		if took := time.Since(start); took > 2*time.Second {
			t.Errorf("took %s", took)
		}
	})

	t.Run("[TC-PDCOORD-379] with one agent a message is handed over with no question before it", func(t *testing.T) {
		m := newRouteMachine(t)
		first := m.serve(m.primary, strangers, nil)
		m.turnEnds()
		if !slices.Equal(first.all(), []string{local.OpConversationReport}) {
			t.Errorf("heard %v", first.all())
		}
	})
}

func TestDoctorSocketPath(t *testing.T) {
	check := func(goos string, length int) (Check, bool) {
		dir := "/" + strings.Repeat("a", length-len(local.SocketName)-2)
		return doctorSocket(Deps{GOOS: goos, Env: map[string]string{"PDMUX_STATE_DIR": dir}})
	}
	for goos, limit := range map[string]int{"linux": 107, "darwin": 103} {
		t.Run("[TC-PDCOORD-380] a socket path past the limit of "+goos+" is named, with what to do", func(t *testing.T) {
			if found, ok := check(goos, limit); ok {
				t.Errorf("%d bytes fit: %+v", limit, found)
			}
			found, ok := check(goos, limit+1)
			if !ok || !found.OK || !found.Warn || !strings.Contains(found.Detail, "shorter PDMUX_STATE_DIR") || !strings.Contains(found.Detail, local.SocketName) {
				t.Errorf("%+v %v", found, ok)
			}
		})
	}

	t.Run("[TC-PDCOORD-380] the limit is the one this system's sockets have", func(t *testing.T) {
		m := newRouteMachine(t)
		at := func(length int) error {
			path := filepath.Join(m.root, strings.Repeat("s", length-len(m.root)-1))
			listener, err := net.Listen("unix", path)
			if err == nil {
				listener.Close()
			}
			return err
		}
		limit := socketPathMax(linkGOOS(Deps{}))
		if err := at(limit); err != nil {
			t.Errorf("%d bytes: %v", limit, err)
		}
		if err := at(limit + 1); err == nil {
			t.Errorf("%d bytes were taken", limit+1)
		}
	})

	t.Run("[TC-PDCOORD-380] the report carries it, for a named instance too", func(t *testing.T) {
		m := newRouteMachine(t)
		m.roots.UserState = filepath.Join(m.root, strings.Repeat("long", 30))
		m.installed("blue")
		found, ok := doctorSocket(m.deps(&bytes.Buffer{}, &bytes.Buffer{}))
		if !ok || !strings.Contains(found.Detail, filepath.Join("i", "blue", local.SocketName)) {
			t.Fatalf("%+v %v", found, ok)
		}
		report := RunDoctor(DoctorInput{Which: func(string) bool { return true }, Socket: func() (Check, bool) { return found, true }})
		if !strings.Contains(FormatChecks(report), "WARN  local socket") {
			t.Errorf("%s", FormatChecks(report))
		}
	})
}

func TestDefaultAgentRestarts(t *testing.T) {
	t.Run("[TC-PDCOORD-383] a tmux session's request goes to no other agent while the default one is down", func(t *testing.T) {
		m := newRouteMachine(t).inTmux()
		m.installed("")
		other := m.serve(m.installed("blue"), owners, nil)
		for range 2 {
			if code, _, stderr := m.run(claimArgs...); code != claimExitUnreachable || !strings.Contains(stderr, m.primary) {
				t.Errorf("exit %d, %s", code, stderr)
			}
			first := m.serve(m.primary, owners, nil)
			if code, _, stderr := m.run(claimArgs...); code != 0 || len(first.all()) != 1 {
				t.Errorf("back: exit %d, %s, heard %v", code, stderr, first.all())
			}
			first.stop()
		}
		if len(other.all()) != 0 {
			t.Errorf("the other agent heard %v", other.all())
		}
	})

	t.Run("[TC-PDCOORD-383] a system install that this user's commands reach counts as installed", func(t *testing.T) {
		m := newRouteMachine(t).inTmux()
		m.roots.SystemConfig, m.roots.SystemState = filepath.Join(m.root, "e"), filepath.Dir(m.primary)
		m.file("{}", "e", "agent.json")
		other := m.serve(m.installed("blue"), owners, nil)
		if code, _, stderr := m.run(claimArgs...); code != claimExitUnreachable || len(other.all()) != 0 {
			t.Errorf("exit %d, %s, the other agent heard %v", code, stderr, other.all())
		}
		// One of another user is not this user's.
		m.roots.SystemState = filepath.Join(m.root, "y")
		if code, _, stderr := m.run(claimArgs...); code != 0 {
			t.Errorf("exit %d, %s", code, stderr)
		}
	})

	t.Run("[TC-PDCOORD-383] a tmux session's way in for prompts waits for the default agent", func(t *testing.T) {
		m := newRouteMachine(t).inTmux()
		m.installed("")
		holds := func(by *heard) local.Holder {
			return func(ctx context.Context, _ local.Peer, _ local.Request, send func(any) error) {
				by.add("open")
				_ = send(local.Response{Code: local.CodeOK})
				<-ctx.Done()
			}
		}
		first, other := &heard{}, &heard{}
		m.serve(m.installed("blue"), owners, holds(other))
		for turn := 1; turn <= 2; turn++ {
			if _, err := m.inlet(); err == nil {
				t.Error("somebody opened it while the default agent was down")
			}
			agent := m.serve(m.primary, owners, holds(first))
			ended := make(chan struct{})
			go func() { _, _ = m.inlet(); close(ended) }()
			for deadline := time.Now().Add(5 * time.Second); len(first.all()) < turn && time.Now().Before(deadline); {
				time.Sleep(5 * time.Millisecond)
			}
			agent.stop()
			<-ended
		}
		if len(first.all()) != 2 || len(other.all()) != 0 {
			t.Errorf("opened at the default agent %v, at the other %v", first.all(), other.all())
		}
	})
}

// restartClock is a clock whose sleeps take no time and run a step each.
type restartClock struct {
	now   time.Time
	steps []func()
}

func (c *restartClock) Now() time.Time { return c.now }

func (c *restartClock) Sleep(ctx context.Context, d time.Duration) bool {
	c.now = c.now.Add(d)
	if len(c.steps) > 0 {
		step := c.steps[0]
		c.steps = c.steps[1:]
		if step != nil {
			step()
		}
	}
	return ctx.Err() == nil
}

func TestWaitAcrossARestart(t *testing.T) {
	for _, kind := range []string{"native", "tmux"} {
		t.Run("[TC-PDCOORD-384] note wait goes on when the agent of its "+kind+" session restarts", func(t *testing.T) {
			m := newRouteMachine(t)
			m.installed("")
			own, others := m.primary, m.installed("blue")
			if kind == "native" {
				m.inNative()
				own, others = others, own
				m.serve(others, strangers, nil)
			} else {
				m.inTmux()
				m.serve(others, owners, nil) // it has the session too, and a note
			}
			quiet := func(ctx context.Context, request local.Request) local.Response {
				response := owners(ctx, request)
				response.NoteList.Unread = 0
				return response
			}
			agent := m.serve(own, quiet, nil)
			back := &heard{}
			// Away for more questions than an agent that starts may refuse (noteWaitStrays).
			clock := &restartClock{now: time.Now(), steps: []func(){
				nil, func() { agent.stop() }, nil, nil, nil, nil, nil, func() { back = m.serve(own, owners, nil) },
			}}
			var stdout, stderr bytes.Buffer
			waiter := noteWaiter{deps: m.deps(&stdout, &stderr), ask: m.route().Ask, path: m.primary, timeout: time.Hour, clock: clock}
			if code := waiter.run(context.Background()); code != 0 || len(clock.steps) != 0 || len(back.all()) != 1 {
				t.Errorf("exit %d with %d steps left: %s%s", code, len(clock.steps), stdout.String(), stderr.String())
			}
		})
	}

	t.Run("[TC-PDCOORD-384] an agent installed meanwhile is found by the same command", func(t *testing.T) {
		m := newRouteMachine(t).inNative()
		m.serve(m.primary, strangers, nil)
		route := m.route()
		if response, _ := route.Ask(context.Background(), m.primary, local.Request{Op: "noteList"}); response.Code != local.CodeNotInSession {
			t.Fatalf("%+v", response)
		}
		m.serve(m.installed("blue"), owners, nil)
		if response, err := route.Ask(context.Background(), m.primary, local.Request{Op: "noteList"}); err != nil || response.Code != local.CodeOK {
			t.Errorf("%+v %v", response, err)
		}
	})
}

func TestAMessageIsNotLost(t *testing.T) {
	for _, state := range []string{"answers nothing", "has every slot taken", "is down"} {
		t.Run("[TC-PDCOORD-385] a message reaches the agent with the session when the default one "+state, func(t *testing.T) {
			m := newRouteMachine(t).inNative()
			m.installed("")
			release := make(chan struct{})
			own := m.serve(m.installed("blue"), owners, nil)
			if state != "is down" {
				first := m.serve(m.primary, func(ctx context.Context, request local.Request) local.Response {
					if state == "answers nothing" || request.Op == "claimCheck" {
						<-release
					}
					return strangers(ctx, request)
				}, nil)
				if state == "has every slot taken" {
					for range local.Slots {
						go local.Ask(context.Background(), m.primary, local.Request{Op: "claimCheck"})
					}
					for deadline := time.Now().Add(5 * time.Second); len(first.all()) < local.Slots && time.Now().Before(deadline); {
						time.Sleep(5 * time.Millisecond)
					}
				}
				t.Cleanup(func() { close(release) }) // before the server's own, which waits for it
			}
			start := time.Now()
			m.turnEnds()
			// hookConversation gives itself 900 ms.
			if took := time.Since(start); took > 2*time.Second || !slices.Equal(own.all(), []string{local.OpConversationReport}) {
				t.Errorf("in %s the session's agent heard %v", took, own.all())
			}
		})
	}

	for _, state := range []string{"answers", "is down", "is not installed"} {
		t.Run("[TC-PDCOORD-388] a message of a tmux session goes to one agent when the default one "+state, func(t *testing.T) {
			m := newRouteMachine(t)
			first, others := &heard{}, []string(nil)
			if state != "is not installed" {
				m.installed("")
			} else {
				others = []string{local.OpConversationReport}
			}
			if state == "answers" {
				first = m.serve(m.primary, owners, nil)
			}
			blue, green := m.serve(m.installed("blue"), owners, nil), m.serve(m.installed("green"), owners, nil)
			m.turnEnds()
			if state == "answers" && !slices.Equal(first.all(), []string{local.OpConversationReport}) {
				t.Errorf("the default agent heard %v", first.all())
			}
			if !slices.Equal(blue.all(), others) || len(green.all()) != 0 {
				t.Errorf("the others heard %v and %v", blue.all(), green.all())
			}
		})
	}

	t.Run("[TC-PDCOORD-385] an agent too old for it is asked the older questions, though another says ok", func(t *testing.T) {
		m := newRouteMachine(t).inNative()
		m.serve(m.primary, strangers, nil)
		own := m.serve(m.installed("blue"), func(ctx context.Context, request local.Request) local.Response {
			response := owners(ctx, request)
			switch request.Op {
			case local.OpConversationReport:
				return local.Refuse(local.CodeRequestInvalid, "no such operation")
			case "conversationProbe":
				response.Conversation = &protocol.LocalConversationResult{ID: testNoteID}
			}
			return response
		}, nil)
		m.turnEnds()
		if want := []string{local.OpConversationReport, "conversationProbe", "conversationAppend"}; !slices.Equal(own.all(), want) {
			t.Errorf("heard %v", own.all())
		}
	})
}

func TestOnlyOwnSocketsAreAsked(t *testing.T) {
	// In a native session, where an agent that is only away is named in the answer.
	for name, place := range map[string]func(m *routeMachine, path string){
		"a socket of another user": func(m *routeMachine, path string) {
			before := userID
			userID = func() int { return before() + 1 }
			m.t.Cleanup(func() { userID = before })
		},
		"a file": func(m *routeMachine, path string) { m.file("x", "s", "i", "blue", local.SocketName) },
		"a symlink": func(m *routeMachine, path string) {
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				m.t.Fatal(err)
			}
			if err := os.Symlink(filepath.Join(m.root, "t", local.SocketName), path); err != nil {
				m.t.Fatal(err)
			}
		},
	} {
		t.Run("[TC-PDCOORD-387] "+name+" is not asked", func(t *testing.T) {
			m := newRouteMachine(t).inNative()
			m.serve(m.primary, strangers, nil)
			path := m.installed("blue")
			at := path
			if name != "a socket of another user" {
				at = filepath.Join(m.root, "t", local.SocketName)
			}
			theirs := m.serve(at, owners, nil)
			place(m, path)
			if code, _, stderr := m.run(claimArgs...); code != claimExitRefused || !strings.Contains(stderr, local.CodeNotInSession) {
				t.Errorf("exit %d, %s", code, stderr)
			}
			m.turnEnds()
			if len(theirs.all()) != 0 {
				t.Errorf("it heard %v", theirs.all())
			}
		})
	}
}

func TestStateFolderOfAUnit(t *testing.T) {
	pinned := func(m *routeMachine) string { return "[Service]\nEnvironment=PDMUX_STATE_DIR=" + m.root + "/b\n" }
	for name, write := range map[string]func(m *routeMachine){
		"the unit": func(m *routeMachine) { m.file(pinned(m), "u", "pdmux-agent-blue.service") },
		"what systemctl edit added": func(m *routeMachine) {
			m.file("[Service]\nEnvironment=PDMUX_STATE_DIR="+m.root+"/old\n", "u", "pdmux-agent-blue.service")
			m.file("[Service]\nEnvironment=A=1 \"PDMUX_STATE_DIR="+m.root+"/b\"\n", "u", "pdmux-agent-blue.service.d", "override.conf")
		},
		"the plist": func(m *routeMachine) {
			m.roots.UserLaunchd = filepath.Join(m.root, "l")
			m.file("<dict>\n<key>PDMUX_STATE_DIR</key>\n    <string>"+m.root+"/b</string>\n</dict>", "l", filepath.Base(UnitPathFor(InstallInput{User: true, GOOS: "darwin", Instance: "blue"})))
		},
	} {
		t.Run("[TC-PDCOORD-380] a named instance is asked in the folder that "+name+" sets, and doctor is content", func(t *testing.T) {
			m := newRouteMachine(t)
			m.roots.UserState = filepath.Join(m.root, strings.Repeat("long", 30))
			m.installed("blue")
			m.serve(m.primary, strangers, nil)
			if _, ok := doctorSocket(m.deps(&bytes.Buffer{}, &bytes.Buffer{})); !ok {
				t.Fatal("the path from its name is not too long")
			}
			write(m)
			own := m.serve(filepath.Join(m.root, "b", local.SocketName), owners, nil)
			if code, _, stderr := m.run(claimArgs...); code != 0 || len(own.all()) != 1 {
				t.Errorf("exit %d, %s", code, stderr)
			}
			if found, ok := doctorSocket(m.deps(&bytes.Buffer{}, &bytes.Buffer{})); ok {
				t.Errorf("doctor: %+v", found)
			}
		})
	}

	t.Run("[TC-PDCOORD-380] so is the default agent, whose restart then moves nothing either", func(t *testing.T) {
		m := newRouteMachine(t).inTmux()
		m.installed("")
		m.file(pinned(m), "u", "pdmux-agent.service")
		other := m.serve(m.installed("blue"), owners, nil)
		first := m.serve(filepath.Join(m.root, "b", local.SocketName), owners, nil)
		if code, _, stderr := m.run(claimArgs...); code != 0 || len(first.all()) != 1 {
			t.Errorf("exit %d, %s", code, stderr)
		}
		first.stop()
		if code, _, _ := m.run(claimArgs...); code != claimExitUnreachable || len(other.all()) != 0 {
			t.Errorf("exit %d, the other agent heard %v", code, other.all())
		}
	})
}

func TestTheErrorNamesTheAgentAsked(t *testing.T) {
	for _, state := range []string{"down", "broken"} {
		t.Run("[TC-PDCOORD-379] an agent that is "+state+" is the one that the error names", func(t *testing.T) {
			m := newRouteMachine(t).inNative()
			m.serve(m.primary, strangers, nil)
			path := m.installed("blue")
			if state == "broken" {
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				listener, err := net.Listen("unix", path)
				if err != nil {
					t.Fatal(err)
				}
				defer listener.Close()
				go func() {
					for {
						conn, err := listener.Accept()
						if err != nil {
							return
						}
						conn.Close()
					}
				}()
			}
			for _, argv := range [][]string{claimArgs, {"lease", "can", "push-main"}, {"note", "list"}, {"note", "wait", "--timeout", "1"}} {
				if code, _, stderr := m.run(argv...); code != claimExitUnreachable || !strings.Contains(stderr, "no agent answered at "+path) {
					t.Errorf("%v: exit %d, %s", argv, code, stderr)
				}
			}
		})
	}

	t.Run("[TC-PDCOORD-379] a key pressed is told to the default agent alone", func(t *testing.T) {
		m := newRouteMachine(t).inNative()
		other := m.serve(m.installed("blue"), owners, nil)
		if _, err := m.route().Ask(context.Background(), m.primary, local.Request{Op: local.OpTyped, Session: "native:s1"}); err == nil || len(other.all()) != 0 {
			t.Errorf("%v, the other agent heard %v", err, other.all())
		}
	})
}
