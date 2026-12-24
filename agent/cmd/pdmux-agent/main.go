// Command pdmux-agent is the host agent: one outbound WebSocket to a pdmux
// dashboard, reporting metrics, sessions, usage and read-only git snapshots, and
// relaying the terminal frames the server sends back.
//
// Wiring only. Every decision it makes lives in internal/cli next door, so this
// file has nothing worth mocking.
//
// Ported from apps/agent/src/main.ts.
package main

import (
	"context"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/podosoft-dev/pdmux/agent/internal/cli"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
	"github.com/podosoft-dev/pdmux/agent/internal/update"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

// run is the whole entry, apart from the exit, so a test can drive it as the
// agent's main and see what its children inherit (TC-PDAGENT-133).
func run(args []string) int {
	// First, for every subcommand: nothing the launcher left open may reach the
	// session engine or a shell (internal/sys, TC-PDAGENT-133).
	sys.SealInheritedDescriptors()
	// NotifyContext, not a handler that calls os.Exit: everything the agent owns —
	// child processes in a PTY, a socket the server watches — is torn down by the
	// cancellation travelling down to the daemon, and a bare exit would leave the
	// server waiting out its sweep to notice this host went away on purpose.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// Embedded agents are supervised by Electron through a lifetime pipe. EOF
	// cancels the daemon even when the parent crashes, without touching host agents.
	if os.Getenv("PDMUX_DESKTOP_AGENT") == "1" && (len(args) < 1 || args[0] != "session") {
		go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
	}

	return cli.Main(ctx, args, cli.Deps{
		Stdout: os.Stdout,
		Stderr: os.Stderr,
		Daemon: runDaemon,
		// A start that never reaches runDaemon is still one of a build on trial.
		Refused: func(reason string, logger *log.Logger) bool {
			return update.New(update.Options{Version: cli.AgentVersion, Logger: logger}).Refused(reason)
		},
	})
}
