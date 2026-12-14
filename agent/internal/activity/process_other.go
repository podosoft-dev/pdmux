//go:build !linux && !darwin

package activity

// Snapshot cannot read processes on this platform; sessions there carry no
// activity rather than a guess.
func Snapshot() (Table, bool) { return nil, false }

// ParentOf cannot read processes on this platform either.
func ParentOf(int) (int, bool) { return 0, false }
