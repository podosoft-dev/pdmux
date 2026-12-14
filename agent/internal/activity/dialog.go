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
	if d == nil {
		return DialogMatch{}, false
	}
	end := len(lines) - 1
	for end >= 0 && strings.TrimSpace(lines[end]) == "" {
		end--
	}
	if end < 0 || !d.Footer.MatchString(strings.TrimSpace(lines[end])) {
		return DialogMatch{}, false
	}
	last := end - 1
	for last >= 0 && strings.TrimSpace(lines[last]) == "" {
		last--
	}
	first := last - len(d.Options) + 1
	if first < 0 {
		return DialogMatch{}, false
	}
	match := DialogMatch{Selected: -1, Accept: -1}
	for i, option := range d.Options {
		row := strings.TrimSpace(lines[first+i])
		if rest, ok := strings.CutPrefix(row, d.Cursor); ok {
			if match.Selected >= 0 {
				return DialogMatch{}, false
			}
			match.Selected, row = i, strings.TrimSpace(rest)
		}
		if !option.MatchString(row) {
			return DialogMatch{}, false
		}
		if d.Accept.MatchString(row) {
			if match.Accept >= 0 {
				return DialogMatch{}, false
			}
			match.Accept = i
		}
	}
	if match.Selected < 0 || match.Accept < 0 {
		return DialogMatch{}, false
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
		return DialogMatch{}, false
	}
	found := d.Text.FindStringSubmatch(strings.Join(text, " "))
	if found == nil {
		return DialogMatch{}, false
	}
	if group := d.Text.SubexpIndex("path"); group > 0 {
		match.Path = found[group]
	}
	return match, true
}
