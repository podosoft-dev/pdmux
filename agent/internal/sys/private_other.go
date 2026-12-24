//go:build !windows

package sys

// KeepPrivate has nothing to add where a file's mode already says who may read it.
func KeepPrivate(string) error { return nil }
