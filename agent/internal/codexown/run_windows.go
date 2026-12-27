//go:build windows

package codexown

import (
	"errors"
	"fmt"
	"os"
)

// Private is never so here: there is no such server on Windows, where a chat starts Codex with
// --no-daemon itself.
func Private(string) error { return errors.New("not on Windows") }

// Main refuses both commands.
func Main([]string) int {
	fmt.Fprintln(os.Stderr, "pdmux-agent: this command does not run on Windows")
	return 2
}
