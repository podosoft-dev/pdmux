package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/codexown"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/semver"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// Codex's way in is its queue, asked for over the standard input of a `codex app-server` that
// runs only for that (experimental in 0.180.0).
//
// ⚠ NOT `codex queue --message`, which the notes use for pdmux's one fixed sentence: there the
// text is an argument, and every program on the host can read those.
//
// ⚠ IN THE QUEUE IS NOT TAKEN. Measured with 0.180.0: the Codex in the terminal looks at its
// queue every ten seconds, and after a turn the person stopped it leaves it alone. So the text
// stays queued for codexTakes at most and is then taken out again; what cannot be taken out any
// more was taken.
const (
	codexTakes     = 15 * time.Second
	codexListEvery = 250 * time.Millisecond
	codexAnswer    = 10 * time.Second
	// codexReserve is what is kept of a dispatch's time to take the text out again, codexEnds
	// what an app-server that was told to end may take.
	codexReserve = 2 * time.Second
	codexEnds    = 2 * time.Second
	// codexInletSince is the version it was measured with.
	codexInletSince = codexQueueSince
)

// codexWay is a Codex that can be given a prompt: its program, its home and its thread.
type codexWay struct {
	key, program, home, thread string
	pid                        int
	// transcript is the thread's, where Codex names what it took.
	transcript string
	// socket is that of the server this Codex shares with no other (internal/codexown), "" for
	// a Codex without one.
	socket string
}

type codexInlets struct {
	mu sync.Mutex
	// known are the sessions' ways, by inletSession; versions says of each program file (path,
	// time and size) whether it is new enough, nil while it is asked.
	known    map[string]codexWay
	versions map[string]*bool
	store    *activity.HookStore
	// find is the terminal that holds a conversation, by its record.
	find func(ctx context.Context, idle codexIdle) (string, activity.HookRecord, bool)
	// program is the file of the Codex with process pid, home the CODEX_HOME it was started
	// with ("" for none that is known), and same whether it still runs what is in that file.
	program func(pid int) string
	home    func(pid int) string
	same    func(pid int, program string) bool
	// socket is codexWay's, by the process the hooks name.
	socket func(pid int) string
	// version asks a program for its version.
	version func(ctx context.Context, program string) string
	// changed is told that a session may have become ready.
	changed func()
	// takes is codexTakes; a test shortens it.
	takes time.Duration
	left  codexLeft
}

func newCodexInlets(store *activity.HookStore, changed func()) codexInlets {
	return codexInlets{
		store: store, changed: changed, takes: codexTakes,
		program: codexProgram, home: codexHomeAt, same: codexSame, socket: codexSocket,
		find: func(ctx context.Context, idle codexIdle) (string, activity.HookRecord, bool) {
			at, ok := codexKey(ctx, store, idle)
			if !ok {
				return "", activity.HookRecord{}, false
			}
			record, ok := store.Read(at.key)
			return at.key, record, ok && record.PID == at.pid && record.Conversation == idle.conversation
		},
		version: func(ctx context.Context, program string) string {
			ctx, cancel := context.WithTimeout(ctx, activity.VersionTimeout)
			defer cancel()
			return codexVersion.FindString(sys.Run(ctx, program, []string{"--version"}, sys.Options{
				TimeoutMs: int(activity.VersionTimeout / time.Millisecond), Env: sys.ChildEnv(),
			}).Stdout)
		},
	}
}

// codexProgram is the file the Codex with process pid runs, "" when that is not known.
//
// ⚠ NOT THE codex ON THE AGENT'S PATH, which can be another version: the one in the terminal is
// the one that has to look at its queue.
func codexProgram(pid int) string {
	queue := codexQueue{program: activity.ProgramOf, argv: func(pid int) []string {
		if table, ok := activity.Snapshot(); ok {
			return table.Argv(pid)
		}
		return nil
	}}
	return queue.codexAt(pid)
}

// codexSocket is the socket of the server that process pid is. The hooks run in the server, so
// theirs is the process that a terminal's record names.
func codexSocket(pid int) string {
	table, ok := activity.Snapshot()
	if !ok {
		return ""
	}
	return codexown.SocketOf(table.Argv(pid))
}

func codexHomeAt(pid int) string {
	home, _ := activity.EnvOf(pid, codexHome)
	return home
}

