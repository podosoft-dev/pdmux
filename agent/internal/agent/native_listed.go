package agent

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"

	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

const (
	// nativeListMax is the protocol's cap on the sessions of one beat: past it a list is cut.
	nativeListMax = 256
	// nativeCheckWait bounds what a beat waits to learn that "none" is the whole answer. An
	// engine that is there and silent is given up on after 5 seconds, each time it is asked.
	nativeCheckWait = time.Second
)

// allNatives says whether listed, the answer to `list`, is every native session this host
// has, which is what a beat's nativeListed tells the server. On that word the server ends
// the claims and notes of every native session the beat does not name.
//
// ⚠ AN EMPTY ANSWER IS CHECKED ONCE MORE. After an update several engines can run, one in
// Root and others in slots (internal/session/engines.go), and a list leaves out a slot that
// does not answer: on a stalled host the new engine can say "none" while the old one, with
// every session, is only slow. So with none listed each engine that left an endpoint is
// asked itself, and one that has a session, or is neither answering nor gone, makes the list
// unknown. A list that names a session needs no check: the server takes it for the engine's
// answer with or without this word.
func allNatives(ctx context.Context, client *nativeSession.Client, listed []nativeSession.Info) bool {
	if len(listed) > 0 {
		return len(listed) <= nativeListMax
	}
	ctx, cancel := context.WithTimeout(ctx, nativeCheckWait)
	defer cancel()
	none := make(chan bool, 1)
	go func() { none <- noEngineHasOne(ctx, client) }()
	select {
	case answer := <-none:
		return answer
	case <-ctx.Done():
		return false
	}
}

// noEngineHasOne asks every engine that left an endpoint for its sessions, each by itself.
func noEngineHasOne(ctx context.Context, client *nativeSession.Client) bool {
	slots, err := filepath.Glob(filepath.Join(client.Root, "slots", "*"))
	if err != nil {
		return false
	}
	for _, dir := range append([]string{client.Root}, slots...) {
		reply, err := (&nativeSession.Client{Root: dir, Version: client.Version}).Request(ctx, nativeSession.Request{Action: "list"})
		if err == nil && len(reply.Sessions) > 0 || err != nil && !engineGone(ctx, dir) {
			return false
		}
	}
	return true
}

// engineGone says that nothing serves in dir: no endpoint there, or one that nothing listens
// on. Any other failure to connect (no time left, a full queue) is an engine that may be there.
func engineGone(ctx context.Context, dir string) bool {
	raw, err := os.ReadFile(filepath.Join(dir, "endpoint.json"))
	if err != nil {
		return errors.Is(err, fs.ErrNotExist)
	}
	var endpoint struct {
		Address string `json:"address"`
	}
	if json.Unmarshal(raw, &endpoint) != nil || endpoint.Address == "" {
		return false
	}
	connection, err := (&net.Dialer{}).DialContext(ctx, "unix", endpoint.Address)
	if err == nil {
		connection.Close()
		return false
	}
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED)
}
