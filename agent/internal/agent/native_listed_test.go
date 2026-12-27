//go:build !windows

package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"golang.org/x/sys/unix"
)

// engineAt serves a session engine in root until the test ends, and returns a client of it.
func engineAt(t *testing.T, root string) (*nativeSession.Client, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = nativeSession.Serve(ctx, root, "0.1.0-spec", func(int, int, string) (nativeSession.Process, error) { return newFakePty(), nil })
	}()
	stop := func() { cancel(); <-done }
	t.Cleanup(stop)
	client := &nativeSession.Client{Root: root, Version: "0.1.0-spec"}
	waitUntil(t, "the engine", func() bool {
		_, err := client.Request(ctx, nativeSession.Request{Action: "ping"})
		return err == nil
	})
	return client, stop
}

// [TC-PDCOORD-199] A beat says that it names every native session only when the engine
// answered for it: the server ends what belongs to the ones it does not name.
func TestNativeListed(t *testing.T) {
	read := func(t *testing.T, client *nativeSession.Client, protocolVersion int32) protocol.Heartbeat {
		t.Helper()
		h := start(t, func(options *Options) { options.NativeSessions = client })
		h.agent.nativeProtocol.Store(protocolVersion)
		return collect.Heartbeat(context.Background(), h.agent.Config(), h.agent.deps)
	}
	natives := func(beat protocol.Heartbeat) (ids []string) {
		for _, session := range beat.Sessions {
			if session.SessionID != nil {
				ids = append(ids, *session.SessionID)
			}
		}
		return ids
	}
	listed := func(beat protocol.Heartbeat) bool { return beat.NativeListed != nil && *beat.NativeListed }

	t.Run("[TC-PDCOORD-199] with a session and after the last one ended, and not once the engine is gone", func(t *testing.T) {
		client, stop := engineAt(t, t.TempDir())
		attachment, err := client.Attach(context.Background(), nativeSession.Request{Action: "create", Name: "only", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		id := attachment.Info.ID
		attachment.Close()
		if beat := read(t, client, 1); !listed(beat) || strings.Join(natives(beat), ",") != id {
			t.Errorf("one session: listed %v, %v", beat.NativeListed, natives(beat))
		}
		if _, err := client.Request(context.Background(), nativeSession.Request{Action: "terminate", ID: id}); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "the session to end", func() bool {
			reply, err := client.Request(context.Background(), nativeSession.Request{Action: "list"})
			return err == nil && len(reply.Sessions) == 0
		})
		if beat := read(t, client, 1); !listed(beat) || len(natives(beat)) != 0 {
			t.Errorf("none left: listed %v, %v", beat.NativeListed, natives(beat))
		}
		// A server that has not asked for native sessions gets none, and no word on them.
		if beat := read(t, client, 0); beat.NativeListed != nil {
			t.Errorf("not asked for: listed %v", *beat.NativeListed)
		}
		stop()
		if beat := read(t, client, 1); beat.NativeListed != nil {
			t.Errorf("the engine is gone: listed %v", *beat.NativeListed)
		}
	})

	t.Run("[TC-PDCOORD-200] not while an older engine that may hold sessions does not answer, whatever the new one names", func(t *testing.T) {
		root := t.TempDir()
		client, _ := engineAt(t, root)
		slot := filepath.Join(root, "slots", strings.Repeat("ab", 12))
		if err := os.MkdirAll(slot, 0o700); err != nil {
			t.Fatal(err)
		}
		// The older engine, as one that stalls or comes back: says gives each connection's answer.
		// "" breaks the connection off, which the client's list passes over without a word.
		listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(shortLocalDir(t), "s.sock"), Net: "unix"})
		if err != nil {
			t.Fatal(err)
		}
		listener.SetUnlinkOnClose(false)
		defer listener.Close()
		var asked atomic.Int32
		var says atomic.Value
		says.Store(func(int32) string { return "" })
		go func() {
			for {
				connection, err := listener.Accept()
				if err != nil {
					return
				}
				if answer := says.Load().(func(int32) string)(asked.Add(1)); answer != "" {
					_, _ = bufio.NewReader(connection).ReadString('\n')
					_, _ = connection.Write([]byte(answer + "\n"))
				}
				connection.Close()
			}
		}()
		endpoint, _ := json.Marshal(map[string]any{"protocol": nativeSession.Protocol, "address": listener.Addr().String(), "secret": strings.Repeat("0", 64), "version": "0.1.0-old"})
		if err := os.WriteFile(filepath.Join(slot, "endpoint.json"), endpoint, 0o600); err != nil {
			t.Fatal(err)
		}
		// partial is the list's own word, read past the beat's bounds.
		partial := func() bool {
			t.Helper()
			reply, err := client.Request(context.Background(), nativeSession.Request{Action: "list"})
			if err != nil {
				t.Fatal(err)
			}
			return reply.Partial
		}
		if beat := read(t, client, 1); beat.NativeListed == nil || *beat.NativeListed || len(natives(beat)) != 0 {
			t.Errorf("a slot did not answer: listed %v, %v", beat.NativeListed, natives(beat))
		}
		// The same with a session of the engine that does answer: what the beat names is not all there is.
		attachment, err := client.Attach(context.Background(), nativeSession.Request{Action: "create", Name: "new", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		attachment.Close()
		if beat := read(t, client, 1); beat.NativeListed == nil || *beat.NativeListed || len(natives(beat)) != 1 {
			t.Errorf("one engine answered and one did not: listed %v, %v", beat.NativeListed, natives(beat))
		}
		says.Store(func(int32) string { return `{"protocol":1,"sessions":[]}` })
		if beat := read(t, client, 1); !listed(beat) || len(natives(beat)) != 1 {
			t.Errorf("an older engine that has none: listed %v, %v", beat.NativeListed, natives(beat))
		}
		// No time left is not "nothing there".
		expired, cancel := context.WithCancel(context.Background())
		cancel()
		if reply, err := client.Request(expired, nativeSession.Request{Action: "list"}); err == nil && !reply.Partial {
			t.Error("without the time to ask, none was said to be all")
		}
		// Refused, and its engine lives: it holds its lock (macOS refuses when a stopped engine's
		// queue is full, and a cleaned /tmp takes a running engine's socket).
		listener.Close()
		lock, err := os.OpenFile(filepath.Join(slot, "engine.lock"), os.O_CREATE|os.O_RDWR, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
			t.Fatal(err)
		}
		if !partial() {
			t.Error("an engine that holds its lock was called gone")
		}
		// Its engine was killed and left both files behind: nothing runs there.
		lock.Close()
		if partial() {
			t.Error("a stopped engine's leftover kept the list unknown")
		}
		if beat := read(t, client, 1); !listed(beat) {
			t.Error("a stopped engine's leftover kept the beat's word back")
		}
		// The folder of the other engines cannot be read: nobody knows how many there are.
		if err := os.RemoveAll(filepath.Dir(slot)); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Dir(slot), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if beat := read(t, client, 1); beat.NativeListed == nil || *beat.NativeListed || len(natives(beat)) != 1 {
			t.Errorf("a slots folder that cannot be read: listed %v, %v", beat.NativeListed, natives(beat))
		}
	})

	t.Run("[TC-PDCOORD-199] a beat that reads its sessions again says what the second reading knows", func(t *testing.T) {
		yes := true
		answered := &yes
		deps := collect.Deps{Sessions: func(context.Context) collect.SessionReading {
			defer func() { answered = nil }()
			return collect.SessionReading{NativeListed: answered}
		}}
		beat := protocol.NewHeartbeat()
		collect.SessionsAgain(context.Background(), deps, &beat)
		if !listed(beat) {
			t.Error("the reading's word was lost")
		}
		collect.SessionsAgain(context.Background(), deps, &beat)
		if beat.NativeListed != nil {
			t.Error("the first reading's word stands beside the second's list")
		}
	})
}
