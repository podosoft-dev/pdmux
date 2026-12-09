// Package activity judges what a terminal session is doing: a shell at a
// prompt, some other program, or an AI CLI that is idle, working, waiting for
// the person, or holding a half-typed prompt.
//
// FACTS COME FROM ELSEWHERE, THE VERDICT IS MADE HERE. The session helper and
// tmux report counters, the cursor and the screen; the process table says what
// owns the terminal; an AI CLI's hooks say what it is doing. The helper outlives
// agent updates by weeks, so the rules live in the agent, where an update
// reaches them.
package activity

import (
	"regexp"
	"strings"
	"time"
)

// States a session can be in. The contract keeps the word open (an older server
// shows a newer state as unknown), so these are the words this agent sends, not
// a closed set.
const (
	StateShell   = "shell"
	StateProgram = "program"
	StateIdle    = "idle"
	StateBusy    = "busy"
	StateWaiting = "waiting"
	StateDraft   = "draft"
	StateUnknown = "unknown"
)

// Sources of a verdict.
const (
	SourceHook    = "hook"
	SourceScreen  = "screen"
	SourceProcess = "process"
)

// Profile describes one AI CLI: how to recognise its process and read its
// screen.
type Profile struct {
	// ID is stable and travels in the heartbeat (`claude`, `codex`, …).
	ID string
	// Names are process names: a kernel `comm`, or the base name of argv[0], or
	// of argv[1] when argv[0] is an interpreter (an npm CLI runs as `node`).
	Names []string
	// Rules are tried in order against the screen; the first match wins.
	Rules []Rule
	// Prompt is the prefix of the input row. A cursor on such a row with text
	// to its left means somebody is typing a prompt that was not sent.
	Prompt *regexp.Regexp
	// Model finds the model and effort on the screen: named groups `model` and
	// `effort`, either may be absent.
	Model *regexp.Regexp
	// Launch starts the CLI in an empty shell; nil means the agent does not.
	Launch *Launch
	// Commands are the executables that run the CLI, looked for in this order on
	// the PATH a terminal has (FindInstalled). None means it is not looked for.
	Commands []string
	// ListModels are the arguments that make the CLI print its models, one per
	// line; none means it has no such list.
	ListModels []string
}

// Rule maps a line of the screen to a state.
type Rule struct {
	State   string
	Pattern *regexp.Regexp
}

// interpreters run a CLI whose name is its first argument.
var interpreters = map[string]bool{"node": true, "nodejs": true, "bun": true, "deno": true, "python": true, "python3": true}

