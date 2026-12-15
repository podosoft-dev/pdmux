//go:build !unix

package agent

import "os"

// hardLinks cannot count a file's names here: every allowed write is a person's.
func hardLinks(os.FileInfo) (uint64, bool) { return 0, false }
