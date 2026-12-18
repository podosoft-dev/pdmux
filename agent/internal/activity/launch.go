package activity

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

// Launch is how the agent starts a profile's CLI in an empty shell.
//
// Each flag list is argv words with "{}" standing for the value. A nil list means
// the CLI has no such option, and asking for it is refused rather than dropped: a
// run that asked for a model and silently got the default is worse than one that
// did not start.
type Launch struct {
	Command string
	Model   []string
	Effort  []string
	// Permission maps a permission mode (acceptEdits, bypass) to its flags.
	// "default" is pdmux's ask-before-acting mode, named explicitly where the CLI
	// has a flag for it: a CLI's own default can be a mode that does not ask
	// (Claude Code 2.1.351 started in auto mode in a fresh home). A profile
	// without a "default" entry starts the CLI bare, on its own default.
	// "cli" is never looked up: it starts every CLI bare, so its own settings
	// and the account's decide.
	Permission map[string][]string
	// EnterDelay is the pause between pasting a prompt and pressing Enter. A CLI
	// that reads a paste in pieces takes an Enter that arrives with the last
	// piece as part of the text.
	EnterDelay time.Duration
	// Paste says the CLI turns on bracketed paste, so a multi-line prompt arrives
	// as one paste. tmux cannot report the mode, so this is what a tmux session
	// is trusted on.
	Paste bool
}

// LaunchValue is the form of a model or effort: one shell word, nothing a shell
// reads as anything else. The contract (LAUNCH_VALUE_PATTERN) holds the same.
var LaunchValue = regexp.MustCompile(`^[A-Za-z0-9._:/@-]{1,128}$`)

// Argv is the command line for model, effort and mode. An empty model or effort
// is left out; an empty mode is "default". Mode "cli" adds no flag.
func (l Launch) Argv(model, effort, mode string) ([]string, error) {
	argv := []string{l.Command}
	fill := func(flags []string, value, code string) error {
		if value == "" {
			return nil
		}
		if !LaunchValue.MatchString(value) {
			return fmt.Errorf("LAUNCH_VALUE_INVALID")
		}
		if flags == nil {
			return fmt.Errorf("%s", code)
		}
		for _, flag := range flags {
			argv = append(argv, strings.ReplaceAll(flag, "{}", value))
		}
		return nil
	}
	if err := fill(l.Model, model, "LAUNCH_MODEL_UNSUPPORTED"); err != nil {
		return nil, err
	}
	if err := fill(l.Effort, effort, "LAUNCH_EFFORT_UNSUPPORTED"); err != nil {
		return nil, err
	}
	if mode == "" {
		mode = "default"
	}
	if mode == "cli" {
		return argv, nil
	}
	flags, ok := l.Permission[mode]
	if !ok && mode != "default" {
		return nil, fmt.Errorf("LAUNCH_PERMISSION_UNSUPPORTED")
	}
	return append(argv, flags...), nil
}

// CommandLine is what is typed into the shell: the argv quoted for a POSIX
// shell, after changing to cwd when one is given. A cwd starting with `~/` keeps
// the tilde outside the quotes, where the shell expands it.
func CommandLine(argv []string, cwd string) (string, error) {
	words := make([]string, len(argv))
	for i, word := range argv {
		words[i] = shellQuote(word)
	}
	line := strings.Join(words, " ")
	if cwd == "" {
		return line, nil
	}
	if len(cwd) > 1024 || strings.ContainsFunc(cwd, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
		return "", fmt.Errorf("LAUNCH_CWD_INVALID")
	}
	switch {
	case cwd == "~":
		cwd = "~"
	case strings.HasPrefix(cwd, "~/"):
		cwd = "~/" + shellQuote(cwd[2:])
	case strings.HasPrefix(cwd, "/"):
		cwd = shellQuote(cwd)
	default:
		return "", fmt.Errorf("LAUNCH_CWD_INVALID")
	}
	return "cd -- " + cwd + " && " + line, nil
}

var bareWord = regexp.MustCompile(`^[A-Za-z0-9._:/@=-]+$`)

func shellQuote(word string) string {
	if bareWord.MatchString(word) {
		return word
	}
	return "'" + strings.ReplaceAll(word, "'", `'\''`) + "'"
}
