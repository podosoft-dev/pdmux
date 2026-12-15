//go:build !linux && !darwin && !windows

package fs

import "os"

// handlePlace cannot be told on this system: only the identity check applies.
func handlePlace(*os.File) string { return "" }
