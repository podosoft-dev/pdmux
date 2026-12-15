//go:build !linux && !darwin

package activity

// readBootID is "" where the agent knows no id of the boot: records are then
// ordered by their stamps alone, as before. Windows keeps no stamps at all.
func readBootID() string { return "" }

// readBootBegan cannot say when this boot began here.
func readBootBegan() (int64, bool) { return 0, false }
