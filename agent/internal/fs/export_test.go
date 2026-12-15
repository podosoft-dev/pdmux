package fs

import "os"

// WithoutPlace makes the handle's real place unknowable, as on a system that cannot say.
func WithoutPlace(restore func(func())) {
	before := placeOf
	placeOf = func(*os.File) string { return "" }
	restore(func() { placeOf = before })
}

// WithFolderEntryLimit lowers the number of config-folder entries that are looked at.
func WithFolderEntryLimit(n int, restore func(func())) {
	before := folderEntryLimit
	folderEntryLimit = n
	restore(func() { folderEntryLimit = before })
}
