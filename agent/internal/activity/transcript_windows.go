//go:build windows

package activity

import (
	"os"

	"golang.org/x/sys/windows"
)

// ownedBy is true on Windows: a file's owner is an SID, not a uid, and the
// transcripts live in the user's own profile, which other users cannot write.
func ownedBy(os.FileInfo, int) bool { return true }

// singleFile opens path without following a link or a junction at its last
// part, and is the file's information when it is a regular file with exactly
// one link, with the open file, which the caller closes.
func singleFile(path string, _ int) (*os.File, os.FileInfo, bool) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, nil, false
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, nil, false
	}
	file := os.NewFile(uintptr(handle), path)
	var data windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &data) != nil || data.NumberOfLinks != 1 ||
		data.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 {
		file.Close()
		return nil, nil, false
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		file.Close()
		return nil, nil, false
	}
	return file, info, true
}
