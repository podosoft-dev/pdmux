//go:build windows

package activity

// Detached is false on Windows: no hook there finds its CLI's process.
func Detached(int) bool { return false }
