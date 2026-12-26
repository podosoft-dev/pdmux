//go:build linux || darwin

package cli

import (
	"errors"
	"os"
	"os/exec"
	"testing"
)

// TestMain makes this binary the program that writeCLI put somewhere: it runs the script beside it.
func TestMain(m *testing.M) {
	script := os.Args[0] + ".sh"
	if _, err := os.Stat(script); err != nil {
		os.Exit(m.Run())
	}
	child := exec.Command(script, os.Args[1:]...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	err := child.Run()
	var ended *exec.ExitError
	if errors.As(err, &ended) {
		os.Exit(ended.ExitCode())
	}
	if err != nil {
		os.Exit(127)
	}
	os.Exit(0)
}

// writeCLI puts a stand-in for an AI CLI at path, which runs script as its child.
//
// ⚠ NOT THE SCRIPT ITSELF: a process is known by the name of its file, and on macOS a script has its shell's.
func writeCLI(t *testing.T, path, script string) {
	t.Helper()
	writeFileAt(t, path+".sh", script, 0o700)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(self, path); err != nil {
		t.Fatal(err)
	}
}
