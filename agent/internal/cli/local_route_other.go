//go:build !unix

package cli

// ownSocket: no session asks an agent here (internal/local).
func ownSocket(string) bool { return false }
