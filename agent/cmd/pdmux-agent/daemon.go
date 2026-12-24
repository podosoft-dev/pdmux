package main

import (
	"context"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/agent"
	"github.com/podosoft-dev/pdmux/agent/internal/cli"
	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/update"
)

// runDaemon is the one line that joins the command surface to the agent runtime.
//
// The seam exists so internal/cli decides nothing about the daemon and the daemon
// decides nothing about argv — and so the CLI's specs never start one.
//
// It is also where the self-updater is assembled, and the ORDER BELOW IS PART OF
// THE DESIGN rather than a convenience:
//
//   - the engine is built and asked about a probation marker BEFORE anything
//     dials. A binary installed by a previous update is on trial, and the whole
//     value of the marker is that it is read on the host's own clock, with no
//     server involvement — a build that panics on start or is refused forever has
//     nothing to report to;
//   - `Startup` may answer "I restored the previous binary; end this process".
//     That is answered by RETURNING, not by exiting here: `run` owns the process,
//     and a clean return keeps the exit-code contract (0) that makes the service
//     manager start the restored binary;
//   - a process on trial watches its own deadline from then on, before anything that a
//     broken build could get stuck in: a build that stays up and never connects is started
//     again by nobody, so `Startup` alone would leave its host offline;
//   - the panes are wired after the agent exists, because the engine is an
//     argument to agent.New and the terminals it reports belong to the agent
//     built from it.
func runDaemon(ctx context.Context, cfg cli.DaemonConfig) error {
	if cfg.Role == config.RoleLink {
		return runLink(ctx, cfg)
	}
	updater := update.New(update.Options{
		ServerURL: cfg.URL,
		Token:     cfg.Token,
		// This host's real config file, handed to a candidate binary during Gate 1.
		ConfigPath: cfg.ConfigPath,
		Version:    cfg.Version,
		Logger:     cfg.Logger,
		// Asked before a rollback, as the candidate asks it before an update (cli.commandVerify).
		KeepSessions: func(ctx context.Context) string {
			return cli.NewServiceRepair(cfg.ServiceRepairOff, cfg.Version, log.Silent()).KeepSessions(ctx)
		},
	})

	// GATE 2, AND IT RUNS BEFORE THE NETWORK EXISTS. A rollback here has already
	// restored the previous binary and left the breadcrumb that binary reports on
	// its next connect; Startup logs what it decided, so there is nothing to add.
	startup := updater.Startup()
	if startup.Exit {
		return nil
	}
	go updater.Watch(ctx, startup)

	hookReporter := cli.NewHookReporter()
	hookReporter.Off, hookReporter.ConfigPath, hookReporter.Logger = cfg.HooksOff, cfg.ConfigPath, cfg.Logger
	service := cli.NewServiceRepair(cfg.ServiceRepairOff, cfg.Version, cfg.Logger)
	go service.Run(ctx)
	var daemon *agent.Agent
	daemon = agent.New(agent.Options{
		Diagnostics:    service.Notices,
		NativeSessions: session.LocalClient(cfg.ConfigPath, cfg.SessionRoot, "", cfg.Version),
		URL:            cfg.URL,
		Token:          cfg.Token,
		Hostname:       cfg.Hostname,
		Version:        cfg.Version,
		Logger:         cfg.Logger,
		Update:         updater,
		// The honest probe replaces the "no host can restart itself" default. It is
		// what decides whether the dashboard offers the button at all, and a wrong
		// `true` is the one answer that leaves a host stopped with no way back in —
		// so it says yes only for a supervisor that would actually relaunch us.
		UpdateAbility: update.HostAbility,
		Activity:      activity.NewObserver(activity.Options{Hooks: &activity.HookStore{Dir: activity.DefaultHookDir()}}),
		DispatchOff:   cfg.DispatchOff,
		TempFilesOff:  cfg.TempFilesOff,
		ConfigPath:    cfg.ConfigPath,
		// The installed AI CLIs, looked up on the PATH a terminal on this host has.
		Programs: func(ctx context.Context) protocol.AiPrograms {
			return activity.FindInstalled(ctx, activity.Builtin(), activity.InstallOptions{Pinned: daemon.PinnedCLI})
		},
		// Whether each AI CLI has pdmux's hooks, and putting in those that need nobody's
		// answer: Claude Code's and opencode's, unless the host, the account or the
		// organization switched that off. Codex's, and the status line, a person installs.
		Hooks:        hookReporter.Look,
		HooksStamp:   hookReporter.Stamp,
		InstallHooks: hookReporter.Install,
		// What `host.exec` children see as PATH: the account's login shell's.
		LoginPath: func(ctx context.Context) string {
			path, _ := activity.ServiceLoginPath(ctx)
			return path
		},
		// Where a session's own processes ask as that session (`pdmux-agent claim`).
		LocalSocket: local.SocketPath(config.OSEnv()),
	})
	updater.SetPanes(daemon.TerminalPanes)
	updater.SetReconnect(daemon.DialNow)
	updater.SetEnding(daemon.EndTerminals)
	return daemon.Run(ctx)
}
