//go:build !linux && !darwin

package activity

func terminalLineMode(int) (lineMode, ok bool) { return false, false }
