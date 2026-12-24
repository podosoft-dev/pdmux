//go:build !linux && !darwin

package aicli

// MachineID is "": nothing is installed on this system.
func MachineID() string { return "" }
