package session

import (
	"bytes"
	"encoding/base64"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Text a program copies with OSC 52.
//
// A program that handles the mouse itself (a fullscreen editor, a coding CLI)
// selects the text itself too, and OSC 52 is how it hands that text to the
// terminal's clipboard. The text goes to ONE viewer: the one a person last used,
// and only while that use is recent. Another screen on the same session, which
// may be another person's, never receives it, and a program that copies while
// nobody is using the terminal changes nobody's clipboard.
//
// Nothing is kept for later, and the text goes to no log and no notice.
// Reading the clipboard (a payload of `?`) is never answered.

const (
	// MaxClipboardBytes is the most text one copy carries. A larger copy is
	// dropped whole: half of what a person selected is worse than nothing.
	MaxClipboardBytes = 256 << 10
	// maxCapturedClipboard bounds the sequence that carries it: the base64 of
	// MaxClipboardBytes, with room for the selection names and line breaks.
	maxCapturedClipboard = 384 << 10
	// ClipboardWindow is how long after a person's input a copy is still theirs.
	ClipboardWindow = 5 * time.Second

	clipboardCommand = 52
	// ReplyClipboard is the type of a Reply that carries Clipboard.
	ReplyClipboard = "clipboard"
)

// parseClipboard reads the payload of OSC 52, `<selections>;<base64>`, and
// reports whether it puts text on the clipboard. No selection means the
// clipboard, `c` is the clipboard and `s` the configured selection; the primary
// selection and the numbered cut buffers have no counterpart in a browser.
func parseClipboard(payload []byte) (string, bool) {
	selections, encoded, found := bytes.Cut(payload, []byte{';'})
	if !found || len(selections) > 0 && !bytes.ContainsAny(selections, "cs") {
		return "", false
	}
	// The decoder skips line breaks; padding is optional. `?` is not base64.
	decoded, err := base64.RawStdEncoding.DecodeString(string(bytes.TrimRight(encoded, "=\r\n")))
	if err != nil || len(decoded) > MaxClipboardBytes || !utf8.Valid(decoded) {
		return "", false
	}
	text := strings.Map(clipboardRune, string(decoded))
	return text, text != ""
}

// clipboardRune drops the control characters of a copied text, except tabs and
// line breaks. An escape that survived could end another terminal's bracketed
// paste and run what follows it.
func clipboardRune(r rune) rune {
	if r == '\t' || r == '\n' || r == '\r' || r >= 0x20 && r < 0x7f || r >= 0xa0 {
		return r
	}
	return -1
}

// pointerUse reports whether data is mouse reports a person made by pressing,
// dragging or releasing a button. The wheel and a pointer that only passes over
// the terminal are not: a screen somebody scrolls is not the one that copies.
func pointerUse(data string) bool {
	if !mouseOnly(data) {
		return false
	}
	if legacy, ok := strings.CutPrefix(data, "\x1b[M"); ok {
		return buttonUse(int([]rune(legacy)[0]) - 32)
	}
	for _, report := range sgrMouse.FindAllStringSubmatch(data, -1) {
		if button, err := strconv.Atoi(report[1]); err == nil && buttonUse(button) {
			return true
		}
	}
	return false
}

// buttonUse reads the button number of a mouse report. Bit 64 is the wheel, bit
// 32 is motion, and motion with both low bits set holds no button. Shift, Alt
// and Ctrl add 4, 8 and 16, so a number is never compared whole.
func buttonUse(button int) bool {
	motion, none := button&32 != 0, button&3 == 3
	return button&64 == 0 && !(motion && none)
}

// MouseUse is pointerUse for a report that arrived as numbers (the `mouse` action).
func MouseUse(button int) bool { return buttonUse(button) }

// Use reports whether data is something a person did in the terminal: typing, or
// a pointer button (pointerUse). It decides whose clipboard a copy may change.
func Use(data, source string) bool {
	return Typing(data, source) || source != "wheel" && pointerUse(data)
}

// CopyFilter takes copied text out of the output of a terminal that has no
// session, a plain shell, whose bytes go to the browser as they are.
type CopyFilter struct{ stream windowTitleFilter }

// Filter returns the output without its OSC 52 sequences, every other byte
// unchanged, and the newest text they put on the clipboard, "" for none.
func (f *CopyFilter) Filter(output []byte) ([]byte, string) {
	f.stream.copies = true
	output = f.stream.filter(output)
	newest := ""
	for _, sequence := range f.stream.take() {
		if text, ok := parseClipboard(sequence.payload); ok {
			newest = text
		}
	}
	return output, newest
}

// used notes who used the session last, for the next copy. Input from a viewer
// no person sits at leaves nobody. Callers hold e.mu.
func (e *Engine) used(s *running, v *View) {
	if v != nil && v.passive {
		v = nil
	}
	s.user, s.usedAt = v, e.now()
}

// copied hands text a program copied to the viewer a person is using, if there
// is one. Callers hold e.mu.
func (e *Engine) copied(s *running, text string) {
	if s.user == nil || e.now().Sub(s.usedAt) > ClipboardWindow {
		return
	}
	// Only the newest copy matters. The slot is apart from frames, where the
	// next screen would replace it.
	select {
	case <-s.user.clipboard:
	default:
	}
	s.user.clipboard <- text
}