// codexSame is whether process pid still runs what is in the file program: an update puts
// another version there while the old one runs on. Only Linux tells; elsewhere it is taken to be
// the same.
func codexSame(pid int, program string) bool {
	runs, err := os.Stat(filepath.Join("/proc", strconv.Itoa(pid), "exe"))
	if err != nil {
		return runtime.GOOS != "linux"
	}
	file, err := os.Stat(program)
	return err == nil && os.SameFile(runs, file)
}

// codexHomeOf is Codex's home by the transcript its hooks named, "" when that is not in one or
// not written yet: a thread with no transcript cannot be found by another process.
func codexHomeOf(transcript string) string {
	at := strings.LastIndex(transcript, "/sessions/")
	if at <= 0 {
		return ""
	}
	if info, err := os.Stat(transcript); err != nil || !info.Mode().IsRegular() {
		return ""
	}
	return transcript[:at]
}

// ready is the way into conversation in session, when its Codex runs and is new enough. A
// program not asked for its version yet is not ready; changed says when it was.
func (c *codexInlets) ready(ctx context.Context, session, conversation string) (codexWay, bool) {
	c.mu.Lock()
	way, known := c.known[session]
	c.mu.Unlock()
	record, ok := activity.HookRecord{}, false
	if known && way.thread == conversation {
		record, ok = c.store.Read(way.key)
	}
	if !ok || record.PID != way.pid || record.Conversation != conversation || record.Adapter != "codex" {
		idle := codexIdle{conversation: conversation}
		backend, id, _ := strings.Cut(session, ":")
		if backend == "native" {
			idle.native = id
		} else {
			idle.tmux = id
		}
		key, found, ok := c.find(ctx, idle)
		if !ok || found.PID <= 1 || found.Adapter != "codex" {
			return codexWay{}, false
		}
		way = codexWay{key: key, thread: conversation, pid: found.PID, home: codexHomeOf(found.ConversationTranscript), program: c.program(found.PID), transcript: found.ConversationTranscript}
		if way.home == "" || way.program == "" {
			return codexWay{}, false
		}
		if home := c.home(found.PID); filepath.IsAbs(home) {
			way.home = home
		}
		if c.socket != nil {
			way.socket = c.socket(found.PID)
		}
		c.mu.Lock()
		if c.known == nil || len(c.known) >= 1024 {
			c.known = map[string]codexWay{}
		}
		c.known[session] = way
		c.mu.Unlock()
	}
	return way, c.same(way.pid, way.program) && c.newEnough(way.program)
}

func (c *codexInlets) newEnough(program string) bool {
	info, err := os.Stat(program)
	if err != nil {
		return false
	}
	// A package manager may give every version of the file the same time.
	file := fmt.Sprintf("%s\x00%s\x00%d", program, info.ModTime(), info.Size())
	c.mu.Lock()
	defer c.mu.Unlock()
	enough, asked := c.versions[file]
	if asked {
		return enough != nil && *enough
	}
	if c.versions == nil || len(c.versions) >= 64 {
		c.versions = map[string]*bool{}
	}
	c.versions[file] = nil
	go func() {
		// A program that did not say is asked again when its file changes.
		order, ok := semver.CompareStrings(c.version(context.Background(), program), codexInletSince)
		yes := ok && order >= 0
		c.mu.Lock()
		c.versions[file] = &yes
		c.mu.Unlock()
		if yes && c.changed != nil {
			c.changed()
		}
	}()
	return false
}

type codexAnswered struct {
	ID *int `json:"id"`
	// Method is that of a request or a notice of Codex's own, whose ids are not this side's.
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
	Error  json.RawMessage `json:"error"`
}

var (
	errCodexSaidNo = errors.New("Codex refused the request")
	errCodexMany   = errors.New("Codex's queue is longer than it is read")
)

// codexQueued is one submission in a thread's queue.
type codexQueued struct {
	ID       string `json:"id"`
	ClientID string `json:"clientUserMessageId"`
}

// codexServer is one `codex app-server` this agent talks to.
type codexServer struct {
	in      io.WriteCloser
	answers chan codexAnswered
	last    int
}

