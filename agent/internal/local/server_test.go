//go:build linux || darwin

package local

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// shortDir is a folder with a short path: a unix socket's path is at most 104
// bytes on macOS, and a test's temp folder can be longer than that.
func shortDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "pdl")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return filepath.Join(dir, "state")
}

type served struct {
	path   string
	calls  atomic.Int32
	peers  chan Peer
	cancel context.CancelFunc
	done   chan struct{}
}

func serve(t *testing.T, handler Handler, options Options) *served {
	t.Helper()
	s := &served{path: filepath.Join(shortDir(t), SocketName), peers: make(chan Peer, 16), done: make(chan struct{})}
	wrapped := func(ctx context.Context, peer Peer, request Request) Response {
		s.calls.Add(1)
		s.peers <- peer
		return handler(ctx, peer, request)
	}
	server, err := Listen(s.path, wrapped, options)
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	go func() { defer close(s.done); server.Serve(ctx) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-s.done:
		case <-time.After(5 * time.Second):
			t.Error("Serve did not return")
		}
	})
	return s
}

func ok(context.Context, Peer, Request) Response { return Response{Code: CodeOK} }

// raw sends bytes as they are and reads one answer.
func raw(t *testing.T, path string, payload []byte, closeWrite bool) Response {
	t.Helper()
	conn, err := net.Dial("unix", path)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	if len(payload) > 0 {
		if _, err := conn.Write(payload); err != nil && !errors.Is(err, net.ErrClosed) {
			// The agent may close a too-large request before reading it all.
			t.Logf("write: %v", err)
		}
	}
	if closeWrite {
		conn.(*net.UnixConn).CloseWrite()
	}
	var response Response
	if err := json.NewDecoder(conn).Decode(&response); err != nil {
		t.Fatalf("reading the answer: %v", err)
	}
	return response
}