// Builtin returns the profiles this agent knows. The screen rules were read off
// real screens (testdata/screens, recorded 2026-12-09 from Claude Code 2.1.340,
// Codex 0.175.0 and opencode 1.19.6); a CLI update that changes its wording is
// caught there first.
func Builtin() []Profile {
	return []Profile{
		{
			ID:       "claude",
			Names:    []string{"claude"},
			Commands: []string{"claude"},
			Rules: []Rule{
				// A permission question, the folder-trust question, and any other
				// numbered choice end with this line.
				{StateWaiting, regexp.MustCompile(`(?i)\besc to cancel$`)},
				{StateWaiting, regexp.MustCompile(`^\s*Do you want to proceed\?`)},
				// The status line while a turn runs, wide or narrow.
				{StateBusy, regexp.MustCompile(`\besc to interrupt\b`)},
				// The prompt is `❯` and a space, which is a no-break space while the
				// placeholder shows.
				{StateIdle, regexp.MustCompile(`^❯[ \x{00A0}]`)},
			},
			Prompt: regexp.MustCompile(`^❯[ \x{00A0}]`),
			Model:  regexp.MustCompile(`\s(?P<model>[A-Z][\w.\- ]*?) with (?P<effort>\w+) effort\b`),
			// Flags as `claude --help` lists them (2.1.340).
			Launch: &Launch{
				Command: "claude",
				Model:   []string{"--model", "{}"},
				Effort:  []string{"--effort", "{}"},
				Permission: map[string][]string{
					"acceptEdits": {"--permission-mode", "acceptEdits"},
					"bypass":      {"--dangerously-skip-permissions"},
				},
				EnterDelay: 250 * time.Millisecond,
				Paste:      true,
			},
		},
		{
			ID:       "codex",
			Names:    []string{"codex", "codex.js"},
			Commands: []string{"codex"},
			Rules: []Rule{
				{StateWaiting, regexp.MustCompile(`(?i)press enter to confirm or esc to cancel`)},
				// Every choice Codex asks for ends in such a footer: `enter
				// continue · esc back`, `enter confirm · esc skip` (hooks to trust).
				{StateWaiting, regexp.MustCompile(`(?i)^\s*enter \w+ · esc \w+\b`)},
				{StateBusy, regexp.MustCompile(`\besc to interrupt\b`)},
				{StateIdle, regexp.MustCompile(`^› `)},
			},
			Prompt: regexp.MustCompile(`^› `),
			// Flags as `codex --help` lists them (0.175.0, which has no --full-auto).
			Launch: &Launch{
				Command: "codex",
				Model:   []string{"-m", "{}"},
				Effort:  []string{"-c", "model_reasoning_effort={}"},
				Permission: map[string][]string{
					"acceptEdits": {"--sandbox", "workspace-write", "--ask-for-approval", "on-request"},
					"bypass":      {"--dangerously-bypass-approvals-and-sandbox"},
				},
				EnterDelay: 250 * time.Millisecond,
				Paste:      true,
			},
			Model: regexp.MustCompile(`^\s+(?P<model>\S+) (?:(?P<effort>minimal|none|low|medium|high|xhigh|max)|default) · `),
		},
		{
			ID:    "opencode",
			Names: []string{"opencode", "opencode.exe", ".opencode"},
			// The npm package installs its binary as `opencode.exe` on every
			// platform and links `opencode` to it (1.19.6).
			Commands:   []string{"opencode", "opencode.exe"},
			ListModels: []string{"models"},
			Rules: []Rule{
				{StateWaiting, regexp.MustCompile(`△ Permission required`)},
				{StateBusy, regexp.MustCompile(`\besc interrupt\b`)},
				{StateIdle, regexp.MustCompile(`ctrl\+p commands`)},
			},
			Prompt: regexp.MustCompile(`^\s*┃  `),
			// The TUI takes a model and --auto (1.19.6); effort (--variant) is a
			// `run` option only, and there is no edits-only mode.
			Launch: &Launch{
				Command:    "opencode",
				Model:      []string{"-m", "{}"},
				Permission: map[string][]string{"bypass": {"--auto"}},
				EnterDelay: 150 * time.Millisecond,
				Paste:      true,
			},
			Model: regexp.MustCompile(`^\s*┃  \w+ · (?P<model>\S+)`),
		},
		{
			// No screen recorded yet: known by its process and its hooks only.
			ID:       "gemini",
			Names:    []string{"gemini"},
			Commands: []string{"gemini"},
		},
	}
}

// Match is the profile whose process is in names, if any.
func Match(profiles []Profile, names []string) (Profile, bool) {
	for _, profile := range profiles {
		for _, want := range profile.Names {
			for _, name := range names {
				if name == want {
					return profile, true
				}
			}
		}
	}
	return Profile{}, false
}

// ProcessNames are the names a process is known by: its kernel name and the
// base names of argv[0] and, for an interpreter, argv[1].
func ProcessNames(comm string, argv []string) []string {
	names := []string{}
	if comm != "" {
		names = append(names, comm)
	}
	if len(argv) > 0 {
		first := baseName(argv[0])
		names = append(names, first)
		if interpreters[strings.TrimSuffix(first, ".exe")] && len(argv) > 1 {
			names = append(names, baseName(argv[1]))
		}
	}
	return names
}

func baseName(path string) string {
	if i := strings.LastIndexAny(path, `/\`); i >= 0 {
		return path[i+1:]
	}
	return path
}
