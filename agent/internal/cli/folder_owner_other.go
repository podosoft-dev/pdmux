//go:build !unix

package cli

// folderOwner is not known where a folder has no uid; `doctor` then names no command.
func folderOwner(string) (int, bool) { return 0, false }
