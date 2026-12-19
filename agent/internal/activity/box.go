package activity

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/charmbracelet/x/ansi"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// agentsHints are the hints of input boxes that look like the prompt's own and
// take a text for something else, by profile id. Claude Code's list of agents (Left on
// an empty input box, or `claude agents`) has the same mark in the same frame, and
// a text sent there starts a new session in the background (2.1.353, 2026-12-19).
//
// ⚠ NOT A PROFILE RULE, like interruptNotices: the list reads `idle` and is shown
// so; only a text to be typed has to keep away from it.
var agentsHints = map[string]string{"claude": "describe a task for a new session"}

// agentsList is whether text, what stands after the prompt's mark, is the hint of
// such a box, or its start where a narrow pane breaks it.
func agentsList(profile Profile, text string) bool {
	text = strings.TrimSpace(text)
	return text != "" && strings.HasPrefix(agentsHints[profile.ID], text)
}

// Box is the frame of a CLI's empty input box: the row right above the prompt's
// row, and the row right below it.
type Box struct {
	Top, Bottom *regexp.Regexp
}

func compileBox(def *protocol.AiProfileBox) (*Box, error) {
	if def == nil {
		return nil, nil
	}
	top, err := regexp.Compile(def.Top)
	if err != nil {
		return nil, fmt.Errorf("box.top: %w", err)
	}
	bottom, err := regexp.Compile(def.Bottom)
	if err != nil {
		return nil, fmt.Errorf("box.bottom: %w", err)
	}
	return &Box{Top: top, Bottom: bottom}, nil
}

// BoxShown says whether the CLI's own input box is on the screen with the cursor
// at its start, so that a text typed now goes into it. known is false where the
// profile does not say what the box looks like.
//
// ⚠ IDLE DOES NOT SAY SO. Claude Code and Codex echo each prompt with the mark
// of the prompt's own row, and the idle rule matches the echo. While a person
// has a menu of the CLI open (`/config`, `/permissions`; `/status` in Codex)
// the box is not drawn and the echoes above the menu stay. A text pasted then
// goes to the menu: the search field of `/config` took it, `/permissions` let it
// fall (Claude Code 2.1.353, 2026-12-19). A search of old prompts (Ctrl+R) leaves
// the frame on the screen and takes the cursor, so the cursor is asked for as
// well; a text that goes in elsewhere never shows as a draft. The list of agents
// has a box of its own (agentsList).
//
// In a pane of a few rows the screen's edge cuts the frame off; one of the two
// rows is then enough (Claude Code 2.1.353 at 4 and 6 rows, 2026-12-19).
func BoxShown(profile Profile, screen Screen) (shown, known bool) {
	if profile.Box == nil || profile.Prompt == nil {
		return false, false
	}
	y, last := screen.CursorY, len(screen.Lines)-1
	if y < 0 || y > last || last == 0 || drafting(profile, screen) {
		return false, true
	}
	row := cursorRow(screen)
	prefix := profile.Prompt.FindStringIndex(row)
	if prefix == nil || prefix[0] != 0 || screen.CursorX < ansi.StringWidth(row[:prefix[1]]) {
		return false, true
	}
	if agentsList(profile, row[prefix[1]:]) {
		return false, true
	}
	if y > 0 && !frameTop(profile, screen.Lines[y-1]) {
		return false, true
	}
	return y == last || profile.Box.Bottom.MatchString(strings.TrimRight(screen.Lines[y+1], " ")), true
}

// cursorRow is the row the cursor is on. A screen read as text loses its
// trailing blanks, and with them the space after an empty prompt (`  ┃`, not
// `  ┃  `); the cursor's cell was there.
func cursorRow(screen Screen) string {
	row := screen.Lines[screen.CursorY]
	if width := ansi.StringWidth(row); width < screen.CursorX {
		row += strings.Repeat(" ", screen.CursorX-width)
	}
	return row
}
