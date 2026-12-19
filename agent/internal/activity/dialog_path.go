package activity

import (
	"strings"
	"unicode/utf8"

	"github.com/charmbracelet/x/ansi"
)

// WrappedPath is a path a dialog drew over more than one row: the text of each
// row and, for each but the last, whether it had no room for the character the
// next one begins with.
//
// ⚠ A PATH IS COMPARED, NEVER READ OFF THE ROWS. Claude Code 2.1.347 and 2.1.353
// (2026-12-19, at 100 and 110 columns) break a path where a row is full, in the
// middle of a name, and at a space when the next word does not fit, and then they
// drop that space. A row that is full and one that ended at a space look the same,
// so the rows alone do not say which path it is; Is asks whether they are exactly
// what the CLI draws for one path the caller has, and Breaks where it broke it.
type WrappedPath struct {
	rows []string
	full []bool
}

// Break is where a wrapped path was broken: the bytes from Start up to End of the
// path were not drawn, one space, or nothing when they are equal.
type Break struct{ Start, End int }

// joinedRows is a dialog's text: its rows joined with one space.
func joinedRows(rows []dialogRow) string {
	texts := make([]string, len(rows))
	for i, row := range rows {
		texts[i] = row.text
	}
	return strings.Join(texts, " ")
}

// wrappedPath is how the bytes from start up to end of joinedRows(rows) were
// drawn in a dialog columns wide, or nil when they are in one row. Every row of it
// is right below the one before, begins where the first does (with what stands
// before the path there, a gutter), and the row before it had no room for its
// first word: the CLI keeps the last column free. Rows that differ from that in
// anything are no path the CLI broke, and Is matches nothing.
func wrappedPath(rows []dialogRow, start, end, columns int) *WrappedPath {
	path := &WrappedPath{}
	before, at := "", 0
	for i, row := range rows {
		from, to := at, at+len(row.text)
		at = to + 1
		if to <= start || from >= end {
			continue
		}
		if len(path.rows) == 0 {
			before = row.text[:start-from]
			path.rows = []string{row.text[len(before):min(len(row.text), end-from)]}
			continue
		}
		last := rows[i-1]
		text, ok := strings.CutPrefix(row.text[:min(len(row.text), end-from)], before)
		room := columns - 1 - last.reaches
		if !ok || text == "" || row.index != last.index+1 || row.margin != last.margin || room < 0 {
			return &WrappedPath{}
		}
		_, size := utf8.DecodeRuneInString(text)
		word, _, _ := strings.Cut(text, " ")
		if ansi.StringWidth(word)+1 <= room {
			return &WrappedPath{}
		}
		path.rows = append(path.rows, text)
		path.full = append(path.full, ansi.StringWidth(text[:size]) > room)
	}
	if len(path.rows) == 1 {
		return nil
	}
	return path
}

// Is says whether the rows are exactly what the CLI draws for path, and where it
// broke it: after a full row nothing is missing, at a space that space.
func (w *WrappedPath) Is(path string) ([]Break, bool) {
	var breaks []Break
	at := 0
	for i, row := range w.rows {
		if i > 0 {
			space := strings.HasPrefix(path[at:], " ")
			if !space && !w.full[i-1] {
				return nil, false
			}
			from := at
			if space {
				at++
			}
			breaks = append(breaks, Break{Start: from, End: at})
		}
		if !strings.HasPrefix(path[at:], row) {
			return nil, false
		}
		at += len(row)
	}
	return breaks, len(w.rows) > 1 && at == len(path)
}
