//go:build !unix

package cli

import "io/fs"

// There is no root here, so nothing is read or run with its rights.
var (
	asRoot           = func() bool { return false }
	systemUID uint32 = 0
)

// rootMayRead is nothing here: there is no root, and readNoFollow is for a system
// install on a Unix host.
func rootMayRead(string, fs.FileInfo) error { return nil }