func TestSocketModes(t *testing.T) {
	t.Run("[TC-PDAGENT-179] the folder is 0700, the socket 0600, and the socket goes with the agent", func(t *testing.T) {
		s := serve(t, ok, Options{})
		folder, err := os.Stat(filepath.Dir(s.path))
		if err != nil {
			t.Fatal(err)
		}
		if folder.Mode().Perm() != 0o700 {
			t.Errorf("folder mode %o, want 700", folder.Mode().Perm())
		}
		socket, err := os.Lstat(s.path)
		if err != nil {
			t.Fatal(err)
		}
		if socket.Mode()&os.ModeSocket == 0 || socket.Mode().Perm() != 0o600 {
			t.Errorf("socket mode %v, want a socket at 600", socket.Mode())
		}
		s.cancel()
		<-s.done
		if _, err := os.Lstat(s.path); !os.IsNotExist(err) {
			t.Errorf("the socket outlived the server: %v", err)
		}
	})

	t.Run("[TC-PDAGENT-179] replaces a dead agent's socket, leaves a live one and never deletes a file", func(t *testing.T) {
		s := serve(t, ok, Options{})
		if _, err := Listen(s.path, ok, Options{}); err == nil || !strings.Contains(err.Error(), "already listens") {
			t.Fatalf("a second agent took a live socket: %v", err)
		}
		if response, err := Ask(context.Background(), s.path, Request{Op: "claimCheck"}); err != nil || response.Code != CodeOK {
			t.Fatalf("the first agent stopped answering: %v %v", response, err)
		}

		dir := shortDir(t)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		stale := filepath.Join(dir, SocketName)
		dead, err := net.ListenUnix("unix", &net.UnixAddr{Name: stale, Net: "unix"})
		if err != nil {
			t.Fatal(err)
		}
		dead.SetUnlinkOnClose(false)
		dead.Close()
		server, err := Listen(stale, ok, Options{})
		if err != nil {
			t.Fatalf("a dead socket was not replaced: %v", err)
		}
		server.Close()

		file := filepath.Join(dir, "not-a-socket")
		if err := os.WriteFile(file, []byte("keep"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Listen(file, ok, Options{}); err == nil {
			t.Fatal("Listen took a path that holds a file")
		}
		if data, _ := os.ReadFile(file); string(data) != "keep" {
			t.Fatal("the file was touched")
		}
	})
}

func TestPeer(t *testing.T) {
	t.Run("[TC-PDAGENT-180] answers the agent's own user, and names the calling process", func(t *testing.T) {
		s := serve(t, ok, Options{})
		if response, err := Ask(context.Background(), s.path, Request{Op: "claimCheck"}); err != nil || response.Code != CodeOK {
			t.Fatalf("Ask: %v %v", response, err)
		}
		peer := <-s.peers
		if peer.UID != os.Getuid() || peer.PID != os.Getpid() {
			t.Errorf("peer %+v, want uid %d pid %d", peer, os.Getuid(), os.Getpid())
		}
	})

	t.Run("[TC-PDAGENT-180] refuses another user before reading the request", func(t *testing.T) {
		other := os.Getuid() + 1
		s := serve(t, ok, Options{UID: &other})
		response, err := Ask(context.Background(), s.path, Request{Op: "claimCheck"})
		if err != nil {
			t.Fatal(err)
		}
		if response.Code != CodePeerRefused {
			t.Errorf("code %q, want %q", response.Code, CodePeerRefused)
		}
		if s.calls.Load() != 0 {
			t.Error("the handler ran for another user")
		}
	})

	t.Run("[TC-PDAGENT-247] a caller refused before its request is read gets the refusal, not a broken pipe", func(t *testing.T) {
		// The order is made certain, not left to chance: a request larger than the socket can
		// hold fills it, so the write is still going when the agent answers and closes, and fails.
		other := os.Getuid() + 1
		s := serve(t, ok, Options{UID: &other})
		for i := 0; i < 3; i++ {
			response, err := Ask(context.Background(), s.path, Request{Op: "claimCheck", Session: strings.Repeat("x", 8<<20)})
			if err != nil {
				t.Fatalf("try %d: %v", i, err)
			}
			if response.Code != CodePeerRefused {
				t.Errorf("try %d: code %q, want %q", i, response.Code, CodePeerRefused)
			}
		}
		if s.calls.Load() != 0 {
			t.Error("the handler ran for another user")
		}
	})
}

func TestBounds(t *testing.T) {
	t.Run("[TC-PDAGENT-181] refuses a request past the size cap, unreadable JSON and a missing operation, without handling them", func(t *testing.T) {
		s := serve(t, ok, Options{})
		big, _ := json.Marshal(Request{Op: "claimCheck", Session: strings.Repeat("x", MaxRequestBytes)})
		if got := raw(t, s.path, big, true).Code; got != CodeRequestTooLarge {
			t.Errorf("too large: %q", got)
		}
		if got := raw(t, s.path, []byte("{not json"), true).Code; got != CodeRequestInvalid {
			t.Errorf("not JSON: %q", got)
		}
		if got := raw(t, s.path, []byte(`{"op":"claim set"}`), true).Code; got != CodeRequestInvalid {
			t.Errorf("bad op: %q", got)
		}
		if s.calls.Load() != 0 {
			t.Errorf("the handler ran %d time(s)", s.calls.Load())
		}
		// Just under the cap is read.
		fits, _ := json.Marshal(Request{Op: "claimCheck", Session: strings.Repeat("x", MaxRequestBytes-64)})
		if got := raw(t, s.path, fits, true).Code; got != CodeOK {
			t.Errorf("a request under the cap: %q", got)
		}
	})

	t.Run("[TC-PDAGENT-182] ends a caller that sends nothing, and a handler past its deadline, in time", func(t *testing.T) {
		slow := func(ctx context.Context, _ Peer, _ Request) Response {
			select {
			case <-ctx.Done():
			case <-time.After(10 * time.Second):
			}
			return Response{Code: CodeOK}
		}
		s := serve(t, slow, Options{ReadTimeout: 150 * time.Millisecond, HandleTimeout: 200 * time.Millisecond})
		started := time.Now()
		if got := raw(t, s.path, nil, false).Code; got != CodeRequestTimeout {
			t.Errorf("silent caller: %q", got)
		}
		if elapsed := time.Since(started); elapsed > time.Second {
			t.Errorf("a silent caller held the endpoint for %s", elapsed)
		}
		started = time.Now()
		response, err := Ask(context.Background(), s.path, Request{Op: "claimCheck"})
		if err != nil || response.Code != CodeTimeout {
			t.Errorf("slow handler: %v %v", response, err)
		}
		if elapsed := time.Since(started); elapsed > 2*time.Second {
			t.Errorf("a slow handler held the caller for %s", elapsed)
		}
	})

	t.Run("[TC-PDAGENT-182] tells the caller past the last slot to retry", func(t *testing.T) {
		release := make(chan struct{})
		held := make(chan struct{}, Slots)
		hold := func(context.Context, Peer, Request) Response {
			held <- struct{}{}
			<-release
			return Response{Code: CodeOK}
		}
		s := serve(t, hold, Options{})
		answers := make(chan string, Slots)
		for i := 0; i < Slots; i++ {
			go func() {
				response, _ := Ask(context.Background(), s.path, Request{Op: "claimCheck"})
				answers <- response.Code
			}()
		}
		for i := 0; i < Slots; i++ {
			select {
			case <-held:
			case <-time.After(5 * time.Second):
				close(release)
				t.Fatalf("only %d of %d callers reached the handler", i, Slots)
			}
		}
		response, err := Ask(context.Background(), s.path, Request{Op: "claimCheck"})
		if err != nil || response.Code != CodeBusy {
			t.Errorf("past the last slot: %v %v", response, err)
		}
		close(release)
		for i := 0; i < Slots; i++ {
			select {
			case code := <-answers:
				if code != CodeOK {
					t.Errorf("a held caller got %q", code)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("a held caller got no answer")
			}
		}
	})

	t.Run("[TC-PDCOORD-371] a message of a chat is taken while every slot waits", func(t *testing.T) {
		release := make(chan struct{})
		held := make(chan struct{}, Slots)
		s := serve(t, func(_ context.Context, _ Peer, request Request) Response {
			if request.Op != OpConversationReport {
				held <- struct{}{}
				<-release
			}
			return Response{Code: CodeOK}
		}, Options{})
		go func() {
			for {
				select {
				case <-s.peers:
				case <-s.done:
					return
				}
			}
		}()
		answers := make(chan string, Slots)
		for i := 0; i < Slots; i++ {
			go func() {
				response, _ := Ask(context.Background(), s.path, Request{Op: "claimCheck"})
				answers <- response.Code
			}()
		}
		for i := 0; i < Slots; i++ {
			<-held
		}
		// More than the room beside the slots: each gives its place back.
		for i := 0; i < 2*QuickSlots; i++ {
			for op, want := range map[string]string{OpConversationReport: CodeOK, "claimCheck": CodeBusy, OpInlet: CodeBusy} {
				if response, err := Ask(context.Background(), s.path, Request{Op: op}); err != nil || response.Code != want {
					t.Fatalf("%s: %v %v, want %s", op, response, err, want)
				}
			}
		}
		close(release)
		for i := 0; i < Slots; i++ {
			select {
			case code := <-answers:
				if code != CodeOK {
					t.Errorf("a held caller got %q", code)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("a held caller got no answer")
			}
		}
	})

	t.Run("[TC-PDAGENT-182] says unreachable when no agent listens", func(t *testing.T) {
		_, err := Ask(context.Background(), filepath.Join(shortDir(t), SocketName), Request{Op: "claimCheck"})
		if !errors.Is(err, ErrUnreachable) {
			t.Errorf("err %v, want ErrUnreachable", err)
		}
	})
}
