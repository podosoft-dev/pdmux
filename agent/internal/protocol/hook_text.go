package protocol

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// Bounds of HookState.Bin and HookState.User, as the contract has them.
const (
	HookBinMax  = 256
	HookUserMax = 64
)

// HookTextOK is whether text may be shown in a hook report: valid UTF-8, not
// empty, at most most bytes, and without a control character (a newline ends a
// command a person pastes) or a format character (a direction override makes a
// command read as another one). A reader checks it again.
func HookTextOK(text string, most int) bool {
	if text == "" || len(text) > most || !utf8.ValidString(text) {
		return false
	}
	for _, r := range text {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || r == ' ' || r == ' ' {
			return false
		}
	}
	return true
}

// HookBinOK is whether path may be sent as HookState.Bin: an absolute POSIX path
// that HookTextOK accepts. Spaces and quotes are fine; the command quotes it.
// A backslash or "!" is not: inside single quotes fish reads \' as a quote and
// csh expands !, so a person pasting the command there could run part of the
// path. Without the path the card shows the line that finds the agent, as the
// reader (`hookBinary` in @pdmux/core) does with the same characters.
func HookBinOK(path string) bool {
	return len(path) > 1 && strings.HasPrefix(path, "/") && !strings.ContainsAny(path, `\!`) && HookTextOK(path, HookBinMax)
}

// HookUserOK is whether name may be sent as HookState.User: HookTextOK, and no
// space at either end (a name shown in a sentence must read as itself).
func HookUserOK(name string) bool {
	return HookTextOK(name, HookUserMax) && strings.TrimSpace(name) == name
}
