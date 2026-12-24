// Package cli is the agent's command surface: `run`, `install`, `doctor` and
// `verify`, plus the argument parsing and the exit codes around them.
//
// WHY THE PARSER IS HAND-WRITTEN: four commands and seven flags do not need a
// framework, and a framework is exactly what would start silently accepting
// things this agent should refuse. An unrecognised argument here EXITS 2 with
// the help text — a typo in a systemd unit (`--sever`) must not turn into a
// daemon that dials nothing and reports nothing about why.
//
// Ported from apps/agent/src/cli/args.ts and apps/agent/src/main.ts.
package cli

import "strings"

// Command is what the user asked for.
type Command string

const (
	CommandRun     Command = "run"
	CommandInstall Command = "install"
	CommandDoctor  Command = "doctor"
	// CommandVerify is new in the Go agent. It is the probe `doctor` already ran
	// as one of its checks, promoted to a command because remote update needs to
	// ask a CANDIDATE binary "can you actually reach the server?" before the swap
	// is committed — and a check that only exists inside a seven-line report
	// cannot be scripted.
	CommandVerify Command = "verify"
	// CommandInstances enumerates every agent installed on this machine. It is the
	// inverse of `install`, and it exists because nothing was: an agent that was
	// installed and then stopped connecting could not be found from either end.
	CommandInstances Command = "instances"
	// CommandUninstall takes an installed agent off this machine (uninstall.go).
	CommandUninstall Command = "uninstall"
	CommandHelp      Command = "help"
	CommandVersion   Command = "version"
)

// Args is one parsed command line.
type Args struct {
	Command Command
	Server  string
	Token   string
	// Code is a short-lived enrollment code `install` trades for a token. It is an
	// ALTERNATIVE to Token, never a supplement — see commandInstall.
	Code     string
	Config   string
	Hostname string
	LogLevel string
	// User selects a per-user service unit instead of a system one.
	User bool
	// Instance names a second agent on this machine, for `install`. Empty is the
	// ordinary install.
	Instance string
	// NoHooks is `install --no-hooks`: the agent installs no AI CLI hooks by itself.
	NoHooks bool
	// At is when a Windows install starts the agent: "boot" (the default) or "logon".
	At string
	// DryRun prints the install plan and writes nothing.
	DryRun bool
	// JSON asks `instances` for machine-readable output instead of the table.
	JSON bool
	// Unknown collects what we did not recognise — REPORTED, never ignored.
	Unknown []string
}

// Parse reads argv (without the program name).
//
// Both `--flag value` and `--flag=value` are accepted because both forms turn up
// in the wild: shells and humans write the first, unit files and container
// entrypoints tend to carry the second.
func Parse(argv []string) Args {
	parsed := Args{Command: CommandHelp}
	commandSeen := false
	for index := 0; index < len(argv); index++ {
		arg := argv[index]
		switch arg {
		case "--help", "-h":
			parsed.Command = CommandHelp
			commandSeen = true
			continue
		case "--version", "-V":
			parsed.Command = CommandVersion
			commandSeen = true
			continue
		case "--user":
			parsed.User = true
			continue
		case "--dry-run":
			parsed.DryRun = true
			continue
		case "--no-hooks":
			parsed.NoHooks = true
			continue
		case "--json":
			parsed.JSON = true
			continue
		}

		flag, inline, hasInline := strings.Cut(arg, "=")
		if target := valueFlag(&parsed, flag); target != nil {
			value := inline
			if !hasInline {
				// A trailing `--server` with nothing after it resolves to the empty
				// string, which every consumer already treats as "not configured" —
				// so it fails with "Refusing to start without a server and token"
				// rather than swallowing the next flag as a URL.
				value = ""
				if index+1 < len(argv) {
					index++
					value = argv[index]
				}
			}
			*target = value
			continue
		}

		if strings.HasPrefix(arg, "-") {
			parsed.Unknown = append(parsed.Unknown, arg)
			continue
		}
		if !commandSeen && isCommand(arg) {
			parsed.Command = Command(arg)
			commandSeen = true
			continue
		}
		parsed.Unknown = append(parsed.Unknown, arg)
	}
	return parsed
}

// valueFlag maps a flag name onto the field it fills, or nil when the name is
// not a value flag. A pointer table beats a switch that repeats the assignment
// five times — and beats the TypeScript's cast, which only existed because a
// typed union member cannot be assigned dynamically there.
func valueFlag(args *Args, flag string) *string {
	switch flag {
	case "--server":
		return &args.Server
	case "--token":
		return &args.Token
	case "--code":
		return &args.Code
	case "--config":
		return &args.Config
	case "--hostname":
		return &args.Hostname
	case "--instance":
		return &args.Instance
	case "--at":
		return &args.At
	case "--log-level":
		return &args.LogLevel
	default:
		return nil
	}
}

func isCommand(value string) bool {
	switch Command(value) {
	// ⚠ A COMMAND MISSING FROM THIS LIST IS NOT A MISSING FEATURE, IT IS AN EXIT
	// 2. Parse puts an unrecognised bare word in Args.Unknown, and Main refuses
	// the whole invocation with the help text — so a new const above without a
	// branch here produces a command that exists everywhere except at run time.
	case CommandRun, CommandInstall, CommandDoctor, CommandVerify, CommandInstances, CommandUninstall:
		return true
	default:
		return false
	}
}

