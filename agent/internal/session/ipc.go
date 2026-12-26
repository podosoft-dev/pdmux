package session

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/semver"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

type endpoint struct {
	Protocol int    `json:"protocol"`
	Address  string `json:"address"`
	Secret   string `json:"secret"`
	Version  string `json:"version"`
}

// Client contains paths, not server credentials. Reading a list never starts an
// engine; only an explicit create/attach operation may ensure one exists.
//
// The engine normally serves from Root. When an older engine there still runs
// programs, a newer one starts in a slot under Root (engines.go) and takes the
// new sessions, while the older one keeps its own until they end.
type Client struct {
	Root       string
	Executable string
	Version    string
	startMu    sync.Mutex
	// start launches an engine serving dir. Nil runs the cached agent
	// executable as `session serve --root dir`; tests serve in process.
	start func(ctx context.Context, dir string) error
}

func scanner(connection io.Reader) *bufio.Scanner {
	s := bufio.NewScanner(connection)
	s.Buffer(make([]byte, 4096), MaxPacketBytes)
	return s
}
func readRequest(s *bufio.Scanner) (Request, error) {
	var r Request
	if !s.Scan() {
		if s.Err() != nil {
			return r, s.Err()
		}
		return r, io.EOF
	}
	err := json.Unmarshal(s.Bytes(), &r)
	if err == nil && r.Protocol != Protocol {
		err = fmt.Errorf("SESSION_PROTOCOL_UNSUPPORTED")
	}
	return r, err
}
func readReply(s *bufio.Scanner) (Reply, error) {
	var r Reply
	if !s.Scan() {
		if s.Err() != nil {
			return r, s.Err()
		}
		return r, io.EOF
	}
	err := json.Unmarshal(s.Bytes(), &r)
	if err == nil && r.Protocol != Protocol {
		err = fmt.Errorf("SESSION_PROTOCOL_UNSUPPORTED")
	}
	if err == nil && r.Error != "" {
		err = fmt.Errorf("%s", r.Error)
	}
	return r, err
}
func sendReply(connection net.Conn, reply Reply) error {
	reply.Protocol = Protocol
	_ = connection.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return json.NewEncoder(connection).Encode(reply)
}

func Serve(ctx context.Context, root, version string, spawn Factory) error {
	return ServeWithSpawn(ctx, root, version, spawn.spawner())
}

// ServeWithSpawn is Serve for a spawner that sets per-session environment.
func ServeWithSpawn(ctx context.Context, root, version string, spawn Spawner) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if err := secureDirectory(root); err != nil {
		return err
	}
	unlock, err := lockEngine(root)
	if err != nil {
		return err
	}
	defer unlock()
	// Before this engine reads its own restore record: engines that stopped
	// hand theirs over, so a restart brings back a retired engine's shells too.
	adoptRetired(root, sys.BootID())
	listener, address, err := listen(root)
	if err != nil {
		return err
	}
	defer listener.Close()
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return err
	}
	metadata := endpoint{Protocol: Protocol, Address: address, Secret: hex.EncodeToString(secret[:]), Version: version}
	bytes, _ := json.Marshal(metadata)
	file := filepath.Join(root, "endpoint.json")
	temporary, err := os.CreateTemp(root, ".endpoint-")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(bytes); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	if err := secureFile(temporary.Name()); err != nil {
		return err
	}
	if err := os.Rename(temporary.Name(), file); err != nil {
		return err
	}
	defer os.Remove(file)
	engine := NewEngineWithSpawn(spawn)
	engine.EnableRestore(root, sys.BootID(), nil)
	defer engine.Close()
	go func() { <-ctx.Done(); engine.MarkClosing(); _ = listener.Close() }()
	stopIdle := make(chan struct{})
	defer close(stopIdle)
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		refreshed := time.Now()
		for {
			select {
			case <-stopIdle:
				return
			case now := <-ticker.C:
				if engine.Idle(now) {
					_ = listener.Close()
					return
				}
				// A shell's directory changes as the person works; keep the
				// record close enough that a reboot reopens it where they were.
				if now.Sub(refreshed) >= restoreRefreshInterval {
					refreshed = now
					engine.RefreshRestore()
				}
			}
		}
	}()
	for {
		connection, err := listener.Accept()
		if err != nil {
			if ctx.Err() != nil || engine.Idle(time.Now()) {
				return nil
			}
			return err
		}
		go serveConnection(connection, metadata, engine, cancel)
	}
}

