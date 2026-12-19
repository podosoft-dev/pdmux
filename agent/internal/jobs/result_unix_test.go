//go:build linux || darwin

package jobs

import (
	"encoding/json"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// resultMax is the longest last line that comes whole, its line break included.
const resultMax = protocol.ExecOutputMax - outputStart - outputMark

var cutLine = regexp.MustCompile(`(?m)^… (\d+) bytes cut …$`)

// fullDisk is what a log's files are before and after writes that a full disk does not take.
type fullDisk struct {
	Before, After []string
	Printed       int64
}

// fillDisk writes a log in folder whose last writes fail as ENOSPC does: one that takes a
// part, then some that take nothing.
func fillDisk(folder string) (said fullDisk) {
	root, err := os.OpenRoot(folder)
	if err != nil {
		panic(err)
	}
	log := &logWriter{root: root, stream: Stdout}
	files := func() (names []string) {
		for _, start := range viewLog(root, Stdout).starts {
			info, _ := root.Stat(segmentName(Stdout, start))
			names = append(names, strconv.FormatInt(start, 10)+" "+strconv.FormatInt(info.Size(), 10))
		}
		return names
	}
	room := func(size uint64) {
		if err := syscall.Setrlimit(syscall.RLIMIT_FSIZE, &syscall.Rlimit{Cur: size, Max: syscall.RLIM_INFINITY & (1<<63 - 1)}); err != nil {
			panic(err)
		}
	}
	_, _ = log.Write([]byte(strings.Repeat("0123456\n", 2*segmentSize/8) + strings.Repeat("new 456\n", 1000)))
	room(segmentSize / 2)
	_, _ = log.Write([]byte(strings.Repeat("y", segmentSize-16_000)))
	said.Before = files()
	room(0)
	for range 50 {
		if n, err := log.Write([]byte("lost\n")); n != 5 || err != nil {
			panic(err)
		}
	}
	said.After, said.Printed = files(), printed(log)
	return said
}

// [TC-PDAGENT-536] What a command said last is what its step is judged by.
func TestJobResult(t *testing.T) {
	units := func(text string) int { return len(utf16.Encode([]rune(text))) }
	// logged is a stream written to a job's folder.
	logged := func(b *bench) (id string, log *logWriter) {
		id = b.written(map[string]any{recordFile: record{}})
		root, err := os.OpenRoot(b.folder(id))
		if err != nil {
			b.Fatal(err)
		}
		b.Cleanup(func() { log.close(); _ = root.Close() })
		log = &logWriter{root: root, stream: Stdout}
		return id, log
	}

	t.Run("[TC-PDAGENT-536] the first and the last line come whole after megabytes, as long as a frame can carry them", func(t *testing.T) {
		b := newBench(t)
		if resultMax < 47_000 || outputStart < 16_000 {
			t.Fatalf("the end gets %d, the start %d", resultMax, outputStart)
		}
		for _, letter := range []string{"a", "日", "\U0001F600"} {
			size := units(letter)
			line := func(n int) string { return strings.Repeat(letter, (n-1)/size) + strings.Repeat("x", (n-1)%size) + "\n" }
			first := line(outputStart)
			for over, whole := range []bool{true, false} {
				last := line(resultMax + over)
				if err := os.WriteFile(b.file("last"), []byte(last), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(b.file("first"), []byte(first), 0o600); err != nil {
					t.Fatal(err)
				}
				id := b.start(b.shell("cat first; yes 'between' | head -c 3000000; cat last"))
				b.ended(id, protocol.JobExited)
				stdout, _, cut := b.store.Output(id)
				if !cut || units(stdout) > protocol.ExecOutputMax || !utf8.ValidString(stdout) {
					t.Fatalf("%q: cut %v, %d units, valid %v", letter, cut, units(stdout), utf8.ValidString(stdout))
				}
				at := cutLine.FindStringIndex(stdout)
				if at == nil || stdout[:at[0]-1] != first {
					t.Fatalf("%q: the first line is not whole", letter)
				}
				if got := stdout[at[1]+1:] == last; got != whole {
					t.Errorf("%q: a last line of %d came whole: %v", letter, units(last), got)
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-536] every length and border gives whole characters and counts what is missing", func(t *testing.T) {
		b := newBench(t)
		const limit = protocol.ExecOutputMax
		for _, letter := range []string{"a", "日", "\U0001F600"} {
			per := units(letter)
			for shift := range 3 {
				for _, size := range []int{0, 1, limit - 3, limit - 2, limit - 1, limit, limit + 1, 3 * limit, 20 * limit} {
					whole := strings.Repeat("x", shift) + strings.Repeat(letter, size/per)
					id, log := logged(b)
					_, _ = log.Write([]byte(whole))
					// The line about a loss at the end has its room as well.
					if got, missing := viewLog(log.root, Stdout).ends(int64(len(whole)) + 5); missing < 5 || units(got) > limit || !strings.HasSuffix(got, sys.CutMark(5)) {
						t.Fatalf("%q %d after %d, with a loss: %d units, %d missing", letter, size, shift, units(got), missing)
					}
					got, _, cut := b.store.Output(id)
					if units(whole) <= limit {
						if got != whole || cut {
							t.Fatalf("%q %d after %d: %d of %d units, cut %v", letter, size, shift, units(got), units(whole), cut)
						}
						continue
					}
					said := cutLine.FindStringSubmatchIndex(got)
					if said == nil || !cut || units(got) > limit || units(got) < limit-outputMark-2 || !utf8.ValidString(got) {
						t.Fatalf("%q %d after %d: %d units, cut %v", letter, size, shift, units(got), cut)
					}
					start, end := got[:said[0]-1], got[said[1]+1:]
					missing, _ := strconv.Atoi(got[said[2]:said[3]])
					if !strings.HasPrefix(whole, start) || !strings.HasSuffix(whole, end) || len(start)+missing+len(end) != len(whole) {
						t.Fatalf("%q %d after %d: %d, %d missing, %d of %d bytes", letter, size, shift, len(start), missing, len(end), len(whole))
					}
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-536] a last line the disk did not take is said to be cut", func(t *testing.T) {
		if os.Getuid() == 0 {
			t.Skip("root writes anywhere")
		}
		b := newBench(t)
		id := b.start(b.shell("while [ ! -e go ]; do sleep 0.02; done; echo 0123456789; echo 01234 >&2; touch went; while [ ! -e end ]; do sleep 0.02; done"))
		if err := os.Chmod(b.folder(id), 0o500); err != nil {
			t.Fatal(err)
		}
		touched := func(name string) func() bool {
			return func() bool { _, err := os.Stat(b.file(name)); return err == nil }
		}
		_ = os.WriteFile(b.file("go"), nil, 0o600)
		b.eventually("it printed", touched("went"))
		time.Sleep(100 * time.Millisecond)
		if err := os.Chmod(b.folder(id), folderMode); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(b.file("end"), nil, 0o600)
		b.ended(id, protocol.JobExited)
		if stdout, stderr, cut := b.store.Output(id); stdout != sys.CutMark(11) || stderr != sys.CutMark(6) || !cut {
			t.Fatalf("the output is %q, %q, cut %v", stdout, stderr, cut)
		}
	})

	t.Run("[TC-PDAGENT-536] a disk that stays full drops no piece for an empty one, and what it lost is said", func(t *testing.T) {
		b := newBench(t)
		id := b.written(map[string]any{recordFile: record{}})
		// In a process of its own: the limit is the whole process's.
		said, err := exec.Command(b.self, "full", b.folder(id)).Output()
		var full fullDisk
		if err == nil {
			err = json.Unmarshal(said, &full)
		}
		if err != nil {
			t.Fatal(err)
		}
		if len(full.Before) != 3 || !slices.Equal(full.After, full.Before) {
			t.Errorf("the files were %v and are %v", full.Before, full.After)
		}
		// The end says how much there was.
		root, _ := b.store.open(id)
		defer root.Close()
		if err := writeWhole(root, endFile, ending{State: protocol.JobExited, StdoutBytes: full.Printed}); err != nil {
			t.Fatal(err)
		}
		stdout, _, cut := b.store.Output(id)
		if lost := sys.CutMark(segmentSize/2 - 8000 + 250); !cut || !strings.HasPrefix(stdout, "0123456\n") || !strings.HasSuffix(stdout, "y"+lost) || units(stdout) > protocol.ExecOutputMax {
			t.Errorf("cut %v, %d units, ends with %q, want %q", cut, units(stdout), stdout[len(stdout)-60:], lost)
		}
	})

	t.Run("[TC-PDAGENT-536] what comes after a loss is not read as one with what came before", func(t *testing.T) {
		b := newBench(t)
		id, log := logged(b)
		_, _ = log.Write([]byte("first\n日"[:7])) // the loss begins and ends inside a character
		_ = log.file.Close()                     // what a full disk is to the next write
		_, _ = log.Write([]byte("日lost日"[1:8]))
		_, _ = log.Write([]byte("日the result\n"[1:]))
		if stdout, _, cut := b.store.Output(id); !cut || stdout != "first\n"+sys.CutMark(1+7+2)+"the result\n" {
			t.Errorf("cut %v, %q", cut, stdout)
		}
	})

	t.Run("[TC-PDAGENT-536] an end the server was not told of stays, whatever the clock says, up to a number", func(t *testing.T) {
		b := newBench(t)
		now := time.Now()
		gone := record{StartedAt: 1, BootID: sys.BootID()}
		at := func(noted time.Time) string {
			return b.written(map[string]any{recordFile: gone, endFile: ending{State: protocol.JobExited, NotedAt: noted.Unix()}})
		}
		there := func(id string) bool { _, err := os.Stat(b.folder(id)); return err == nil }
		// Noted by a host that had no time yet, and while the server was away for long.
		boot, away := at(time.Unix(60, 0)), at(now.Add(-9*KeepFor))
		if removed := b.store.Sweep(now); removed != 0 || !there(boot) || !there(away) {
			t.Fatalf("%d removed before the server was told", removed)
		}
		// Told, they are kept from then on: the frame can have gone to a connection that was
		// dying, and the server asks again.
		b.store.MarkReported(boot)
		b.store.MarkReported(away)
		if removed := b.store.Sweep(time.Now().Add(KeepFor - time.Minute)); removed != 0 {
			t.Fatalf("%d removed right after the server was told", removed)
		}
		if removed := b.store.Sweep(time.Now().Add(KeepFor + time.Minute)); removed != 2 {
			t.Fatalf("%d removed a day after", removed)
		}
		ids := make([]string, MaxKept+3)
		for i := range ids {
			ids[i] = at(now.Add(-time.Duration(i) * time.Minute))
		}
		if removed := b.store.Sweep(now); removed != 3 {
			t.Errorf("%d of %d were removed", removed, len(ids))
		}
		for i, id := range ids {
			if there(id) != (i < MaxKept) {
				t.Errorf("the one %d back is there: %v", i, there(id))
			}
		}
	})
}
