// Package codexown runs the Codex that chat starts together with an app-server of its own.
//
// A Codex started with --no-daemon looks at its queue every ten seconds, and nothing outside it
// can make it look earlier. One that is connected to an app-server takes what that server queues
// at once (measured with 0.180.0: 0.02 to 0.05 s against 6 to 9 s). The shared server of a host
// cannot be used: its hooks speak for the terminal it was first started in. So this server is one
// terminal's alone, runs in that terminal with its environment, and ends with it.
//
//	shell
//	└ pdmux-agent codex-chat codex -m …          run: waits for Codex, tidies the terminal
//	  ├ pdmux-agent codex-chat-server …          serve: owns the server, outlives run
//	  │ └ codex app-server --listen unix://…     runs the hooks
//	  └ codex --remote unix://… -m …             what the person sees
//
// Codex starts as it did before, with --no-daemon, where there is no such server to be had: an
// older Codex, one that does not start in time, and a folder that Codex has to ask about first.
//
// All of them are in the terminal's foreground process group: the hooks' process has to be found
// there (activity.Pass.FrontGroup), and stopping the job (Ctrl+Z) stops all of it.
package codexown

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/semver"
)

const (
	// RunCommand is the agent's hidden command that a chat types: `codex-chat <program> <args>`.
	RunCommand = "codex-chat"
	// ServeCommand is the one that run starts beside Codex: `codex-chat-server <socket> <program>`.
	ServeCommand = "codex-chat-server"
	// Since is the version this was measured with.
	Since = "0.180.0"

	scheme = "unix://"
)

// Root is where the folder of the sockets is. ⚠ NOT THE TEMPORARY FOLDER OF THE ENVIRONMENT: a
// socket's path holds 104 bytes on macOS, and the agent has to look in the same place as the
// shell. A test changes it.
var Root = "/tmp"

// Dir is this account's folder of sockets.
func Dir() string { return filepath.Join(Root, "pdmux-codex-"+strconv.Itoa(os.Getuid())) }

// SocketOf is the socket that a process with argv serves when it is such a server, else "".
//
// ⚠ ONLY ONE THAT run STARTED. The socket of any other app-server is somebody else's to use.
func SocketOf(argv []string) string {
	if !IsServer(argv) || Private(Dir()) != nil {
		return ""
	}
	return strings.TrimPrefix(argv[3], scheme)
}

// IsServer is whether a process with argv is a server that run started: a part of the Codex
// beside it, and not one more.
func IsServer(argv []string) bool {
	if len(argv) != 4 || filepath.Base(argv[0]) != "codex" || argv[1] != "app-server" || argv[2] != "--listen" {
		return false
	}
	path, ok := strings.CutPrefix(argv[3], scheme)
	return ok && filepath.Dir(path) == Dir()
}

var version = regexp.MustCompile(`\d+\.\d+\.\d+`)

func newEnough(said string) bool {
	order, ok := semver.CompareStrings(version.FindString(said), Since)
	return ok && order >= 0
}
