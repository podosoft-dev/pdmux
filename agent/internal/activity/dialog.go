package activity

import (
	"fmt"
	"regexp"
	"regexp/syntax"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/charmbracelet/x/ansi"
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
	// pieces are the stretches of plain text in Text's pattern at least
	// pieceRunes long (Shows).
	pieces []string
}

// pieceRunes is the shortest row Shows takes for a piece of a dialog's text.
const pieceRunes = 8

// pathGroups are the groups of Text that hold the folder a question names:
// "path" where the question also says what trusting it loads, "pathOnly" where
// it never does. An agent before 0.1.54 reads the first alone.
var pathGroups = []string{"path", "pathOnly"}

// DialogMatch is where a matched dialog's cursor is and which option says what
// the caller wants, as indexes into Options, and the text Text captured in a
// group called "path" or "pathOnly" ("" when it has neither), its rows joined
// with one space.
type DialogMatch struct {
	Selected, Accept int
	Path             string
	// Wrapped is how Path was drawn when it took more than one row, and then
	// the only thing that says which path it is (WrappedPath.Is); nil for one row.
	Wrapped *WrappedPath
}

// dialogRow is one row of a dialog's text: its text without the margins, how
// many columns the margin before it takes, how many the row reaches, and where
// on the screen it is.
type dialogRow struct {
	text                   string
	margin, reaches, index int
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
	dialog.pieces = textPieces(def.Text)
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
	match, rows, columns, ok := d.frame(lines)
	if !ok {
		return DialogMatch{}, false
	}
	text := joinedRows(rows)
	found := d.Text.FindStringSubmatchIndex(text)
	if found == nil {
		return DialogMatch{}, false
	}
	for _, name := range pathGroups {
		if group := d.Text.SubexpIndex(name); group > 0 && found[2*group] >= 0 {
			match.Path = text[found[2*group]:found[2*group+1]]
			match.Wrapped = wrappedPath(rows, found[2*group], found[2*group+1], columns)
		}
	}
	return match, true
}

// Declared reads lines as the dialog, framed the way Match frames it whatever
// its text says, and names the words of protocol.FolderTrustDeclares whose
// pattern in Declares finds a phrase in that text, in the list's order. It
// answers false when the screen is not the dialog.
func (d *Dialog) Declared(lines []string) ([]string, bool) {
	_, rows, _, ok := d.frame(lines)
	if !ok {
		return nil, false
	}
	text := joinedRows(rows)
	var words []string
	for _, word := range protocol.FolderTrustDeclares {
		if pattern := d.Declares[word]; pattern != nil && pattern.MatchString(text) {
			words = append(words, word)
		}
	}
	return words, true
}

// frame finds the dialog's footer, options and top row as Match describes, and
// returns where its cursor is, which option accepts, its text rows, and how many
// columns its top row takes.
func (d *Dialog) frame(lines []string) (DialogMatch, []dialogRow, int, bool) {
	if d == nil {
		return DialogMatch{}, nil, 0, false
	}
	end := len(lines) - 1
	for end >= 0 && strings.TrimSpace(lines[end]) == "" {
		end--
	}
	if end < 0 || !d.Footer.MatchString(strings.TrimSpace(lines[end])) {
		return DialogMatch{}, nil, 0, false
	}
	last := end - 1
	for last >= 0 && strings.TrimSpace(lines[last]) == "" {
		last--
	}
	first := last - len(d.Options) + 1
	if first < 0 {
		return DialogMatch{}, nil, 0, false
	}
	match := DialogMatch{Selected: -1, Accept: -1}
	for i, option := range d.Options {
		row := strings.TrimSpace(lines[first+i])
		if rest, ok := strings.CutPrefix(row, d.Cursor); ok {
			if match.Selected >= 0 {
				return DialogMatch{}, nil, 0, false
			}
			match.Selected, row = i, strings.TrimSpace(rest)
		}
		if !option.MatchString(row) {
			return DialogMatch{}, nil, 0, false
		}
		if d.Accept.MatchString(row) {
			if match.Accept >= 0 {
				return DialogMatch{}, nil, 0, false
			}
			match.Accept = i
		}
	}
	if match.Selected < 0 || match.Accept < 0 {
		return DialogMatch{}, nil, 0, false
	}
	var text []dialogRow
	top := first - 1
	for ; top >= 0; top-- {
		row := strings.TrimSpace(lines[top])
		if d.Top.MatchString(row) {
			break
		}
		if row != "" {
			drawn := strings.TrimRight(lines[top], " ")
			text = append(text, dialogRow{text: row, margin: len(drawn) - len(strings.TrimLeft(drawn, " ")), reaches: ansi.StringWidth(drawn), index: top})
		}
	}
	if top < 0 {
		return DialogMatch{}, nil, 0, false
	}
	slices.Reverse(text)
	return match, text, ansi.StringWidth(strings.TrimSpace(lines[top])), true
}

// Shows says whether row could be a row of the dialog, drawn whole or cut
// short: its top row or footer, one of its options with or without the cursor,
// or at least pieceRunes of its text. A dialog somebody printed may be on a
// screen only in part, its rest drawn by the time of the next read.
func (d *Dialog) Shows(row string) bool {
	row = strings.TrimSpace(row)
	if d == nil || row == "" {
		return false
	}
	if d.Top.MatchString(row) || d.Footer.MatchString(row) {
		return true
	}
	option := strings.TrimSpace(strings.TrimPrefix(row, d.Cursor))
	for _, pattern := range d.Options {
		if pattern.MatchString(option) {
			return true
		}
	}
	if utf8.RuneCountInString(row) < pieceRunes {
		return false
	}
	for _, piece := range d.pieces {
		if strings.Contains(piece, row) || strings.Contains(row, piece) {
			return true
		}
	}
	return false
}

// textPieces is every run of plain text in the pattern source at least
// pieceRunes long.
func textPieces(source string) []string {
	parsed, err := syntax.Parse(source, syntax.Perl)
	if err != nil {
		return nil
	}
	var pieces []string
	keep := func(run []rune) {
		if len(run) >= pieceRunes {
			pieces = append(pieces, string(run))
		}
	}
	var walk func(*syntax.Regexp)
	walk = func(re *syntax.Regexp) {
		switch re.Op {
		case syntax.OpLiteral:
			keep(re.Rune)
		case syntax.OpConcat:
			var run []rune
			for _, sub := range re.Sub {
				if sub.Op == syntax.OpLiteral {
					run = append(run, sub.Rune...)
					continue
				}
				keep(run)
				run = nil
				walk(sub)
			}
			keep(run)
		default:
			for _, sub := range re.Sub {
				walk(sub)
			}
		}
	}
	walk(parsed)
	return pieces
}
