//go:build !linux && !darwin

package cli

import "testing"

// opencodeSays has nothing here: the plugin is run with an agent that is a shell script.
func opencodeSays(*testing.T, string, string) map[string]string { return nil }