func serveConnection(connection net.Conn, metadata endpoint, engine *Engine, shutdown func()) {
	defer connection.Close()
	_ = connection.SetReadDeadline(time.Now().Add(5 * time.Second))
	input := scanner(connection)
	r, err := readRequest(input)
	if err != nil || subtle.ConstantTimeCompare([]byte(r.Auth), []byte(metadata.Secret)) != 1 {
		return
	}
	_ = connection.SetReadDeadline(time.Time{})
	if r.Action == "create" || r.Action == "attach" || r.Action == "ensure" {
		view, info, err := engine.Open(r)
		if err != nil {
			_ = sendReply(connection, Reply{Type: "error", Error: err.Error()})
			return
		}
		defer view.Close()
		if sendReply(connection, Reply{Type: "ready", Info: &info, Version: metadata.Version, Mouse: true}) != nil {
			return
		}
		finished := make(chan struct{})
		go func() {
			defer close(finished)
			defer connection.Close()
			for {
				next, err := readRequest(input)
				if err != nil {
					return
				}
				if err := view.Apply(next); err != nil {
					view.engine.mu.Lock()
					view.offer(Reply{Type: "error", Error: err.Error()})
					view.engine.mu.Unlock()
				}
			}
		}()
		view.replies(finished, func(reply Reply) bool { return sendReply(connection, reply) == nil })
		return
	}
	reply := Reply{Type: "result", Version: metadata.Version}
	switch r.Action {
	case "ping":
	case "shutdown":
		err = engine.StopIdle()
	case "list":
		if r.Activity {
			reply.Sessions = engine.ListWithActivity()
		} else {
			reply.Sessions = engine.List()
		}
	case "tail":
		var info Info
		info, reply.Lines, reply.Drawn, err = engine.Tail(r.ID)
		if err == nil {
			reply.Info = &info
		}
	case "send":
		var info Info
		info, err = engine.Send(r.ID, r.Data, r.Send)
		if err == nil {
			reply.Info = &info
		}
	case "notices":
		reply.Notices, reply.NoticeSeq, reply.NoticeEpoch, reply.NoticesDropped = engine.Notices(r.After)
	case "history":
		reply.Lines, reply.ScreenOnly, err = engine.History(r.ID)
	case "terminate":
		err = engine.Terminate(r.ID)
	case "end-untyped":
		err = engine.EndUntyped(r.ID)
	case "rename":
		var info Info
		info, err = engine.Rename(r.ID, r.Name)
		if err == nil {
			reply.Info = &info
		}
	default:
		err = fmt.Errorf("INVALID_SESSION_ACTION")
	}
	if err != nil {
		reply.Error = err.Error()
	}
	_ = sendReply(connection, reply)
	if r.Action == "shutdown" && err == nil {
		shutdown()
	}
}

// restoreRefreshInterval is how often live sessions' directories are copied into
// restore.json. Reading /proc/<pid>/cwd is a readlink per session.
const restoreRefreshInterval = 30 * time.Second

// Close ends every shell and settles the restore record. Nothing writes that record afterwards.
//
// ⚠ IT DOES NOT WAIT FOR THE SHELLS, which may take killGrace to end. What each session's
// entry becomes is known here already, so it is written here: left to the moment a shell
// ends, it was written after Serve had returned, when the folder was no longer this engine's
// (the next engine may read it by then, and a test's folder could not be removed).
func (e *Engine) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.markClosing()
	var gone []string
	for id, s := range e.sessions {
		if s.terminated {
			gone = append(gone, id)
		}
		s.process.Kill()
	}
	e.restore.close(gone)
}

