//go:build !windows

package activity

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestTranscriptPathAtEveryReport(t *testing.T) {
	t.Run("[TC-PDAGENT-333] a transcript path goes out only as one name of the user's own file, opened where its resolved folder is, and is checked again at every report", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "projects")
		work := filepath.Join(root, "-work")
		elsewhere := t.TempDir()
		for _, dir := range []string{work, elsewhere} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		write := func(path string) string {
			t.Helper()
			if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			return path
		}
		own := write(filepath.Join(work, "own.jsonl"))
		key := write(filepath.Join(elsewhere, "id_ed25519"))
		twin := write(filepath.Join(work, "twin.jsonl"))
		hardOut := filepath.Join(work, "key.jsonl")
		hardIn := filepath.Join(work, "twin-again.jsonl")
		for _, pair := range [][2]string{{key, hardOut}, {twin, hardIn}} {
			if err := os.Link(pair[0], pair[1]); err != nil {
				t.Fatal(err)
			}
		}
		dangling := filepath.Join(root, "gone")
		if err := os.Symlink(filepath.Join(elsewhere, "not-yet"), dangling); err != nil {
			t.Fatal(err)
		}
		alias := filepath.Join(root, "alias")
		if err := os.Symlink(work, alias); err != nil {
			t.Fatal(err)
		}
		fifo := filepath.Join(work, "fifo.jsonl")
		if err := syscall.Mkfifo(fifo, 0o600); err != nil {
			t.Fatal(err)
		}
		roots := []string{root}
		uid := os.Getuid()
		for _, c := range []struct {
			path string
			want bool
			why  string
		}{
			{own, true, "the user's own transcript in the CLI's folder"},
			{filepath.Join(alias, "own.jsonl"), true, "a folder link that resolves inside the CLI's folder"},
			{hardOut, false, "a second name, inside, of a file outside"},
			{hardIn, false, "a second name of a transcript inside"},
			{twin, false, "the first name of a file that has a second"},
			{filepath.Join(work, "later.jsonl"), false, "not written yet"},
			{filepath.Join(dangling, "later.jsonl"), false, "not written yet, below a folder link that points outside"},
			{fifo, false, "a FIFO"},
		} {
			start := time.Now()
			if got := reportableTranscript(c.path, roots, uid); got != c.want {
				t.Errorf("%s (%s): reportable %v, want %v", c.path, c.why, got, c.want)
			}
			if took := time.Since(start); took > time.Second {
				t.Errorf("%s (%s): took %v", c.path, c.why, took)
			}
		}
		if reportableTranscript(own, roots, uid+1) {
			t.Errorf("another user's file was reportable")
		}

		// The open follows no link, whatever it points at: a link to the
		// user's own single file is refused at the open.
		single := write(filepath.Join(elsewhere, "single.jsonl"))
		toSingle := filepath.Join(work, "to-single.jsonl")
		if err := os.Symlink(single, toSingle); err != nil {
			t.Fatal(err)
		}
		if _, _, ok := singleFile(toSingle, uid); ok {
			t.Errorf("the open followed a link to %s", single)
		}
		if file, _, ok := singleFile(single, uid); !ok {
			t.Errorf("%s itself did not open", single)
		} else {
			file.Close()
		}

		// A swap between the open and the checks after it: the name now names
		// another file, or the folder now resolves elsewhere.
		swapped := write(filepath.Join(work, "swapped.jsonl"))
		// A second name of a file outside, renamed over the one checked.
		other := filepath.Join(work, "other.jsonl")
		if err := os.Link(write(filepath.Join(elsewhere, "pair")), other); err != nil {
			t.Fatal(err)
		}
		for _, c := range []struct {
			why  string
			path string
			swap func(named string)
		}{
			{"a second name of a file outside renamed over the file", swapped, func(named string) {
				if err := os.Rename(other, named); err != nil {
					t.Fatal(err)
				}
			}},
			// [TC-PDAGENT-348] The file replaced by a link to a file outside: the
			// file opened is still open, so its inode cannot go to the link.
			{"the file replaced by a link to a file outside", swapped, func(named string) {
				if runtime.GOOS == "linux" && !openHere(t, named) {
					t.Errorf("the file was not open when the name was read again")
				}
				if err := os.Remove(named); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(single, named); err != nil {
					t.Fatal(err)
				}
			}},
			{"the folder swapped for a link outside", filepath.Join(alias, "own-again.jsonl"), func(string) {
				if err := os.Remove(alias); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(elsewhere, alias); err != nil {
					t.Fatal(err)
				}
			}},
		} {
			if c.path != swapped {
				write(filepath.Join(work, "own-again.jsonl"))
			} else {
				_ = os.Remove(swapped)
				write(swapped)
			}
			transcriptOpened = c.swap
			got := reportableTranscript(c.path, roots, uid)
			transcriptOpened = nil
			if got {
				t.Errorf("%s after the open was reported", c.why)
			}
		}
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(work, alias); err != nil {
			t.Fatal(err)
		}

		// Every report checks again: the file swapped for a link after a report
		// that took it, and a file written where a missing one was.
		checks := newTranscriptChecks()
		if !checks.reportable(own, roots) {
			t.Fatalf("%s was not reportable", own)
		}
		if err := os.Remove(own); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(key, own); err != nil {
			t.Fatal(err)
		}
		if checks.reportable(own, roots) {
			t.Errorf("a transcript swapped for a link to %s was reported", key)
		}
		later := filepath.Join(work, "later.jsonl")
		if checks.reportable(later, roots) {
			t.Fatalf("%s was reportable before it was written", later)
		}
		write(later)
		if !checks.reportable(later, roots) {
			t.Errorf("%s was not reportable once written", later)
		}
		// The dangling folder link comes to point outside with a file there.
		if err := os.MkdirAll(filepath.Join(elsewhere, "not-yet"), 0o700); err != nil {
			t.Fatal(err)
		}
		write(filepath.Join(elsewhere, "not-yet", "later.jsonl"))
		if checks.reportable(filepath.Join(dangling, "later.jsonl"), roots) {
			t.Errorf("a file outside, reached through a folder link, was reported")
		}
	})
}

