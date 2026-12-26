package agent

import (
	"context"
	"strings"
)

// enterBreaksLine are the CLIs, by profile id, that read Enter right behind a backslash as a
// line break: the backslash goes out of the text and nothing is submitted (Claude Code
// 2.1.353, 2026-12-20).
var enterBreaksLine = map[string]bool{"claude": true}

// breaksLine says whether Enter right behind text would break the line in the CLI of seen.
func breaksLine(seen dispatchLook, text string) bool {
	return enterBreaksLine[seen.profile()] && strings.HasSuffix(text, `\`)
}

// offBackslash presses the space key after a pasted text that ends in a backslash, so that
// the Enter to come submits it. The CLI takes spaces off the end of what it submits: its
// transcript and the model have the text as it was given.
//
// ⚠ A KEY AFTER THE PASTE, NOT A SPACE IN IT. A long paste is folded to one mark, and a space
// inside that stays in the text (2.1.353).
func (d dispatcher) offBackslash(ctx context.Context, target dispatchTarget, seen dispatchLook, text string) error {
	if !breaksLine(seen, text) {
		return nil
	}
	return pressBehind(ctx, target, seen, "space")
}

// enterRow presses Enter behind a text pasted into the text row of a question or of a plan.
// Before it, the Left key takes the cursor over the backslashes the text ends in: Enter submits
// the whole row from anywhere in it, and the model has the text as it was given. A key counts
// as soon as the paste is written: the CLI takes the two in order (2.1.353).
//
// ⚠ NOT THE SPACE OF offBackslash. A question submits the spaces at the end of its text too
// (2.1.353).
//
// row, when there is one, looks right before Enter at whether the text is in its row, and
// refuses an Enter that would pick another one.
func (d dispatcher) enterRow(ctx context.Context, target dispatchTarget, seen dispatchLook, text string, row *textRow) error {
	if err := row.shown(ctx, d, target); err != nil {
		return err
	}
	// The box may be in shell mode under a question the hooks still tell of (shellBox).
	if seen.profile() == "codex" {
		now, err := target.look(ctx)
		if err != nil {
			return err
		}
		if shellBox(now) {
			return refuse("PASTE_UNCONFIRMED", "The CLI's input box is in shell mode; Enter was not pressed")
		}
	}
	if breaksLine(seen, text) {
		for range len(text) - len(strings.TrimRight(text, `\`)) {
			if err := pressBehind(ctx, target, seen, "left"); err != nil {
				return err
			}
			if err := d.wait(ctx, d.keyGap); err != nil {
				return err
			}
		}
		if err := row.shown(ctx, d, target); err != nil {
			return err
		}
	}
	return row.enter(ctx, d, target, seen)
}

// pressBehind presses a key behind a text that is typed and not submitted.
func pressBehind(ctx context.Context, target dispatchTarget, seen dispatchLook, key string) error {
	err := target.press(ctx, seen, key)
	if err != nil && err.Error() == "SESSION_ENGINE_UPDATE_REQUIRED" {
		// That code says that nothing was typed, and the text is there.
		return refuse("SUBMIT_UNCONFIRMED", "Enter was not pressed: this CLI reads it as a line break after a backslash, and the session's older engine cannot press the key that prevents it. The text is typed and not submitted")
	}
	return err
}
