package activity

import (
	"fmt"
	"regexp"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// ShownMode is a permission mode and the screen row that shows the CLI is in
// it, such as Claude Code's footer in auto mode. A start asked for a mode can
// then tell whether the CLI took it: Claude Code starts in its manual mode,
// without an error, where auto mode is not available.
type ShownMode struct {
	Mode    string
	Pattern *regexp.Regexp
}

func compileShown(entries []protocol.AiProfilePermission) ([]ShownMode, error) {
	var shown []ShownMode
	for _, entry := range entries {
		if entry.Shown == nil || *entry.Shown == "" {
			continue
		}
		pattern, err := regexp.Compile(*entry.Shown)
		if err != nil {
			return nil, fmt.Errorf("permission mode %s: shown: %w", entry.Mode, err)
		}
		shown = append(shown, ShownMode{Mode: entry.Mode, Pattern: pattern})
	}
	return shown, nil
}

// shownMode is the mode whose row is lowest on the screen, or "". The CLI draws
// its footer below what it printed, so a line of output that looks like another
// mode's row does not outrank the footer. It is read off the screen and only
// informs a person: output can still imitate the footer.
func shownMode(profile Profile, screen Screen) string {
	for index := len(screen.Lines) - 1; index >= 0; index-- {
		for _, mode := range profile.Shown {
			if mode.Pattern.MatchString(screen.Lines[index]) {
				return mode.Mode
			}
		}
	}
	return ""
}
