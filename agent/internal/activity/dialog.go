package activity

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Dialog is a question a CLI asks at start that the agent may answer for a
// caller (protocol.AiProfileDialog), compiled. Every pattern matches a whole
// row: compileDialog anchors them.
type Dialog struct {
	Top     *regexp.Regexp
	Text    *regexp.Regexp
	Options []*regexp.Regexp
	Accept  *regexp.Regexp
	Cursor  string
	Footer  *regexp.Regexp
	// Declares holds, for each word of protocol.FolderTrustDeclares the profile
	// has a pattern for, the pattern that finds it anywhere in the dialog's
	// text. It never accepts anything: Declared says what a question named.
	Declares map[string]*regexp.Regexp
}

// DialogMatch is where a matched dialog's cursor is and which option says what
// the caller wants, as indexes into Options, and the text Text captured in a
// group called "path" ("" when it has none).
type DialogMatch struct {
	Selected, Accept int
	Path             string
}

func compileDialog(field string, def *protocol.AiProfileDialog) (*Dialog, error) {
	if def == nil {
		return nil, nil
	}
	if def.Cursor == "" || len(def.Options) < 2 {
		return nil, fmt.Errorf("%s: needs a cursor and two options", field)
	}
	whole := func(name, source string) (*regexp.Regexp, error) {
		pattern, err := regexp.Compile(`^(?:` + source + `)$`)
		if err != nil {
			return nil, fmt.Errorf("%s %s: %w", field, name, err)
		}
		return pattern, nil
	}
	dialog := &Dialog{Cursor: def.Cursor}
	var err error
	if dialog.Top, err = whole("top", def.Top); err != nil {
		return nil, err
	}
	if dialog.Text, err = whole("text", def.Text); err != nil {
		return nil, err
	}
	if dialog.Accept, err = whole("accept", def.Accept); err != nil {
		return nil, err
	}
	if dialog.Footer, err = whole("footer", def.Footer); err != nil {
		return nil, err
	}
	if def.Declares != nil {
		dialog.Declares = map[string]*regexp.Regexp{}
		for word, source := range map[string]*string{"settings": def.Declares.Settings, "hooks": def.Declares.Hooks, "mcp": def.Declares.Mcp} {
			if source == nil {
				continue
			}
			// Searched for, not matched whole: it finds a phrase in the text.
			pattern, err := regexp.Compile(*source)
			if err != nil {
				return nil, fmt.Errorf("%s declares %s: %w", field, word, err)
			}
			dialog.Declares[word] = pattern
		}
	}
	for i, source := range def.Options {
		option, err := whole(fmt.Sprintf("option %d", i+1), source)
		if err != nil {
			return nil, err
		}
		dialog.Options = append(dialog.Options, option)
	}
	return dialog, nil
}

// Match reads lines as the dialog. It answers false unless the whole dialog is
// at the bottom of the screen exactly as described: the footer is the last row
// with text, one row for each option right above it in order with exactly one
// cursor and exactly one row Accept matches, and the text rows up to the
// nearest Top row, joined with one space, match Text.
//
// ⚠ READ FROM THE BOTTOM, BOUNDED BY THE TOP ROW. The rows above it belong to
// the shell the CLI was started from, and a folder name in its prompt is text
// anybody could have chosen; nothing there takes part in the match.
func (d *Dialog) Match(lines []string) (DialogMatch, bool) {
	match, text, ok := d.frame(lines)
	if !ok {
		return DialogMatch{}, false
	}
	found := d.Text.FindStringSubmatch(text)
	if found == nil {
		return DialogMatch{}, false
	}
	if group := d.Text.SubexpIndex("path"); group > 0 {
		match.Path = found[group]
	}
	return match, true
}

// Declared reads lines as the dialog, framed the way Match frames it whatever
// its text says, and names the words of protocol.FolderTrustDeclares whose
// pattern in Declares finds a phrase in that text, in the list's order. It
// answers false when the screen is not the dialog.
func (d *Dialog) Declared(lines []string) ([]string, bool) {
	_, text, ok := d.frame(lines)
	if !ok {
		return nil, false
	}
	var words []string
	for _, word := range protocol.FolderTrustDeclares {
		if pattern := d.Declares[word]; pattern != nil && pattern.MatchString(text) {
			words = append(words, word)
		}
	}
	return words, true
}

// frame finds the dialog's footer, options and top row as Match describes, and
// returns where its cursor is, which option accepts, and its text rows joined
// with one space.
func (d *Dialog) frame(lines []string) (DialogMatch, string, bool) {
	if d == nil {
		return DialogMatch{}, "", false
	}
	end := len(lines) - 1
	for end >= 0 && strings.TrimSpace(lines[end]) == "" {
		end--
	}
	if end < 0 || !d.Footer.MatchString(strings.TrimSpace(lines[end])) {
		return DialogMatch{}, "", false
	}
	last := end - 1
	for last >= 0 && strings.TrimSpace(lines[last]) == "" {
		last--
	}
	first := last - len(d.Options) + 1
	if first < 0 {
		return DialogMatch{}, "", false
	}
	match := DialogMatch{Selected: -1, Accept: -1}
	for i, option := range d.Options {
		row := strings.TrimSpace(lines[first+i])
		if rest, ok := strings.CutPrefix(row, d.Cursor); ok {
			if match.Selected >= 0 {
				return DialogMatch{}, "", false
			}
			match.Selected, row = i, strings.TrimSpace(rest)
		}
		if !option.MatchString(row) {
			return DialogMatch{}, "", false
		}
		if d.Accept.MatchString(row) {
			if match.Accept >= 0 {
				return DialogMatch{}, "", false
			}
			match.Accept = i
		}
	}
	if match.Selected < 0 || match.Accept < 0 {
		return DialogMatch{}, "", false
	}
	var text []string
	top := first - 1
	for ; top >= 0; top-- {
		row := strings.TrimSpace(lines[top])
		if d.Top.MatchString(row) {
			break
		}
		if row != "" {
			text = append([]string{row}, text...)
		}
	}
	if top < 0 {
		return DialogMatch{}, "", false
	}
	return match, strings.Join(text, " "), true
}
