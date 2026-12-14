package cli

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// Text somebody else wrote that the agent prints: a note and its sender's name, another
// session's claim. The rule is the server's (`packages/core/src/unsafe-text.ts`), and both
// are tested against the same cases (`packages/core/test/fixtures/unsafe-text.json`).
//
// Unsafe: every code point of the categories Cc, Cf, Zl and Zp and every
// Default_Ignorable_Code_Point (`unsafeRanges`), and a combining mark (Mn, Me) past
// `maxMarks` in a row. Kept although listed, so ordinary emoji survive: U+FE0F directly
// after a kept symbol (So, Sk, Sm) outside ASCII or between a keycap's base (0-9, #, *) and
// U+20E3; U+200D directly after such a symbol or such a U+FE0F.
//
// ⚠ THE RANGES ARE WRITTEN OUT, NOT READ FROM `unicode`. Go's tables are Unicode 15.0 and
// the server's are 17.0: written out, both drop the same code points. Marks and symbols do
// come from `unicode`; they only decide the run of marks and the emoji exceptions.
var unsafeRanges = [...][2]rune{
	{0x0000, 0x001f}, {0x007f, 0x009f}, {0x00ad, 0x00ad}, {0x034f, 0x034f}, {0x0600, 0x0605},
	{0x061c, 0x061c}, {0x06dd, 0x06dd}, {0x070f, 0x070f}, {0x0890, 0x0891}, {0x08e2, 0x08e2},
	{0x115f, 0x1160}, {0x17b4, 0x17b5}, {0x180b, 0x180f}, {0x200b, 0x200f}, {0x2028, 0x202e},
	{0x2060, 0x206f}, {0x3164, 0x3164}, {0xfe00, 0xfe0f}, {0xfeff, 0xfeff}, {0xffa0, 0xffa0},
	{0xfff0, 0xfffb}, {0x110bd, 0x110bd}, {0x110cd, 0x110cd}, {0x13430, 0x1343f}, {0x1bca0, 0x1bca3},
	{0x1d173, 0x1d17a}, {0xe0000, 0xe0fff},
}

// maxMarks is how many combining marks in a row are kept.
const maxMarks = 8

const (
	zeroWidthJoiner = '‍'
	emojiSelector   = '️'
	keycapMark      = '⃣'
)

// What a kept code point lets follow it.
type unsafeBefore int

const (
	beforeNone unsafeBefore = iota
	beforeSymbol
	beforeSelector
	beforeKeycap
)

func unsafeListed(r rune) bool {
	low, high := 0, len(unsafeRanges)-1
	for low <= high {
		middle := (low + high) / 2
		switch {
		case r < unsafeRanges[middle][0]:
			high = middle - 1
		case r > unsafeRanges[middle][1]:
			low = middle + 1
		default:
			return true
		}
	}
	return false
}

func unsafeBeforeOf(r rune) unsafeBefore {
	switch {
	case r == emojiSelector:
		return beforeSelector
	case r >= '0' && r <= '9' || r == '#' || r == '*':
		return beforeKeycap
	// Not an ASCII symbol: none has an emoji form, so a selector or a joiner after one only hides.
	case r >= 0x80 && unicode.In(r, unicode.So, unicode.Sk, unicode.Sm):
		return beforeSymbol
	}
	return beforeNone
}

// dropUnsafeText returns text without what the rule above finds; lines keeps the line
// feed. A byte that is not UTF-8 becomes U+FFFD, as the server puts U+FFFD where half of
// a character was.
func dropUnsafeText(text string, lines bool) string {
	var b strings.Builder
	marks := 0
	previous := beforeNone
	for i := 0; i < len(text); {
		r, size := utf8.DecodeRuneInString(text[i:])
		i += size
		if r == '\n' && lines {
			b.WriteRune(r)
			marks, previous = 0, beforeNone
			continue
		}
		keep := !unsafeListed(r)
		if !keep && r == emojiSelector {
			next, _ := utf8.DecodeRuneInString(text[i:])
			keep = previous == beforeSymbol || previous == beforeKeycap && next == keycapMark
		} else if !keep && r == zeroWidthJoiner {
			keep = previous == beforeSymbol || previous == beforeSelector
		}
		if keep && unicode.In(r, unicode.Mn, unicode.Me) {
			if marks >= maxMarks {
				keep = false
			} else {
				marks++
			}
		} else if keep {
			marks = 0
		}
		if !keep {
			previous = beforeNone
			continue
		}
		b.WriteRune(r)
		previous = unsafeBeforeOf(r)
	}
	return b.String()
}
