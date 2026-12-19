package activity

import (
	"regexp"
	"slices"
	"strings"
)

// menuSigns tell a menu of the CLI's own that reads `waiting`: its title, right
// under the rule every dialog begins with, or a row only these menus have further
// down, for a pane so short that the title is above the screen.
type menuSigns struct {
	title, end *regexp.Regexp
}

// ownMenus are those menus by profile id. Claude Code 2.1.353 ends /model, /theme,
// /effort and /rewind with the `esc to cancel` of its questions, in both layouts,
// at 30 to 110 columns and 12 to 40 rows (2026-12-19).
//
// ⚠ NOT A PROFILE RULE, like interruptNotices: such a menu waits for a person and
// is shown so; only an answer has to keep away from it.
var ownMenus = map[string]menuSigns{"claude": {
	title: regexp.MustCompile(`^  (?:Select model|Switch model\?|Theme|Effort|Rewind)$`),
	end: regexp.MustCompile(`^   Syntax (?:theme: |highlighting )` +
		`|(?:^  |· )(?:s|enter) to use(?: this session only|$)` +
		`|(?:^  |· )enter to continue · esc to(?: cancel)?$`),
}}

var dialogRule = regexp.MustCompile(`^(?:─+|▔+)$`)

// OwnMenu is whether the screen shows a menu a person opened in the CLI and not a
// question the CLI asks. Only what stands under the last rule counts: the
// conversation above it may quote a menu.
//
// ⚠ A KEY THERE CHANGES THE PERSON'S SETTINGS. The digit 4 in /model made another
// model the default for every new session, with no question (2.1.353, 2026-12-19).
func OwnMenu(profile Profile, screen Screen) bool {
	signs, ok := ownMenus[profile.ID]
	if !ok {
		return false
	}
	open := screen.Lines
	for y, line := range screen.Lines {
		if dialogRule.MatchString(strings.TrimRight(line, " \ufffd")) {
			open = screen.Lines[y+1:]
		}
	}
	return len(open) > 0 && signs.title.MatchString(open[0]) || slices.ContainsFunc(open, signs.end.MatchString)
}
