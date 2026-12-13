package sys

import (
	"path/filepath"
	"strings"
)

// parseLsofCwd reads the `n` field of `lsof -Fn` output: the first absolute name.
func parseLsofCwd(output string) string {
	for _, line := range strings.Split(output, "\n") {
		if name, ok := strings.CutPrefix(line, "n"); ok && filepath.IsAbs(name) {
			return name
		}
	}
	return ""
}