// write sends one line. An app-server that reads nothing is not waited for longer than ctx.
func (s *codexServer) write(ctx context.Context, line []byte) error {
	wrote := make(chan error, 1)
	go func() {
		_, err := s.in.Write(append(line, '\n'))
		wrote <- err
	}()
	select {
	case err := <-wrote:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ask sends one request and waits for its answer. errCodexSaidNo is a refusal; any other error
// says nothing about whether it was done.
func (s *codexServer) ask(ctx context.Context, method string, params, result any) error {
	s.last++
	line, err := json.Marshal(map[string]any{"id": s.last, "method": method, "params": params})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, codexAnswer)
	defer cancel()
	if err := s.write(ctx, line); err != nil {
		return err
	}
	for {
		select {
		case answer, ok := <-s.answers:
			if !ok {
				return io.ErrUnexpectedEOF
			}
			if answer.Method != "" || answer.ID == nil || *answer.ID != s.last {
				continue
			}
			if len(answer.Error) > 0 {
				return errCodexSaidNo
			}
			if result == nil {
				return nil
			}
			return json.Unmarshal(answer.Result, result)
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (s *codexServer) hello(ctx context.Context) error {
	hello := map[string]any{"clientInfo": map[string]any{"name": "pdmux", "version": "1"}, "capabilities": map[string]any{"experimentalApi": true}}
	if err := s.ask(ctx, "initialize", hello, nil); err != nil {
		return err
	}
	return s.write(ctx, []byte(`{"method":"initialized"}`))
}

// find is the id of the wanted submission in the thread's queue, "" when it is not there.
func (s *codexServer) find(ctx context.Context, thread string, wanted func(codexQueued) bool) (string, error) {
	var cursor *string
	for range 20 {
		var page struct {
			Data       []codexQueued `json:"data"`
			NextCursor *string       `json:"nextCursor"`
		}
		if err := s.ask(ctx, "thread/queue/list", map[string]any{"threadId": thread, "cursor": cursor}, &page); err != nil {
			return "", err
		}
		for _, row := range page.Data {
			if wanted(row) {
				return row.ID, nil
			}
		}
		if page.NextCursor == nil {
			return "", nil
		}
		cursor = page.NextCursor
	}
	return "", errCodexMany
}

// remove takes a submission out of the queue; false is that it was not there any more.
func (s *codexServer) remove(ctx context.Context, thread, id string) (bool, error) {
	var deleted struct {
		Deleted *bool `json:"deleted"`
	}
	if err := s.ask(ctx, "thread/queue/delete", map[string]any{"threadId": thread, "queuedSubmissionId": id}, &deleted); err != nil {
		return false, err
	}
	if deleted.Deleted == nil {
		return false, io.ErrUnexpectedEOF
	}
	return *deleted.Deleted, nil
}

// startCodexServer is the server that Codex shares with no other when way has one, else an
// app-server started for way. stop ends it with whatever it started; one that
// answers may end by itself first, for codexEnds and no longer than ctx.
//
// ⚠ NOTHING HERE WAITS FOR ITS OUTPUT TO CLOSE: a program it left behind can hold that open, and
// the session's lock with it.
func startCodexServer(way codexWay) (server *codexServer, stop func(ctx context.Context, answers bool), err error) {
	if way.socket != "" {
		return dialCodexServer(way.socket)
	}
	command := exec.Command(way.program, "app-server")
	command.Env = sys.EnvWith(sys.ChildEnv(), codexHome, way.home)
	command.Dir = way.home
	ownGroup(command)
	in, err := command.StdinPipe()
	if err != nil {
		return nil, nil, err
	}
	out, err := command.StdoutPipe()
	if err != nil {
		return nil, nil, err
	}
	if err := command.Start(); err != nil {
		return nil, nil, err
	}
	server = &codexServer{in: in, answers: make(chan codexAnswered)}
	stopped := make(chan struct{})
	go func() {
		defer close(server.answers)
		lines := json.NewDecoder(out)
		for {
			var answer codexAnswered
			if lines.Decode(&answer) != nil {
				return
			}
			select {
			case server.answers <- answer:
			case <-stopped:
				// Read on, so that it can end by itself.
			}
		}
	}()
	return server, func(ctx context.Context, answers bool) {
		close(stopped)
		_ = in.Close()
		ended := make(chan struct{})
		go func() {
			defer close(ended)
			// It closes this end of the output too, whoever holds the other.
			_ = command.Wait()
		}()
		if answers {
			select {
			case <-ended:
			case <-ctx.Done():
			case <-time.After(codexEnds):
			}
		}
		endGroup(command)
		select {
		case <-ended:
		case <-time.After(time.Second):
		}
	}, nil
}

// connectCodex is startCodexServer with a server that answers.
//
// ⚠ THE SERVER OF ITS OWN CAN BE OUT OF REACH WHILE IT RUNS: whatever cleans /tmp takes the link
// to its socket away. The queue is in the home, any app-server reaches it there, and Codex looks
// at it within ten seconds. That is no second try: before the greeting nothing is handed over.
func connectCodex(ctx context.Context, way codexWay) (*codexServer, func(ctx context.Context, answers bool), error) {
	for {
		server, stop, err := startCodexServer(way)
		if err == nil {
			greeting, cancel := ctx, context.CancelFunc(func() {})
			if way.socket != "" {
				greeting, cancel = context.WithTimeout(ctx, codexDials)
			}
			err = server.hello(greeting)
			cancel()
			if err == nil {
				return server, stop, nil
			}
			stop(ctx, false)
		}
		if way.socket == "" {
			return nil, nil, err
		}
		way.socket = ""
	}
}

// give queues text in the thread of way and says what became of it (local.Inlet…). It ends with
// ctx. What it could not find out by then is left to the sweep (inlet_codex_left.go). shows is
// asked right before the text goes: whether the terminal still shows that thread.
func (c *codexInlets) give(ctx context.Context, way codexWay, id, text string, shows func() bool) string {
	// A dispatch that was called off still takes out again what it added.
	last, cancel := context.WithTimeout(context.WithoutCancel(ctx), c.takes+3*codexAnswer)
	defer cancel()
	if deadline, ok := ctx.Deadline(); ok {
		var end context.CancelFunc
		last, end = context.WithDeadline(last, deadline)
		defer end()
	}
	calledOff := context.AfterFunc(ctx, func() { time.AfterFunc(codexReserve, cancel) })
	defer calledOff()
	given := codexGiven{At: time.Now().UnixMilli(), Program: way.program, Home: way.home, Thread: way.thread, Transcript: way.transcript, Socket: way.socket}
	if info, err := os.Stat(way.transcript); err == nil {
		given.From = info.Size()
	}
	outcome := c.hand(ctx, last, way, id, text, given, shows)
	defer c.left.release(id)
	if outcome == local.InletUnsure {
		outcome, _ = c.recover(last, way, id, given.From)
	}
	if outcome != local.InletUnsure {
		// One that cannot be dropped is looked for once more, and not found.
		_ = c.left.drop(id)
		return outcome
	}
	select {
	case c.left.kick <- struct{}{}:
	default:
	}
	return outcome
}

// hand is give's one try with one app-server. ctx is for handing over, last for taking the text
// out again.
func (c *codexInlets) hand(ctx, last context.Context, way codexWay, id, text string, given codexGiven, shows func() bool) string {
	if deadline, ok := ctx.Deadline(); ok {
		deadline = deadline.Add(-codexReserve)
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, deadline)
		defer cancel()
	}
	server, stop, err := connectCodex(ctx, way)
	if err != nil {
		return local.InletGone
	}
	answers := false
	defer func() { stop(last, answers) }()
	if c.left.add(id, given) != nil {
		return local.InletLater
	}
	// ⚠ AGAIN, AND LAST: a server still has a conversation that the person left with /new, and
	// would run the text there with nobody seeing it.
	if !shows() {
		answers = true
		return local.InletGone
	}
	until := time.Now().Add(c.takes)
	var added struct {
		QueuedSubmission codexQueued `json:"queuedSubmission"`
	}
	err = server.ask(ctx, "thread/queue/add", map[string]any{
		"threadId":            way.thread,
		"input":               []any{map[string]any{"type": "text", "text": text, "text_elements": []any{}}},
		"clientUserMessageId": id,
	}, &added)
	queued := added.QueuedSubmission.ID
	switch {
	case errors.Is(err, errCodexSaidNo):
		answers = true
		return local.InletGone
	case err != nil || queued == "":
		return local.InletUnsure
	}
	for time.Now().Before(until) && ctx.Err() == nil {
		found, err := server.find(ctx, way.thread, func(row codexQueued) bool { return row.ID == queued })
		if err == nil && found == "" {
			answers = true
			return local.InletTaken
		} else if err != nil && !errors.Is(err, errCodexSaidNo) && !errors.Is(err, errCodexMany) {
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(codexListEvery):
		}
	}
	// One that hangs here leaves the other half of the time to recover.
	if deadline, ok := last.Deadline(); ok {
		var cancel context.CancelFunc
		last, cancel = context.WithTimeout(last, time.Until(deadline)/2)
		defer cancel()
	}
	deleted, err := server.remove(last, way.thread, queued)
	answers = err == nil
	switch {
	case err != nil:
		return local.InletUnsure
	case deleted:
		return local.InletLater
	}
	return local.InletTaken
}
