package git

import (
	"strings"
	"testing"
)

func TestExcludePathspec(t *testing.T) {
	t.Run("[TC-PDAGENT-346] the pathspec that hides a protected path ignores case and is literal", func(t *testing.T) {
		got := excludePathspec(".config/pdmux/agent.json")
		for _, want := range []string{"exclude", "icase", "literal"} {
			if !strings.Contains(strings.SplitN(got, ")", 2)[0], want) {
				t.Errorf("%q lacks %q", got, want)
			}
		}
		if !strings.HasSuffix(got, ")"+".config/pdmux/agent.json") {
			t.Errorf("%q does not end with the path", got)
		}
	})
}