func (c *Client) connectAt(ctx context.Context, dir string, request Request) (net.Conn, *bufio.Scanner, error) {
	bytes, err := os.ReadFile(filepath.Join(dir, "endpoint.json"))
	if err != nil {
		return nil, nil, fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")
	}
	var metadata endpoint
	if json.Unmarshal(bytes, &metadata) != nil || len(metadata.Secret) != 64 {
		return nil, nil, fmt.Errorf("SESSION_ENGINE_METADATA_INVALID")
	}
	if metadata.Protocol != Protocol {
		return nil, nil, fmt.Errorf("SESSION_PROTOCOL_UNSUPPORTED")
	}
	connection, err := dial(ctx, metadata.Address)
	if err != nil {
		return nil, nil, fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")
	}
	request.Protocol = Protocol
	request.Auth = metadata.Secret
	_ = connection.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := json.NewEncoder(connection).Encode(request); err != nil {
		connection.Close()
		return nil, nil, err
	}
	_ = connection.SetReadDeadline(time.Now().Add(5 * time.Second))
	return connection, scanner(connection), nil
}

func (c *Client) requestAt(ctx context.Context, dir string, r Request) (Reply, error) {
	connection, input, err := c.connectAt(ctx, dir, r)
	if err != nil {
		return Reply{}, err
	}
	defer connection.Close()
	if r.Action != "list" {
		return readReply(input)
	}
	// An engine that hangs answers nothing for as long as the read may take. Listing changes
	// nothing, so whoever gave up need not wait for that, and is told what a connection that was
	// given up tells.
	defer context.AfterFunc(ctx, func() { connection.Close() })()
	reply, err := readReply(input)
	if err != nil && ctx.Err() != nil {
		return Reply{}, fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")
	}
	return reply, err
}

// request asks the engine in Root, the one the legacy name catalog belongs to.
func (c *Client) request(ctx context.Context, r Request) (Reply, error) {
	return c.requestAt(ctx, c.Root, r)
}

func (c *Client) Ensure(ctx context.Context) error {
	_, err := c.ensure(ctx)
	return err
}

// ensure returns the directory of an engine at least as new as this client,
// starting one when there is none. Older engines with nothing running stop; an
// older engine that still runs programs keeps them, takes no new sessions, and
// stops by itself once they end.
func (c *Client) ensure(ctx context.Context) (string, error) {
	c.startMu.Lock()
	defer c.startMu.Unlock()
	// Serialize upgrade/start across the network agent and local CLI processes.
	unlockStart, err := c.lockClient(ctx, "engine-start.lock")
	if err != nil {
		return "", err
	}
	defer unlockStart()
	engines, err := c.running(ctx)
	if err != nil {
		return "", err
	}
	current, currentVersion := "", ""
	rootBusy := false
	for _, e := range engines {
		if newer, valid := semver.CompareStrings(c.Version, e.version); valid && newer > 0 {
			// StopIdle is atomic with Open: a busy engine always keeps its PTYs.
			if _, err := c.requestAt(ctx, e.dir, Request{Action: "shutdown"}); err != nil {
				if err.Error() != "SESSION_ENGINE_BUSY" {
					return "", err
				}
				rootBusy = rootBusy || e.dir == c.Root
				continue
			}
			if err := waitStopped(ctx, e.dir); err != nil {
				return "", err
			}
			continue
		}
		if current == "" || newerVersion(e.version, currentVersion) {
			current, currentVersion = e.dir, e.version
		}
	}
	if current != "" {
		return current, nil
	}
	dir := c.Root
	if rootBusy {
		if dir, err = newSlot(c.Root); err != nil {
			return "", err
		}
	}
	if err := secureDirectory(dir); err != nil {
		return "", err
	}
	start := c.start
	if start == nil {
		start = c.startExecutable
	}
	if err := start(ctx, dir); err != nil {
		return "", err
	}
	deadline := time.NewTimer(8 * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-deadline.C:
			return "", fmt.Errorf("SESSION_ENGINE_START_TIMEOUT")
		case <-ticker.C:
			if _, err := c.requestAt(ctx, dir, Request{Action: "ping"}); err == nil {
				return dir, nil
			}
		}
	}
}

