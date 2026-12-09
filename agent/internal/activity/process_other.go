//go:build !linux && !darwin

package activity

// Snapshot cannot read processes on this platform; sessions there carry no
// activity rather than a guess.
func Snapshot() (Table, bool) { return nil, false }
