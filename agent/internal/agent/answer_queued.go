package agent

import "strings"

// A refusal of a queued dialog, measured with
// Claude Code 2.1.347 on 2026-12-15 (two Bash calls of one message that both
// ask; Escape, the No row, and No with words, on `1 of 2` and on `2 of 2`):
//
//   - Escape on `1 of 2` drops the whole message: no next dialog opens, the
//     input box comes back under "Interrupted", and the other call never runs.
//     The No row does the same. On `2 of 2` it is a lone dialog's refusal.
//   - No hook event comes for the refused call or the dropped one: the record
//     keeps the ask (and the queued ask behind it) until the next prompt's
//     UserPromptSubmit, which writes a record without them. Until then the
//     screen decides: the observer reads the input box as idle and reports no
//     ask (activity/hook_calls.go).
//   - No with words (Tab on the No row) keeps the rest of the message and the
//     next dialog opens, but the record still holds the refused call's ask while
//     the screen shows the next one, and the keys leave row 1. It is not used.
//
// So a refusal presses one guarded Escape (pressQueued), looks, and types its
// words only where the input box is back; another dialog on the screen, and
// nothing more is pressed (answerRefused).

// dialogShown is the title and the lines above the rows of the dialog at the
// bottom of the screen, as the CLI drew them, so two looks tell whether the
// same dialog is still open; false when no dialog is.
func dialogShown(lines []string, cursor string) (string, bool) {
	rows, ok := readRows(lines, cursor)
	if !ok {
		return "", false
	}
	if frame, ok := frameOf(lines, rows, '─'); ok {
		return frame.title + "\n" + strings.Join(frame.body, "\n"), true
	}
	return strings.Join(lines[rows.top:], "\n"), true
}
