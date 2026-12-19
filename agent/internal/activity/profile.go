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
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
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
	// SourceQuiet ends a turn the hook says runs, after the screen read idle and
	// did not change for quietTurnEnd (judgeAI).
	SourceQuiet = "quiet"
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
	// Box is the frame of the empty input box (BoxShown); nil means it cannot be
	// told on this CLI's screen.
	Box *Box
	// Model finds the model and effort on the screen: named groups `model` and
	// `effort`, either may be absent.
	Model *regexp.Regexp
	// Launch starts the CLI in an empty shell; nil means the agent does not.
	Launch *Launch
	// Shown are the rows that show the CLI is in a permission mode (its footer),
	// from the launch's permission entries; the row lowest on the screen wins.
	Shown []ShownMode
	// Commands are the executables that run the CLI, looked for in this order on
	// the PATH a terminal has (FindInstalled). None means it is not looked for.
	Commands []string
	// ListModels are the arguments that make the CLI print its models, one per
	// line; none means it has no such list.
	ListModels []string
	// Interrupt is the key (a DISPATCH_KEYS name) that stops a turn; "" means
	// escape.
	Interrupt string
	// BypassWarning is the warning the CLI shows the first time it starts in a
	// mode that asks before nothing; nil means the agent never answers it.
	BypassWarning *Dialog
	// FolderTrust is the question the CLI asks the first time it starts in a
	// folder; its Text names the folder in a group called "path". nil means the
	// agent never answers it.
	FolderTrust *Dialog
	// Answers are the words of the rows of the dialogs an AI may answer during
	// a turn (protocol.AiProfileAnswers); nil means none is answered for an AI.
	Answers *protocol.AiProfileAnswers
}

// Rule maps a line of the screen to a state.
type Rule struct {
	State   string
	Pattern *regexp.Regexp
}

// interpreters run a CLI whose name is its first argument.
var interpreters = map[string]bool{"node": true, "nodejs": true, "bun": true, "deno": true, "python": true, "python3": true}

// Builtin returns the profiles this agent ships, compiled from the embedded
// copy of packages/protocol/src/ai-profiles.ts. The screen rules were read off
// real screens (testdata/screens, recorded 2026-12-09 from Claude Code 2.1.340,
// Codex 0.175.0 and opencode 1.19.6, and 2026-12-16 from Gemini CLI 0.74.0); a
// CLI update that changes its wording is caught there first.
//
// ⚠ A BUILT-IN THAT DOES NOT COMPILE IS A BUILD DEFECT, not a host's problem:
// TestBuiltinProfilesCompile fails on it. At run time it is still only that
// profile that goes, exactly like a server's.
func Builtin() []Profile {
	defs, err := protocol.BuiltinAIProfiles()
	if err != nil {
		return nil
	}
	profiles, _ := Compile(defs)
	return profiles
}

// Problem is a profile that did not compile and was left out.
type Problem struct {
	ID      string
	Message string
}

// Compile turns profile definitions into profiles. A definition with a pattern
// RE2 cannot compile — or no id — is left out and named in the problems; every
// other definition is compiled, so one bad rule costs one CLI, never the rest.
func Compile(defs []protocol.AiProfile) ([]Profile, []Problem) {
	profiles := make([]Profile, 0, len(defs))
	var problems []Problem
	for _, def := range defs {
		profile, err := compileProfile(def)
		if err != nil {
			problems = append(problems, Problem{ID: def.ID, Message: err.Error()})
			continue
		}
		profiles = append(profiles, profile)
	}
	return profiles, problems
}

// Merge is the built-ins with the server's profiles over them: one with a
// built-in's id replaces it in place, a new id is added after. A server profile
// that did not compile is not in `server` (Compile left it out), so the
// built-in of that id stays.
func Merge(builtin, server []Profile) []Profile {
	out := slices.Clone(builtin)
	for _, profile := range server {
		if i := slices.IndexFunc(out, func(p Profile) bool { return p.ID == profile.ID }); i >= 0 {
			out[i] = profile
			continue
		}
		out = append(out, profile)
	}
	return out
}

func compileProfile(def protocol.AiProfile) (Profile, error) {
	if def.ID == "" {
		return Profile{}, fmt.Errorf("a profile has no id")
	}
	profile := Profile{ID: def.ID, Names: def.Names, Commands: def.Commands, ListModels: def.ListModels}
	if def.Interrupt != nil {
		profile.Interrupt = *def.Interrupt
	}
	for i, rule := range def.Rules {
		pattern, err := regexp.Compile(rule.Pattern)
		if err != nil {
			return Profile{}, fmt.Errorf("rule %d: %w", i+1, err)
		}
		profile.Rules = append(profile.Rules, Rule{State: rule.State, Pattern: pattern})
	}
	var err error
	if profile.Prompt, err = optionalPattern("prompt", def.Prompt); err != nil {
		return Profile{}, err
	}
	if profile.Box, err = compileBox(def.Box); err != nil {
		return Profile{}, err
	}
	if profile.Model, err = optionalPattern("model", def.Model); err != nil {
		return Profile{}, err
	}
	if profile.BypassWarning, err = compileDialog("bypassWarning", def.BypassWarning); err != nil {
		return Profile{}, err
	}
	profile.Answers = def.Answers
	if profile.FolderTrust, err = compileDialog("folderTrust", def.FolderTrust); err != nil {
		return Profile{}, err
	}
	if def.Launch != nil {
		launch := &Launch{
			Command: def.Launch.Command,
			// The contract defaults a missing list to []; Launch reads nil as "the
			// CLI has no such option", so an empty one must stay nil.
			Model:      nilIfEmpty(def.Launch.Model),
			Effort:     nilIfEmpty(def.Launch.Effort),
			EnterDelay: time.Duration(def.Launch.EnterDelayMs) * time.Millisecond,
			Paste:      def.Launch.Paste,
		}
		if len(def.Launch.Permission) > 0 {
			launch.Permission = make(map[string][]string, len(def.Launch.Permission))
			for _, mode := range def.Launch.Permission {
				launch.Permission[mode.Mode] = mode.Args
			}
			shown, err := compileShown(def.Launch.Permission)
			if err != nil {
				return Profile{}, err
			}
			profile.Shown = shown
		}
		profile.Launch = launch
	}
	return profile, nil
}

func nilIfEmpty(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	return values
}

func optionalPattern(name string, source *string) (*regexp.Regexp, error) {
	if source == nil || *source == "" {
		return nil, nil
	}
	pattern, err := regexp.Compile(*source)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	return pattern, nil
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