// waitStopped waits until the engine in dir has released its lock. The engine
// removes its endpoint before releasing the lock; do not let its deferred
// cleanup remove a replacement engine's endpoint.
func waitStopped(ctx context.Context, dir string) error {
	for {
		unlock, err := lockEngine(dir)
		if err == nil {
			unlock()
			return nil
		}
		if err.Error() != "SESSION_ENGINE_ALREADY_RUNNING" {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func (c *Client) startExecutable(_ context.Context, dir string) error {
	path, err := c.cachedExecutable()
	if err != nil {
		return err
	}
	command := exec.Command(path, "session", "serve", "--root", dir)
	command.Env = engineEnvironment(os.Environ())
	detach(command)
	if err := command.Start(); err != nil {
		return err
	}
	go func() { _ = command.Wait() }()
	return nil
}

func engineEnvironment(environment []string) []string {
	result := make([]string, 0, len(environment))
	for _, value := range environment {
		name, _, _ := strings.Cut(value, "=")
		switch name {
		case "PDMUX_TOKEN", "PDMUX_SERVER", "PDMUX_CONFIG", "PDMUX_DESKTOP_AGENT", "PDMUX_RESTART", "TMUX":
			continue
		}
		result = append(result, value)
	}
	return result
}

func (c *Client) cachedExecutable() (string, error) {
	path := c.Executable
	if path == "" {
		path, _ = os.Executable()
		// A Go test binary run as `session serve` runs its tests again, which
		// start another engine the same way, without end.
		if base := strings.TrimSuffix(filepath.Base(path), ".exe"); strings.HasSuffix(base, ".test") {
			return "", fmt.Errorf("SESSION_ENGINE_EXECUTABLE_INVALID")
		}
	}
	bytes, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	hash := sha256.Sum256(bytes)
	directory := filepath.Join(c.Root, "engines", hex.EncodeToString(hash[:]))
	if err := secureDirectory(directory); err != nil {
		return "", err
	}
	name := filepath.Join(directory, "pdmux-agent"+executableSuffix())
	if existing, err := os.ReadFile(name); err == nil && sha256.Sum256(existing) == hash {
		return name, nil
	}
	file, err := os.CreateTemp(directory, ".engine-")
	if err != nil {
		return "", err
	}
	temporary := file.Name()
	defer os.Remove(temporary)
	if err := file.Chmod(0o700); err != nil {
		file.Close()
		return "", err
	}
	if _, err := file.Write(bytes); err != nil {
		file.Close()
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	if err := secureFile(temporary); err != nil {
		return "", err
	}
	if err := os.Rename(temporary, name); err != nil {
		return "", err
	}
	return name, nil
}

type Attachment struct {
	Info Info
	// Version is the agent version of the engine that serves the session.
	Version string
	// Mouse is whether that engine takes the `mouse` action.
	Mouse      bool
	connection net.Conn
	mu         sync.Mutex
	replies    chan Reply
	done       chan struct{}
	once       sync.Once
}

func (c *Client) attachAt(ctx context.Context, dir string, request Request) (*Attachment, error) {
	connection, input, err := c.connectAt(ctx, dir, request)
	if err != nil {
		return nil, err
	}
	ready, err := readReply(input)
	if err != nil {
		connection.Close()
		return nil, err
	}
	if ready.Protocol != Protocol || ready.Info == nil {
		connection.Close()
		return nil, fmt.Errorf("SESSION_PROTOCOL_UNSUPPORTED")
	}
	_ = connection.SetReadDeadline(time.Time{})
	a := &Attachment{Info: *ready.Info, Version: ready.Version, Mouse: ready.Mouse, connection: connection, replies: make(chan Reply, 1), done: make(chan struct{})}
	go func() {
		defer close(a.replies)
		defer a.Close()
		for {
			reply, err := readReply(input)
			if err != nil {
				if reply.Error == "" {
					reply = Reply{Type: "error", Error: "SESSION_CONNECTION_LOST"}
				}
				select {
				case a.replies <- reply:
				case <-a.done:
				}
				return
			}
			select {
			case a.replies <- reply:
			case <-a.done:
				return
			}
			if reply.Type == "exit" || reply.Type == "error" {
				return
			}
		}
	}()
	return a, nil
}

func (a *Attachment) Replies() <-chan Reply { return a.replies }
func (a *Attachment) Send(request Request) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	request.Protocol = Protocol
	_ = a.connection.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return json.NewEncoder(a.connection).Encode(request)
}
func (a *Attachment) Close() { a.once.Do(func() { close(a.done); _ = a.connection.Close() }) }