// openHere is whether this process holds name open (Linux: /proc/self/fd).
func openHere(t *testing.T, name string) bool {
	t.Helper()
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if target, err := os.Readlink(filepath.Join("/proc/self/fd", entry.Name())); err == nil && target == name {
			return true
		}
	}
	return false
}

// The name read again must still be the regular file opened:
// a link that took the file's inode number (as one did in review on ext4 once
// the file was closed) is not.
func TestTranscriptSameRegular(t *testing.T) {
	t.Run("[TC-PDAGENT-348] the name read again is the regular file opened, not a link that took its inode number", func(t *testing.T) {
		dir := t.TempDir()
		path, link := filepath.Join(dir, "own.jsonl"), filepath.Join(dir, "link.jsonl")
		if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(path, link); err != nil {
			t.Fatal(err)
		}
		opened, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		now, err := os.Lstat(link)
		if err != nil {
			t.Fatal(err)
		}
		if !sameRegular(opened, opened) {
			t.Fatal("the file itself is not the file opened")
		}
		other := filepath.Join(dir, "other.jsonl")
		if err := os.WriteFile(other, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if another, err := os.Lstat(other); err != nil || sameRegular(opened, another) {
			t.Fatalf("another regular file was read as the file opened (%v)", err)
		}
		sameFile = func(os.FileInfo, os.FileInfo) bool { return true }
		defer func() { sameFile = os.SameFile }()
		if sameRegular(opened, now) {
			t.Fatal("a link with the file's inode number was read as the file opened")
		}
	})
}

// What the report check keeps out, as a heartbeat carries it:
// a record edited by hand to hold a path with an empty or a dot part (the
// server refuses the whole heartbeat for one) and a file directly in the CLI's
// projects folder (a transcript is in a project's folder) go out as the
// conversation's id alone; a check that does not end in time holds no pass.
func TestTranscriptReportBounds(t *testing.T) {
	t.Run("[TC-PDAGENT-349] a path with an empty or a dot part, a file right below the projects folder and a check past its bound go out as the id alone", func(t *testing.T) {
		shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}
		claude := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
		clock := time.Now()
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		root := filepath.Join(t.TempDir(), "projects")
		project := filepath.Join(root, "-work-proj")
		if err := os.MkdirAll(project, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{filepath.Join(project, conversationA+".jsonl"), filepath.Join(root, conversationA+".jsonl")} {
			if err := os.WriteFile(name, []byte("{}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		observer := NewObserver(Options{Snapshot: fakeTable{procs: []Proc{shell, claude}}.snapshot, Hooks: store, Now: func() time.Time { return clock }, TranscriptRoots: []string{root}})
		frame := func(transcript string) string {
			t.Helper()
			record := HookRecord{Adapter: "claude", State: StateIdle, Event: "SessionStart", PID: 600, At: clock.UnixMilli(), Boot: BootID(),
				Conversation: conversationA, ConversationTranscript: transcript}
			if err := store.Write("n-hand", record); err != nil {
				t.Fatal(err)
			}
			data, err := json.Marshal(observer.Begin().Observe(Target{Key: "n-hand", ShellPID: 100}))
			if err != nil {
				t.Fatal(err)
			}
			return string(data)
		}
		good := filepath.Join(project, conversationA+".jsonl")
		if got := frame(good); !strings.Contains(got, `"conversation":{"id":"`+conversationA+`","transcript":"`+good+`"}`) {
			t.Fatalf("the clean path did not go out: %s", got)
		}
		for _, path := range []string{
			root + "//-work-proj/" + conversationA + ".jsonl",
			root + "/./-work-proj/" + conversationA + ".jsonl",
			root + "/-work-proj/../-work-proj/" + conversationA + ".jsonl",
			filepath.Join(root, conversationA+".jsonl"),
		} {
			if got := frame(path); !strings.Contains(got, `"conversation":{"id":"`+conversationA+`"}`) {
				t.Errorf("%s: %s", path, got)
			}
		}

		// A check held past rowReadLimit (a home on a file system that stopped
		// answering): the report goes without the path, at the bound, and the next
		// report does not wait on the held one.
		release := make(chan struct{})
		transcriptOpened = func(string) { <-release }
		defer func() { transcriptOpened = nil }()
		checks := newTranscriptChecks()
		start := time.Now()
		if checks.reportable(good, []string{root}) {
			t.Fatal("a held check reported the path")
		}
		if took := time.Since(start); took < rowReadLimit || took > rowReadLimit+time.Second {
			t.Fatalf("a held check took %v", took)
		}
		start = time.Now()
		if checks.reportable(good, []string{root}) || time.Since(start) > 50*time.Millisecond {
			t.Fatalf("a second check waited on the held one: %v", time.Since(start))
		}
		close(release)
		// The held check read transcriptOpened; it is put back only once that check
		// said it ended (busy), or the two are a data race.
		for deadline := time.Now().Add(5 * time.Second); checks.busy.Load(); time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("the held check never ended")
			}
		}
		transcriptOpened = nil
		if !checks.reportable(good, []string{root}) {
			t.Fatal("a check after the held one ended did not report the path")
		}
	})
}
