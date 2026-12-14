//go:build windows

package activity

import "os"

// ownedBy is true on Windows: a file's owner is an SID, not a uid, and the
// transcripts live in the user's own profile, which other users cannot write.
func ownedBy(os.FileInfo, int) bool { return true }
