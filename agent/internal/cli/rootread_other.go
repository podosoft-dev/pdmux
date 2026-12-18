//go:build !unix

package cli

import "io/fs"

// rootMayRead is nothing here: there is no root, and readNoFollow is for a system
// install on a Unix host.
func rootMayRead(string, fs.FileInfo) error { return nil }