// HelpText is printed for `--help`, for no arguments at all, and alongside the
// exit-2 refusal of an unknown one.
const HelpText = `pdmux-agent — outbound host agent for a pdmux dashboard

Usage:
  pdmux-agent run       [--server <url>] [--token <key>] [--config <path>]
  pdmux-agent install    --server <url> (--token <key> | --code <pdmxe_...>)
                        [--user] [--instance <name>] [--no-hooks] [--dry-run]
                        [--at boot|logon] (Windows)
  pdmux-agent uninstall [--user] [--instance <name>] [--dry-run]
  pdmux-agent doctor    [--server <url>] [--token <key>]
  pdmux-agent verify    [--server <url>] [--token <key>] [--config <path>]
  pdmux-agent instances [--json]
  pdmux-agent session new|attach|list|history|terminate [name] [--config <path>]
  pdmux-agent hooks install|status|uninstall [--provider <cli>] [--project <dir>]
  pdmux-agent link install|remove|status --config <path> [--name <instance>] [--json]
  pdmux-agent claim set|check|release --repo <name> [--path <pattern>]... [--json]
  pdmux-agent lease can <grant> [--json]
  pdmux-agent note list|ack|who|send|reply|sent|wait [--to <session> | --claim <id>]
                                     [--json]

Commands:
  run       Connect to the server and keep reporting (foreground; use a service
            manager — see install).
  install   Write the config file (0600) and a service unit (systemd on Linux,
            launchd on macOS), then print the commands that enable it. --user
            installs a per-user unit instead of a system one.
            --code redeems a short-lived enrollment code for the host token
            first, so no long-lived credential is ever typed on a command line.
            A code is single use; --dry-run leaves it unredeemed.
            --instance installs a SECOND agent beside the machine's existing one,
            with its own config, state, service and binary — so a spare agent can
            point at a development server without disconnecting the one already
            serving somebody's dashboard.
            --no-hooks writes "hooks": false to the config file: the agent then
            installs no AI CLI hooks by itself (see hooks).
            On Windows it registers a scheduled task for this account and starts
            it. --at boot (the default) needs administrator rights and nobody
            signed in; --at logon starts it when this account signs in.
  uninstall Take an installed agent off this machine: its AI CLI hooks first, then
            its config file and service files; prints the commands that stop the
            service. Hook files you changed stay. --dry-run only says what it would do.
            On Windows it stops the agent and deletes everything it installed.
  doctor    Check configuration, tooling, PTY and server connectivity.
  session   Manage native persistent terminals without tmux. Interactive new and
            attach keep the program running after disconnect; Ctrl+] d detaches.
            Use --config to select an agent instance or --root for a local engine.
  hooks     Let Claude Code, Codex and opencode report what they are doing to
            this agent through their own hooks. A running agent installs them
            for Claude Code and opencode by itself, without changing your
            settings; uninstall takes them out for good, and install does it by
            hand, for Codex too, and prints the files it changed. (The CLIs run
            ` + "`pdmux-agent hook <cli>`" + `; it records a state.)
            For Claude Code it also wraps your status line, the only place
            Claude reports its plan limits (` + "`pdmux-agent usage statusline`" + `),
            and uninstall puts your own status line back.
  link      Run this computer's server link as a per-user background service
            (systemd --user, a LaunchAgent, or a start at logon on Windows).
            The config names "role": "link" and usually the "sessionRoot" of the
            desktop's agent; the token is read from that file only. install
            copies this binary beside the config, writes the service and starts
            it (again: an in-place upgrade); remove stops and deletes it and
            leaves running sessions alone; status prints installed, running and
            connected.
  claim     Say what this session is working on in a repository (set), see which
            other sessions' claims these paths overlap (check), or end this
            session's claim (release). Asks the running agent, which decides the
            session from this process; ` + "`pdmux-agent claim`" + ` alone prints its flags
            and exit codes.
  lease     can: exit 0 only if the lease a workflow run holds on this session
            carries the grant a person's approval attached; asks the server every
            time. For a hook of your own to decide on; pdmux enforces nothing here.
  note      Read the notes other sessions and people left for this session (list,
            which marks them read; ack), see which sessions it can leave one for
            (who), leave one (send) or answer one (reply), ask what became of the
            ones it left (sent), or wait until one comes (wait).
            A note is information, never an instruction; ` + "`pdmux-agent note`" + ` alone
            prints its flags and exit codes.
  verify    Dial the server and exit 0 only if it answered with a welcome frame.
  instances List every agent installed on this machine — its config, its service
            unit and whether a server has ever accepted it — and flag what does
            not add up (a config with no unit, a unit with no config, an agent
            that has never connected or has not been accepted in a week). It
            enumerates rather than checks, so it exits 0 whenever the scan ran;
            --json carries the per-instance verdict for a script that branches.

Exit codes:
  0  done          2  refused (bad arguments)    4  host is disabled
  1  failed        3  enrollment code rejected   5  rate limited, try later

Configuration precedence: CLI flags > environment > config file.
  PDMUX_SERVER, PDMUX_TOKEN, PDMUX_HOSTNAME, PDMUX_LOG_LEVEL, PDMUX_CONFIG
  ~/.config/pdmux/agent.json, then /etc/pdmux/agent.json
  A file named by --config or PDMUX_CONFIG is the only one read: if it cannot
  be used, the agent does not start.
`
