//go:build !linux && !darwin

package activity

// InFront, ProgramOf and EnvOf say nothing about a process here.
func InFront(int) bool { return true }

func ProgramOf(int) string { return "" }

func EnvOf(int, string) (value string, known bool) { return "", false }
