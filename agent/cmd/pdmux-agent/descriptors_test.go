//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

const descriptorRole = "PDMUX_DESCRIPTOR_TEST_ROLE"

// [TC-PDAGENT-133] What the agent's launcher left open does not reach the agent's
// children. The test binary plays all three: this test is the launcher, a child
// gets a pipe at fd 3 the way Electron's descriptors reached the agent (inheritable)
// and runs the agent's entry, and the child's own child reports whether it still
// holds that pipe. Compared by
// inode, not by "fd 3 is open": a runtime that opens its own descriptor could take
// the free number 3.
func TestNativeInheritedDescriptors(t *testing.T) {
	for _, tc := range []struct {
		name string
		seal bool
		want string
	}{
		{"a sealed agent passes no inherited descriptor to its children", true, "closed"},
		{"control: without the seal the grandchild holds the launcher's pipe", false, "inherited"},
	} {
		t.Run("[TC-PDAGENT-133] "+tc.name, func(t *testing.T) {
			reader, writer, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer reader.Close()
			defer writer.Close()
			command := exec.Command(os.Args[0], "-test.run=^TestNativeInheritedDescriptorsHelper$", "-test.count=1")
			command.Env = append(os.Environ(), descriptorRole+"=child", "PDMUX_DESCRIPTOR_TEST_SEAL="+strconv.FormatBool(tc.seal))
			command.ExtraFiles = []*os.File{writer}
			output, err := command.CombinedOutput()
			if err != nil {
				t.Fatalf("child failed: %v\n%s", err, output)
			}
			got := ""
			for _, line := range strings.Split(string(output), "\n") {
				if value, ok := strings.CutPrefix(line, "grandchild fd 3: "); ok {
					got = strings.TrimSpace(value)
				}
			}
			if got != tc.want {
				t.Fatalf("grandchild fd 3 is %q, want %q\n%s", got, tc.want, output)
			}
		})
	}
}

// The child and grandchild of TestNativeInheritedDescriptors; skipped in a normal run.
func TestNativeInheritedDescriptorsHelper(t *testing.T) {
	switch os.Getenv(descriptorRole) {
	case "child":
		var stat syscall.Stat_t
		if err := syscall.Fstat(3, &stat); err != nil {
			t.Fatalf("the child has no fd 3: %v", err)
		}
		// The sealed case goes through the agent's own entry, so the test guards the
		// call in run() and not only the function it calls.
		if os.Getenv("PDMUX_DESCRIPTOR_TEST_SEAL") == "true" {
			if code := run([]string{"--version"}); code != 0 {
				t.Fatalf("run(--version) = %d", code)
			}
		}
		command := exec.Command(os.Args[0], "-test.run=^TestNativeInheritedDescriptorsHelper$", "-test.count=1")
		command.Env = append(os.Environ(), descriptorRole+"=grandchild", fmt.Sprintf("PDMUX_DESCRIPTOR_TEST_INODE=%d:%d", stat.Dev, stat.Ino))
		output, err := command.CombinedOutput()
		fmt.Print(string(output))
		if err != nil {
			t.Fatalf("grandchild failed: %v", err)
		}
	case "grandchild":
		var stat syscall.Stat_t
		state := "closed"
		if err := syscall.Fstat(3, &stat); err == nil && fmt.Sprintf("%d:%d", stat.Dev, stat.Ino) == os.Getenv("PDMUX_DESCRIPTOR_TEST_INODE") {
			state = "inherited"
		}
		fmt.Printf("grandchild fd 3: %s\n", state)
	default:
		t.Skip("runs only as a child of TestNativeInheritedDescriptors")
	}
}
