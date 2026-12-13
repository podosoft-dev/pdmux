//go:build !windows

package term

// platformTerminalEnv supplies the character encoding a service manager does not
// (see terminalEnv).
func platformTerminalEnv(base []string) []string { return terminalEnv(base) }
