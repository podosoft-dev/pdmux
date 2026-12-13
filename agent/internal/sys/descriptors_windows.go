//go:build windows

package sys

// SealInheritedDescriptors does nothing on Windows: Go starts every child with an
// explicit list of the handles it may inherit (its standard streams and
// ExtraFiles), so nothing the launcher left open reaches the session engine or a
// shell. See the Unix version for why the other platforms need it.
func SealInheritedDescriptors() {}
