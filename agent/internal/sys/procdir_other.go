//go:build !linux && !darwin

package sys

import "context"

// ProcessDir is "" here: Windows gives no cheap way to read another process's
// current directory, so a session's started directory stands in for it.
func ProcessDir(context.Context, int) string { return "" }

// TerminalForeground is 0 here, for the same reason.
func TerminalForeground(int) int { return 0 }
