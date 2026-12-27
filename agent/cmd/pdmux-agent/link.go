package main

import (
	"context"
	"runtime"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/agent"
	"github.com/podosoft-dev/pdmux/agent/internal/cli"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/net"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// UpdateCodeLinkManaged answers a server-requested update on a link. The
// desktop app replaces the link's binary when the app itself is updated.
const UpdateCodeLinkManaged = "LINK_UPDATED_BY_DESKTOP"

// linkUpdater refuses every update with an answer the server can show.
type linkUpdater struct{}

func (linkUpdater) HandleUpdate(_ context.Context, request agent.UpdateRequest) {
	status := protocol.NewUpdateStatus()
	status.CommandID = request.Update.CommandID
	status.Phase = protocol.PhaseFailed
	status.CurrentVersion = request.CurrentVersion
	status.TargetVersion = &request.Update.Version
	code := UpdateCodeLinkManaged
	status.Code = &code
	status.Message = "this computer's server link is updated with the desktop app"
	request.Report(status)
}

// runLink is runDaemon for a config that says `"role": "link"`: no self-update
// (no probation gate, no update ability), the engine root the config names, and
// the one refusal that removes the link's own service (cli.LinkRevoked).
func runLink(ctx context.Context, cfg cli.DaemonConfig) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	link, err := cli.PrepareLinkRuntime(cfg.ConfigPath)
	if err != nil {
		cfg.Logger.Error("Cannot prepare the server link", log.F("error", err))
		return err
	}
	service := cli.NewServiceRepair(cfg.ServiceRepairOff, cfg.Version, cfg.Logger)
	if runtime.GOOS == "darwin" {
		go service.Run(ctx)
	}
	hookReporter := cli.NewHookReporter()
	var daemon *agent.Agent
	daemon = agent.New(agent.Options{
		Diagnostics:    service.Notices,
		NativeSessions: session.LocalClient(cfg.ConfigPath, cfg.SessionRoot, "", cfg.Version),
		URL:            cfg.URL,
		Token:          cfg.Token,
		Hostname:       cfg.Hostname,
		Version:        cfg.Version,
		Logger:         cfg.Logger,
		Update:         linkUpdater{},
		UpdateAbility:  agent.NoUpdateAbility,
		Activity:       activity.NewObserver(activity.Options{Hooks: &activity.HookStore{Dir: activity.DefaultHookDir()}}),
		DispatchOff:    cfg.DispatchOff,
		TempFilesOff:   cfg.TempFilesOff,
		ConfigPath:     cfg.ConfigPath,
		Programs: func(ctx context.Context) protocol.AiPrograms {
			return activity.FindInstalled(ctx, activity.Builtin(), activity.InstallOptions{Pinned: daemon.PinnedCLI})
		},
		// Whether each AI CLI has pdmux's hooks. Read-only: a person installs them.
		Hooks:      hookReporter.Look,
		HooksStamp: hookReporter.Stamp,
		// What `host.exec` children see as PATH: the account's login shell's.
		LoginPath: func(ctx context.Context) string {
			path, _ := activity.ServiceLoginPath(ctx)
			return path
		},
		OnSessionEnd: func(end net.End) {
			link.MarkEnded(time.Now())
			if !cli.LinkRevoked(end) {
				return
			}
			cfg.Logger.Warn("The server revoked this link; removing its service",
				log.F("close", end.CloseCode), log.F("status", end.HTTPStatus))
			if err := link.RemoveSelf(); err != nil && ctx.Err() == nil {
				// Keep running: the client keeps asking on its slow schedule, and
				// the next refusal tries again. Exiting would only be restarted.
				cfg.Logger.Error("Could not remove the link's service", log.F("error", err))
				return
			}
			stop()
		},
	})
	return daemon.Run(ctx)
}
