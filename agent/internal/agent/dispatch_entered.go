package agent

import (
	"context"
	"strings"
)

// enteredTarget is a target that remembers whether a key or a text of an answer went in.
type enteredTarget struct {
	dispatchTarget
	some bool
}

func (t *enteredTarget) press(ctx context.Context, seen dispatchLook, key string) error {
	err := t.dispatchTarget.press(ctx, seen, key)
	t.some = t.some || err == nil
	return err
}

func (t *enteredTarget) write(ctx context.Context, seen dispatchLook, text string, paste, guardOutput bool) error {
	err := t.dispatchTarget.write(ctx, seen, text, paste, guardOutput)
	t.some = t.some || err == nil
	return err
}

// halfSaid are the codes that a caller takes for "something may have gone in", besides the ones
// about keys and answers (KEYS_, ANSWER_, REFUSED_).
var halfSaid = map[string]bool{
	"ASK_CHANGED": true, "PERSON_TYPING": true, "SUBMIT_UNCONFIRMED": true, "PASTE_UNCONFIRMED": true,
	"DISPATCH_TIMEOUT": true, "DISPATCH_FAILED": true, "SESSION_NOT_FOUND": true,
}

// half is err for an answer of which something went in already. The guards' codes (a person typed,
// another program came to the front, the session engine is gone) and NOT_WAITING say that nothing
// was typed, and a caller may send the same again on them: the keys would then start from another
// row, and the text would go in twice. moved is the code for a question that was gone before the
// rest went in, open the one for everything else.
func (t *enteredTarget) half(err error, moved, open string) error {
	if err == nil || !t.some {
		return err
	}
	code, message := codeOf(err)
	switch {
	case code == "NOT_WAITING", code == "ASK_CHANGED" && moved != "ASK_CHANGED":
		return refuse(moved, "%s; a part of the answer had gone in before", message)
	case halfSaid[code] || strings.HasPrefix(code, "KEYS_") || strings.HasPrefix(code, "ANSWER_") || strings.HasPrefix(code, "REFUSED_"):
		return err
	}
	return refuse(open, "%s (%s); a part of the answer had gone in before", message, code)
}
