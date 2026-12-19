package activity

import (
	"image/color"
	"strings"

	uv "github.com/charmbracelet/ultraviolet"
	"github.com/charmbracelet/x/ansi"
)

// BoxText is whether text stands after the prompt's mark on the cursor's row,
// where BoxShown found the input box: the CLI's own hint, or what a person typed
// before they moved the cursor back to its start. OnlyHint tells the two apart.
func BoxText(profile Profile, screen Screen) bool {
	row := cursorRow(screen)
	prefix := profile.Prompt.FindStringIndex(row)
	return prefix != nil && strings.TrimSpace(row[prefix[1]:]) != ""
}

// OnlyHint is whether the text of BoxText is the CLI's own hint (`Try "fix lint
// errors"`, a suggested next prompt, `Ask Codex to do anything`), by how it is
// drawn. drawn is the cursor's row with the row above and the row below it, as
// far as the screen has them, as text with its attributes (SGR). told is false
// where the CLI draws nothing in those rows faint or in a colour, so that
// its hint and a person's text look the same.
//
// Read off Claude Code 2.1.353 and Codex 0.179.0 (2026-12-19). The hint is faint;
// in Claude Code's light themes it has the theme's grey instead, in a custom theme
// the colour that theme gives it. Under the cursor Claude Code draws one cell
// inverse, with nothing else of its style. A person's text with the cursor at its
// start is drawn plain, a `/command` and a folded paste too; a word the CLI
// lights up (`ultrathink`) has a colour for each letter. With NO_COLOR, or TERM=dumb,
// Claude Code draws all of it plain; Codex keeps its hint faint.
//
// ⚠ EVERY CELL HAS TO SAY SO, AND ONE AT LEAST. Text of one letter is the cell
// under the cursor alone, and no hint is that short.
func OnlyHint(profile Profile, screen Screen, drawn []string) (hint, told bool) {
	at := min(1, max(0, screen.CursorY))
	if at >= len(drawn) {
		return false, true
	}
	var text string
	var cells []drawnCell
	for i, row := range drawnRows(drawn) {
		for _, cell := range row {
			told = told || cell.style != cellStyle{}
		}
		if i == at {
			cells = row
		}
	}
	for _, cell := range cells {
		text += cell.text
	}
	row := strings.TrimRight(cursorRow(screen), " ")
	prefix := profile.Prompt.FindStringIndex(row)
	if prefix == nil || strings.TrimRight(text, " ") != row {
		return false, true // the box was drawn again since the screen was read
	}
	start := ansi.StringWidth(row[:prefix[1]])
	var style cellStyle
	for _, cell := range cells {
		if cell.x < start || strings.TrimSpace(cell.text) == "" || cell.x == screen.CursorX && cell.inverse {
			continue
		}
		if cell.style == (cellStyle{}) || style != (cellStyle{}) && cell.style != style {
			return false, told
		}
		style = cell.style
	}
	return style != cellStyle{}, told
}

// cellStyle is what tells a hint's cell from a typed one; the zero value is
// text drawn plain.
type cellStyle struct {
	faint  bool
	colour color.Color
}

type drawnCell struct {
	x       int
	text    string
	style   cellStyle
	inverse bool
}

// drawnRows reads rows of text with attributes into cells. An attribute holds
// into the next row, as tmux writes them.
func drawnRows(rows []string) [][]drawnCell {
	var pen uv.Style
	var read [][]drawnCell
	parser := ansi.NewParser()
	for _, row := range rows {
		var cells []drawnCell
		state := byte(0)
		for x := 0; len(row) > 0; {
			seq, width, n, next := ansi.DecodeSequence(row, state, parser)
			if n == 0 {
				break
			}
			switch {
			case width > 0:
				cells = append(cells, drawnCell{x: x, text: seq, inverse: pen.Attrs&uv.AttrReverse != 0,
					style: cellStyle{faint: pen.Attrs&uv.AttrFaint != 0, colour: pen.Fg}})
				x += width
			case ansi.HasCsiPrefix(seq) && parser.Command() == 'm':
				uv.ReadStyle(parser.Params(), &pen)
			}
			row, state = row[n:], next
		}
		read = append(read, cells)
	}
	return read
}
