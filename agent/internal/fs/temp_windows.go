//go:build windows

package fs

import "os"

const tempOpenFlags = 0

// DefaultTemp is unavailable on Windows: there is no owner comparison to make, and
// a file nobody can show to be this account's is not opened.
func DefaultTemp() *Temp { return nil }

func fileOwner(os.FileInfo) (uint32, bool) { return 0, false }
