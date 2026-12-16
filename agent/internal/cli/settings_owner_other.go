//go:build windows

package cli

import (
	"io/fs"
	"os"
)

// keepOwner has nothing to do here: a new file takes its folder's access list.
func keepOwner(*os.File, fs.FileInfo) error { return nil }
