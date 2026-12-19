package update

import "os/exec"

// ownGroup does nothing on Windows, where `verify` starts no other process.
func ownGroup(*exec.Cmd) {}
