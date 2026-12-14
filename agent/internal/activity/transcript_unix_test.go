//go:build !windows

package activity

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestPromptRowFileKinds(t *testing.T) {
	t.Run("[TC-PDAGENT-222] a FIFO named like a transcript is refused without waiting for a writer", func(t *testing.T) {
		path, roots := transcriptAt(t, rowWakeup)
		fifo := filepath.Join(filepath.Dir(path), "s5.jsonl")
		if err := syscall.Mkfifo(fifo, 0o600); err != nil {
			t.Fatal(err)
		}
		if file, ok := openTranscript(fifo, roots); ok {
			file.Close()
			t.Fatal("a FIFO was opened as a transcript")
		}
		done := make(chan bool, 1)
		go func() {
			_, found, ok := readPromptRow(fifo, "p-wake", roots)
			done <- found || ok
		}()
		select {
		case read := <-done:
			if read {
				t.Fatal("a FIFO was read as a transcript")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("opening a FIFO waited for a writer")
		}
	})
}

func TestPromptRowFileChecks(t *testing.T) {
	t.Run("[TC-PDAGENT-280] a transcript of another user is not read", func(t *testing.T) {
		path, roots := transcriptAt(t, rowWakeup)
		reader := newTranscriptReader()
		if origin, found, ok := reader.read(path, "p-wake", roots); !ok || !found || origin != rowSystem {
			t.Fatalf("the agent's own: %q %v %v", origin, found, ok)
		}
		// The file stays this user's; the reader is told it runs as another.
		other := newTranscriptReader()
		other.uid = os.Getuid() + 1
		if _, found, ok := other.read(path, "p-wake", roots); found || ok {
			t.Fatalf("another user's transcript: found %v ok %v, want refused", found, ok)
		}
	})

	t.Run("[TC-PDAGENT-283] a link put in the transcript's place after it was resolved is refused, and a file that grows is read only to its measured size", func(t *testing.T) {
		path, roots := transcriptAt(t, rowTypedPrompt)
		outside := filepath.Join(t.TempDir(), "s1.jsonl")
		writeRows(t, outside, strings.Replace(rowTypedPrompt, `"promptSource":"typed"`, `"promptSource":"system"`, 1))
		swapped := newTranscriptReader()
		swapped.step = func(step, real string) {
			if step != "resolved" {
				return
			}
			if err := os.Remove(real); err != nil {
				t.Error(err)
			}
			if err := os.Symlink(outside, real); err != nil {
				t.Error(err)
			}
		}
		if origin, found, ok := swapped.read(path, "p-typed", roots); found || ok {
			t.Fatalf("read through a link swapped in: %q %v %v", origin, found, ok)
		}

		// The file grows between its size and the read: what grew is not read.
		path, roots = transcriptAt(t, rowNotice)
		grown := newTranscriptReader()
		grown.step = func(step, real string) {
			if step == "measured" {
				writeRows(t, real, strings.Repeat(`{"type":"assistant"}`+"\n", transcriptTail/20)+rowTypedPrompt)
			}
		}
		if _, found, ok := grown.read(path, "p-typed", roots); found || !ok {
			t.Fatalf("a row written after the size was measured was read: found %v ok %v", found, ok)
		}
	})
}
