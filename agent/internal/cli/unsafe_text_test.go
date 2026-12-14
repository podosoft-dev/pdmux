package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"testing"
)

// The cases are READ from the server's fixture, never copied: both languages opening the
// same bytes is what makes the agent's cleaner the server's.
const unsafeTextFixture = "../../../packages/core/test/fixtures/unsafe-text.json"

type unsafeTextCase struct {
	Name    string `json:"name"`
	Input   string `json:"input"`
	Lines   bool   `json:"lines"`
	Cleaned string `json:"cleaned"`
}

type unsafeTextCases struct {
	UnsafeRanges [][2]string      `json:"unsafeRanges"`
	Cases        []unsafeTextCase `json:"cases"`
}

func readUnsafeTextCases(t *testing.T) unsafeTextCases {
	t.Helper()
	raw, err := os.ReadFile(unsafeTextFixture)
	if err != nil {
		t.Fatalf("read the shared cases: %v", err)
	}
	var cases unsafeTextCases
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases.Cases) == 0 || len(cases.UnsafeRanges) == 0 {
		t.Fatalf("the shared cases: %v (%d cases, %d ranges)", err, len(cases.Cases), len(cases.UnsafeRanges))
	}
	return cases
}

func TestUnsafeText(t *testing.T) {
	fixture := readUnsafeTextCases(t)

	t.Run("[TC-PDAGENT-301] cleans each of the server's cases to the server's text", func(t *testing.T) {
		for _, c := range fixture.Cases {
			if got := dropUnsafeText(c.Input, c.Lines); got != c.Cleaned {
				t.Errorf("%s: got %+q, want %+q", c.Name, got, c.Cleaned)
			}
		}
	})

	t.Run("[TC-PDAGENT-301] drops a code point alone exactly when the server's ranges list it", func(t *testing.T) {
		type span struct{ first, last rune }
		var spans []span
		for _, pair := range fixture.UnsafeRanges {
			first, err1 := strconv.ParseUint(pair[0], 16, 32)
			last, err2 := strconv.ParseUint(pair[1], 16, 32)
			if err1 != nil || err2 != nil {
				t.Fatalf("range %v", pair)
			}
			spans = append(spans, span{rune(first), rune(last)})
		}
		var wrong []string
		for r := rune(0); r <= 0x10ffff; r++ {
			if r >= 0xd800 && r <= 0xdfff {
				continue
			}
			listed := false
			for _, s := range spans {
				if r >= s.first && r <= s.last {
					listed = true
					break
				}
			}
			if dropped := dropUnsafeText(string(r), false) == ""; dropped != listed && len(wrong) < 20 {
				wrong = append(wrong, fmt.Sprintf("U+%04X", r))
			}
		}
		if len(wrong) > 0 {
			t.Errorf("differs from the ranges at %v", wrong)
		}
	})

	t.Run("[TC-PDAGENT-301] a byte that is not UTF-8 becomes U+FFFD, as half of a character does on the server", func(t *testing.T) {
		if got := dropUnsafeText("a\xffb\xed\xa0\x80c", false); got != "a�b���c" {
			t.Errorf("got %+q", got)
		}
	})
}
