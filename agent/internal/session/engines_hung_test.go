package session

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// replyDeadline is how long connectAt gives an engine to answer.
const replyDeadline = 5 * time.Second

// hungEngine serves dir as an engine that hangs: it takes every connection and answers none.
// Start it after the engines that answer: one that starts removes the slots nobody locks.
func hungEngine(t *testing.T, dir string) {
	t.Helper()
	if err := secureDirectory(dir); err != nil {
		t.Fatal(err)
	}
	listener, address, err := listen(dir)
	if err != nil {
		t.Fatal(err)
	}
	var accepting sync.WaitGroup
	accepting.Go(func() {
		var taken []net.Conn
		for {
			connection, err := listener.Accept()
			if err != nil {
				break
			}
			taken = append(taken, connection)
		}
		for _, connection := range taken {
			connection.Close()
		}
	})
	t.Cleanup(func() { listener.Close(); accepting.Wait() })
	encoded, _ := json.Marshal(endpoint{Protocol: Protocol, Address: address, Secret: strings.Repeat("a", 64), Version: "0.1.0"})
	if err := os.WriteFile(filepath.Join(dir, "endpoint.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

func slotOf(root, digit string) string {
	return filepath.Join(root, slotsDirectory, strings.Repeat(digit, 24))
}

// engineWith serves dir with one session called name.
func engineWith(t *testing.T, client *Client, dir, name string) Info {
	t.Helper()
	newEngineRig(t, "0.1.0").serve(dir)
	waitServing(t, client, dir)
	view, err := client.attachAt(context.Background(), dir, Request{Action: "create", Name: name, Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(view.Close)
	return view.Info
}

func TestNativeOwnerBesideAHungEngine(t *testing.T) {
	ctx := context.Background()
	// Measured alone: under 1 ms for each. Waiting for the hung engine takes the whole deadline.
	const limit = replyDeadline / 2
	for _, c := range []struct{ name, hung, answers string }{
		{"the hung one in a slot", "slot", "root"},
		{"the hung one in Root", "root", "slot"},
	} {
		t.Run("[TC-PDTERM-319] a session of an engine that answers does not wait for one that hangs: "+c.name, func(t *testing.T) {
			root := t.TempDir()
			dirs := map[string]string{"root": root, "slot": slotOf(root, "a")}
			client := &Client{Root: root, Version: "0.1.0"}
			info := engineWith(t, client, dirs[c.answers], "kept")
			hungEngine(t, dirs[c.hung])
			for _, request := range []Request{
				{Action: "tail"},
				{Action: "history"},
				{Action: "send", Data: "x", Send: &SendGuard{Paste: true, Pgid: 1}},
				{Action: "terminate"},
			} {
				request.ID = info.ID
				began := time.Now()
				_, err := client.Request(ctx, request)
				took := time.Since(began)
				t.Logf("%s took %v: %v", request.Action, took, err)
				want := ""
				if request.Action == "send" {
					// The word of the engine that runs it: this program has no foreground to check.
					want = "SEND_FOREGROUND_UNKNOWN"
				}
				if got := errorText(err); got != want {
					t.Errorf("%s: %q, want %q", request.Action, got, want)
				}
				if took > limit {
					t.Errorf("%s took %v", request.Action, took)
				}
			}
		})
	}

	t.Run("[TC-PDTERM-319] attaching by ID does not wait for an engine that hangs, and an ID no engine has is as unknown as before", func(t *testing.T) {
		root := t.TempDir()
		client := &Client{Root: root, Version: "0.1.0"}
		info := engineWith(t, client, root, "kept")
		hungEngine(t, slotOf(root, "a"))
		began := time.Now()
		view, err := client.Attach(ctx, Request{Action: "attach", ID: info.ID, Cols: 80, Rows: 24})
		took := time.Since(began)
		t.Logf("attach took %v", took)
		if err != nil {
			t.Fatal(err)
		}
		view.Close()
		if took > limit {
			t.Errorf("attach took %v", took)
		}
		if _, err := client.Attach(ctx, Request{Action: "attach", ID: "missing", Passive: true, Cols: 80, Rows: 24}); errorText(err) != "SESSION_CONNECTION_LOST" {
			t.Errorf("an ID no engine has: %v", err)
		}
	})

	t.Run("[TC-PDTERM-319] Root's own error stands for the list and for a session that no engine has", func(t *testing.T) {
		root := t.TempDir()
		client := &Client{Root: root, Version: "0.1.0"}
		engineWith(t, client, slotOf(root, "a"), "kept")
		if err := os.WriteFile(filepath.Join(root, "endpoint.json"), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		for _, request := range []Request{{Action: "list"}, {Action: "tail", ID: "missing"}} {
			if _, err := client.Request(ctx, request); errorText(err) != "SESSION_ENGINE_METADATA_INVALID" {
				t.Errorf("%s: %v", request.Action, err)
			}
		}
	})
}

func errorText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func TestNativeListBesideHungEngines(t *testing.T) {
	t.Run("[TC-PDTERM-320] three engines that hang cost a list one deadline, and it says that it is partial", func(t *testing.T) {
		root := t.TempDir()
		client := &Client{Root: root, Version: "0.1.0"}
		engineWith(t, client, root, "in-root")
		engineWith(t, client, slotOf(root, "d"), "after-them")
		for _, digit := range []string{"a", "b", "c"} {
			hungEngine(t, slotOf(root, digit))
		}
		began := time.Now()
		reply, err := client.Request(context.Background(), Request{Action: "list"})
		took := time.Since(began)
		t.Logf("took %v", took)
		if err != nil || !reply.Partial || !slices.Equal(sessionNamesOf(reply), []string{"after-them", "in-root"}) {
			t.Errorf("partial %v, %v: %v", reply.Partial, sessionNamesOf(reply), err)
		}
		// One deadline, with room for a busy machine; one after another they take three.
		if took > 2*replyDeadline {
			t.Errorf("took %v", took)
		}
	})
}

func TestNoticesBesideAHungEngine(t *testing.T) {
	t.Run("[TC-PDTERM-321] an engine that let the deadline pass is not asked for notices again for a minute", func(t *testing.T) {
		root := t.TempDir()
		client := &Client{Root: root}
		engineWith(t, client, root, "answers")
		hung := slotOf(root, "a")
		hungEngine(t, hung)
		clock := time.Now()
		reader := NewNoticeReader(clock)
		reader.now = func() time.Time { return clock }
		read := func() time.Duration {
			started := time.Now()
			reader.Read(context.Background(), client)
			return time.Since(started)
		}
		if took := read(); took < replyDeadline {
			t.Fatalf("the first look gave the hung engine %v, want its whole deadline", took)
		}
		if took := read(); took > replyDeadline/2 {
			t.Fatalf("the next look took %v", took)
		}
		if cursor := reader.cursors[root]; cursor.epoch == "" || !cursor.retry.IsZero() {
			t.Fatalf("the engine that answers was not read: %+v", cursor)
		}
		clock = clock.Add(noticeRetry)
		if took := read(); took < replyDeadline {
			t.Fatalf("a minute later the hung engine was given %v, want its whole deadline", took)
		}
	})
}
