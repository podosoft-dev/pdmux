package agent

import (
	"context"
	"strings"
)

// enterBreaksLine are the CLIs, by profile id, that read Enter right behind a backslash as a
// line break: the backslash goes out of the text and nothing is submitted (Claude Code
// 2.1.353, 2026-12-20).
var enterBreaksLine = map[string]bool{"claude": true}

// offBackslash presses the space key after a pasted text that ends in a backslash, so that
// the Enter to come submits it. The CLI takes spaces off the end of what it submits: its
// transcript and the model have the text as it was given.
//
// ⚠ A KEY AFTER THE PASTE, NOT A SPACE IN IT. A long paste is folded to one mark, and a space
// inside that stays in the text (2.1.353).
func (d dispatcher) offBackslash(ctx context.Context, target dispatchTarget, seen dispatchLook, text string) error {
	if !enterBreaksLine[seen.profile()] || !strings.HasSuffix(text, `\`) {
		return nil
	}
	err := target.press(ctx, seen, "space")
	if err != nil && err.Error() == "SESSION_ENGINE_UPDATE_REQUIRED" {
		// That code says that nothing was typed, and the text is in the box.
		return refuse("SUBMIT_UNCONFIRMED", "Enter was not pressed: this CLI reads it as a line break after a backslash, and the session's older engine cannot press the space that prevents it. The text is in the input box")
	}
	return err
}
