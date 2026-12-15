//go:build windows

package agent

import (
	"errors"
	"os"
)

// openFolder opens dir to read its entries.
func openFolder(dir string) (*os.File, error) {
	return os.Open(dir)
}

// folderShared cannot tell who may change a folder here: a start on Windows
// leaves the folder-trust question to a person anyway (reportableFolder), so
// the look never gets this far, and if it did it could not finish.
func folderShared(*os.File, int, int) (string, error) {
	return "", errors.New("who may change a folder is not read on Windows")
}
