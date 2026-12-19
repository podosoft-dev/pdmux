//go:build linux || darwin

package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// [TC-PDAGENT-528] A job runs apart from the agent: it goes on when the agent is killed,
// and the next agent finds it and how it ended.
func TestJobOutlivesItsAgent(t *testing.T) {
	t.Run("[TC-PDAGENT-528] goes on when the agent is killed, and the next one finds its end", func(t *testing.T) {
		b := newBench(t)
		spec := b.shell("echo first; while [ ! -e go ]; do sleep 0.02; done; echo last; echo wrong >&2; exit 7")
		spec.Stream = true
		text, _ := json.Marshal(spec)
		agent := exec.Command(b.self, "agent", b.root)
		agent.Stdin = bytes.NewReader(text)
		agent.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		said := &strings.Builder{}
		out, err := agent.StdoutPipe()
		if err == nil {
			err = agent.Start()
		}
		if err != nil {
			t.Fatal(err)
		}
		line := make([]byte, 5)
		_, _ = out.Read(line)
		said.Write(line)
		// The whole group, as a terminal or a shell would.
		_ = syscall.Kill(-agent.Process.Pid, syscall.SIGKILL)
		_ = agent.Wait()
		if !strings.HasPrefix(said.String(), "true") {
			t.Fatalf("the job did not start: %q", said)
		}

		got := b.store.Look(spec.ID)
		if got.State != protocol.JobRunning || got.StartedAt == nil || got.ExitCode != nil || got.EndedAt != nil || !got.Stream {
			t.Fatalf("after the agent was killed the job is %+v", got)
		}
		if ids := b.store.IDs(); !slices.Equal(ids, []string{spec.ID}) {
			t.Fatalf("a running job is not in %v", ids)
		}
		if err := os.WriteFile(b.file("go"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		got = b.ended(spec.ID, protocol.JobExited)
		if got.ExitCode == nil || *got.ExitCode != 7 || got.EndedAt == nil || *got.EndedAt < *got.StartedAt || got.TimedOut {
			t.Fatalf("the end is %+v", got)
		}
		if stdout, stderr, cut := b.store.Output(spec.ID); stdout != "first\nlast\n" || stderr != "wrong\n" || cut {
			t.Fatalf("the output is %q, %q, %v", stdout, stderr, cut)
		}
		if ids := b.store.IDs(); !slices.Equal(ids, []string{spec.ID}) {
			t.Fatalf("an end nobody was told of is not in %v", ids)
		}
		b.store.MarkReported(spec.ID)
		if ids := b.store.IDs(); len(ids) != 0 {
			t.Fatalf("a reported end is still in %v", ids)
		}
	})

	t.Run("[TC-PDAGENT-528] goes on when nobody is left to read that it started", func(t *testing.T) {
		b := newBench(t)
		// The first half of the pipe ends with SIGPIPE, and is silent only if that signal
		// does what it does by default.
		spec := b.shell("yes | head -n 1; exit 6")
		text, _ := json.Marshal(spec)
		if err := os.MkdirAll(b.folder(spec.ID), folderMode); err != nil {
			t.Fatal(err)
		}
		reader, writer, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		_ = reader.Close()
		keeper := exec.Command(b.self, Argument, b.folder(spec.ID))
		keeper.Stdin, keeper.Stdout = bytes.NewReader(text), writer
		if err := keeper.Run(); err != nil {
			t.Fatalf("the supervisor ended with %v", err)
		}
		_ = writer.Close()
		got := b.store.Look(spec.ID)
		if got.State != protocol.JobExited || *got.ExitCode != 6 {
			t.Fatalf("the job is %+v", got)
		}
		if stdout, stderr, _ := b.store.Output(spec.ID); stdout != "y\n" || stderr != "" {
			t.Fatalf("the output is %q, %q", stdout, stderr)
		}
	})

	t.Run("[TC-PDAGENT-528] keeps its files for their owner alone", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell("echo out; echo err >&2"))
		b.ended(id, protocol.JobExited)
		b.store.MarkReported(id)
		want := map[string]bool{claimFile: true, recordFile: true, endFile: true, reportedFile: true, "stdout.0": true, "stderr.0": true}
		for _, folder := range []string{b.root, b.folder(id)} {
			if info, err := os.Stat(folder); err != nil || info.Mode().Perm() != 0o700 {
				t.Errorf("%s: %v, %v", folder, info.Mode(), err)
			}
		}
		entries, _ := os.ReadDir(b.folder(id))
		for _, entry := range entries {
			info, err := entry.Info()
			if err != nil || info.Mode().Perm() != 0o600 {
				t.Errorf("%s: %v, %v", entry.Name(), info.Mode(), err)
			}
			if !want[entry.Name()] {
				t.Errorf("%s is a file nobody expects", entry.Name())
			}
			delete(want, entry.Name())
		}
		if len(want) != 0 {
			t.Errorf("not there: %v", want)
		}
	})

	t.Run("[TC-PDAGENT-528] notes the job before the command starts", func(t *testing.T) {
		b := newBench(t)
		spec := b.shell("")
		spec.Command, spec.Args = "/bin/ls", []string{filepath.Join(b.folder(spec.ID), recordFile)}
		b.start(spec)
		if got := b.ended(spec.ID, protocol.JobExited); *got.ExitCode != 0 {
			t.Fatal("the command ran before there was a record of it")
		}
	})

	t.Run("[TC-PDAGENT-528] is not ended by a command that signals its own group", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell("kill -TERM 0; sleep 300"))
		if got := b.ended(id, protocol.JobExited); *got.ExitCode != -1 {
			t.Fatalf("the end is %+v", got)
		}
	})

	t.Run("[TC-PDAGENT-528] does not bring back a folder that was removed", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell("while [ ! -e go ]; do sleep 0.02; done; echo text"))
		keeper := b.record(id).Supervisor
		removeFolder(b.folder(id))
		// Made again, for another start of the same id.
		if err := os.Mkdir(b.folder(id), folderMode); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(b.file("go"), nil, 0o600)
		b.eventually("the supervisor is gone", keeper.gone)
		if entries, err := os.ReadDir(b.folder(id)); err != nil || len(entries) != 0 {
			t.Fatalf("the folder of the next job has %v, %v", entries, err)
		}
	})

	t.Run("[TC-PDAGENT-528] stays in the process table with no ended child of its own", func(t *testing.T) {
		b := newBench(t)
		// Each of these loses its parent at once and ends a moment later.
		id := b.start(b.shell("for i in 1 2 3; do (sleep 0.2 & echo $! >> orphans); done; sleep 300"))
		keeper := b.record(id).Supervisor.PID
		b.eventually("three orphans ended", func() bool {
			text, _ := os.ReadFile(b.file("orphans"))
			return strings.Count(string(text), "\n") == 3
		})
		b.eventually("none of them is left in the table", func() bool {
			procs, _ := activity.Processes()
			children := 0
			for _, proc := range procs {
				if proc.PPID == keeper {
					children++
				}
			}
			return children == 1
		})
		b.stop(id)
	})
}

// [TC-PDAGENT-528] How a job ended is said only when it is known.
func TestJobLost(t *testing.T) {
	// check wants a lost job, and nothing about how it ended.
	check := func(b *bench, id string) {
		b.Helper()
		got := b.store.Look(id)
		if got.State != protocol.JobLost || got.ExitCode != nil || got.EndedAt != nil || got.TimedOut || got.Message == "" {
			b.Fatalf("want a lost job without an exit code, got %+v", got)
		}
		if again := b.agent(benchHost).Look(id); again.State != protocol.JobLost || again.Message != got.Message {
			b.Fatalf("the next agent says %+v", again)
		}
	}

	t.Run("[TC-PDAGENT-528] is lost when its supervisor is killed, and its processes are ended", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell("sleep 300 & echo $! > inner; wait"))
		inner, rec := b.pid("inner"), b.record(id)
		rec.Supervisor.signal(syscall.SIGKILL)
		b.eventually("the supervisor is gone", func() bool { return rec.Supervisor.gone() })
		check(b, id)
		if inner.is() || rec.Child.is() {
			t.Fatal("a lost job still runs")
		}
	})

	t.Run("[TC-PDAGENT-528] is lost when the command ended and its supervisor was killed", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell("while [ ! -e go ]; do sleep 0.02; done; exit 0"))
		rec := b.record(id)
		// Stopped, it cannot note the end it would otherwise see.
		rec.Supervisor.signal(syscall.SIGSTOP)
		if err := os.WriteFile(b.file("go"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		b.eventually("the command ended", func() bool { return rec.Child.gone() })
		rec.Supervisor.signal(syscall.SIGKILL)
		b.eventually("the supervisor is gone", func() bool { return rec.Supervisor.gone() })
		check(b, id)
	})

	for _, first := range []string{"the command", "the supervisor"} {
		t.Run("[TC-PDAGENT-528] is lost when everything is ended at once, "+first+" first", func(t *testing.T) {
			b := newBench(t)
			// exec: with a shell between, the sleep would hold the output open and the end would
			// be seen late enough by itself.
			id := b.start(b.shell("exec sleep 300"))
			rec := b.record(id)
			order := []process{*rec.Child, rec.Supervisor}
			if first == "the supervisor" {
				slices.Reverse(order)
			}
			order[0].signal(syscall.SIGTERM)
			time.Sleep(30 * time.Millisecond)
			order[1].signal(syscall.SIGTERM)
			b.ended(id, protocol.JobLost)
			check(b, id)
			if rec.Child.is() {
				t.Fatal("the command still runs")
			}
		})
	}

	t.Run("[TC-PDAGENT-528] believes no pid that another process has now", func(t *testing.T) {
		b := newBench(t)
		other := b.bystander()
		later := process{other.PID, other.Start + "0"}
		rec := record{JobID: "x", Command: "sh", StartedAt: 1, BootID: sys.BootID(), Supervisor: later, Child: &later}
		check(b, b.written(map[string]any{recordFile: rec}))
		id := b.written(map[string]any{recordFile: rec})
		if !b.store.Stop(context.Background(), id) {
			t.Fatal("a job that does not run was not stopped")
		}
		check(b, id)
		// Every way to a signal asks again by itself.
		later.signal(syscall.SIGKILL)
		if !endTree(later, 0) {
			t.Fatal("another process is taken for the job's")
		}
		time.Sleep(100 * time.Millisecond)
		if !other.is() {
			t.Fatal("another process was ended")
		}
	})

	t.Run("[TC-PDAGENT-528] is lost when the host started again", func(t *testing.T) {
		b := newBench(t)
		other := b.bystander()
		// Even a pid and a start that fit: both are counted anew by every boot.
		id := b.written(map[string]any{recordFile: record{StartedAt: 1, BootID: "another-boot", Supervisor: other, Child: &other}})
		check(b, id)
		time.Sleep(100 * time.Millisecond)
		if !other.is() {
			t.Fatal("a process of this boot was ended for a job of another")
		}
	})

	t.Run("[TC-PDAGENT-528] is neither lost nor unknown to an agent that cannot read", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell("sleep 300"))
		rec := b.record(id)
		root, err := os.OpenRoot(b.folder(id))
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		var limit syscall.Rlimit
		if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &limit); err != nil {
			t.Fatal(err)
		}
		low := limit
		low.Cur = 64
		if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &low); err != nil {
			t.Fatal(err)
		}
		var taken []*os.File
		for {
			file, err := os.Open(os.DevNull)
			if err != nil {
				break
			}
			taken = append(taken, file)
		}
		// Each of the things a look is made of, as none of them can be read.
		_, found, recordErr := readRecord(root)
		_, over, endErr := readEnding(root)
		gone, is := rec.Supervisor.gone(), rec.Supervisor.is()
		// Then whole looks, with none free, then one, then two.
		said := map[protocol.JobState]int{}
		for range 6 {
			said[b.store.Look(id).State]++
			_ = taken[0].Close()
			taken = taken[1:]
		}
		for _, file := range taken {
			_ = file.Close()
		}
		if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &limit); err != nil {
			t.Fatal(err)
		}
		if recordErr == nil || endErr == nil || found || over {
			t.Errorf("files that were not read: %v, %v; %v, %v", found, recordErr, over, endErr)
		}
		if runtime.GOOS == "linux" && (gone || is) { // macOS needs no descriptor for it
			t.Errorf("a process that was not read is gone: %v, is there: %v", gone, is)
		}
		if said[protocol.JobRunning] != 6 {
			t.Errorf("a job that runs was called %v", said)
		}
		if got := b.store.Look(id); got.State != protocol.JobRunning || got.Message != "" {
			t.Errorf("afterwards the job is %+v", got)
		}
		b.stop(id)
	})

	t.Run("[TC-PDAGENT-528] takes a broken file for no end, and no start for no job", func(t *testing.T) {
		b := newBench(t)
		rec := record{StartedAt: 1, BootID: sys.BootID(), Supervisor: process{PID: 1 << 30, Start: "1"}}
		check(b, b.written(map[string]any{recordFile: rec, endFile: `{"state":"exited","exitCo`}))
		check(b, b.written(map[string]any{recordFile: rec, endFile: `{}`}))
		check(b, b.written(map[string]any{recordFile: `{"jobId`}))
		if got := b.store.Look(b.written(map[string]any{claimFile: ""})); got.State != protocol.JobUnknown {
			t.Fatalf("a folder in which nothing started is %+v", got)
		}
		if got := b.store.Look(newID()); got.State != protocol.JobUnknown || got.Message != "" {
			t.Fatalf("a job nobody started is %+v", got)
		}
	})

	t.Run("[TC-PDAGENT-528] writes the end when the disk takes it again", func(t *testing.T) {
		if os.Getuid() == 0 {
			t.Skip("root writes anywhere")
		}
		b := newBench(t)
		id := b.start(b.shell("sleep 0.2; exit 3"))
		rec := b.record(id)
		if err := os.Chmod(b.folder(id), 0o500); err != nil {
			t.Fatal(err)
		}
		b.eventually("the command ended", func() bool { return rec.Child.gone() })
		time.Sleep(togetherWait + 200*time.Millisecond)
		got := b.store.Look(id)
		if err := os.Chmod(b.folder(id), 0o700); err != nil {
			t.Fatal(err)
		}
		if got.State != protocol.JobRunning {
			t.Fatalf("an end that is not written is told as %+v", got)
		}
		if got = b.ended(id, protocol.JobExited); got.ExitCode == nil || *got.ExitCode != 3 {
			t.Fatalf("the end is %+v", got)
		}
	})
}

// [TC-PDAGENT-528] The log of a job is bounded, keeps both ends and never a piece of a
// character.
func TestJobLog(t *testing.T) {
	t.Run("[TC-PDAGENT-528] keeps the start and the end of 50 MB", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell(`echo '{"first":1}'; yes 'on … and on 😀é' | head -c 50000001; echo; echo '{"last":1}'`))
		b.ended(id, protocol.JobExited)
		stdout, _, cut := b.store.Output(id)
		if long := len(utf16.Encode([]rune(stdout))); !cut || long > protocol.ExecOutputMax || long < protocol.ExecOutputMax-200 {
			t.Fatalf("cut %v, %d units", cut, long)
		}
		if !strings.HasPrefix(stdout, "{\"first\":1}\non … and") || !strings.HasSuffix(stdout, "\n{\"last\":1}\n") {
			t.Fatalf("the ends are %q and %q", stdout[:40], stdout[len(stdout)-40:])
		}
		// head cut the last line inside a character; nothing else may be broken.
		if broken := strings.Count(strings.ToValidUTF8(stdout, "\x00"), "\x00"); broken > 1 {
			t.Fatalf("%d broken characters", broken)
		}
		size := int64(0)
		entries, _ := os.ReadDir(b.folder(id))
		for _, entry := range entries {
			info, _ := entry.Info()
			size += info.Size()
		}
		if size > 3*segmentSize+4096 || len(entries) > 7 {
			t.Fatalf("the folder has %d bytes in %d files", size, len(entries))
		}
	})

	t.Run("[TC-PDAGENT-528] gives what is new, and says what it skipped", func(t *testing.T) {
		b := newBench(t)
		id := b.written(map[string]any{recordFile: record{}})
		root, err := os.OpenRoot(b.folder(id))
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		log := &logWriter{root: root, stream: Stdout}
		// 4 bytes each, off by one from every border there is.
		whole := "x" + strings.Repeat("😀", 1<<20/4)
		give := func(n int) { _, _ = log.Write([]byte(whole[log.at : log.at+int64(n)])) }

		give(6) // an x, a character and a quarter of one
		if data, at := b.store.Tail(id, Stdout, 0, 100); at != 0 || string(data) != "x😀" {
			t.Fatalf("first %q at %d", data, at)
		}
		give(3)
		if data, at := b.store.Tail(id, Stdout, 5, 100); at != 5 || string(data) != "😀" {
			t.Fatalf("then %q at %d", data, at)
		}
		if data, at := b.store.Tail(id, Stdout, 9, 100); len(data) != 0 || at != 9 {
			t.Fatalf("with nothing new %q at %d", data, at)
		}
		give(300)
		data, at := b.store.Tail(id, Stdout, 9, 99)
		if at <= 9 || len(data) > 99 || len(data) < 94 || string(data) != strings.Repeat("😀", len(data)/4) {
			t.Fatalf("after a jump %d bytes at %d: %q", len(data), at, data)
		}
		// Over the border of two files, read as one.
		give(segmentSize - int(log.at) + 400)
		data, at = b.store.Tail(id, Stdout, segmentSize-399, 10_000)
		if at != segmentSize-399 || len(data) < 790 || string(data) != whole[at:at+int64(len(data))] || !utf8.Valid(data) {
			t.Fatalf("over a border %d bytes at %d", len(data), at)
		}
		// Far enough that the files between are gone: nothing from before the gap.
		for log.at < int64(len(whole)) {
			give(min(30_000, len(whole)-int(log.at)))
		}
		data, at = b.store.Tail(id, Stdout, 1, 1<<20)
		if want := whole[at:]; at < segmentSize || string(data) != want {
			t.Fatalf("over a gap %d bytes at %d, want %d", len(data), at, len(want))
		}
		if entries, _ := filepath.Glob(filepath.Join(b.folder(id), "stdout.*")); len(entries) != 3 {
			t.Fatalf("the files are %v", entries)
		}
	})

	t.Run("[TC-PDAGENT-528] never fails the command, and counts what it could not write", func(t *testing.T) {
		b := newBench(t)
		id := b.written(map[string]any{recordFile: record{}})
		root, err := os.OpenRoot(b.folder(id))
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		log := &logWriter{root: root, stream: Stdout}
		write := func(text string) {
			if n, err := log.Write([]byte(text)); n != len(text) || err != nil {
				t.Fatalf("the command was told %d, %v", n, err)
			}
		}
		write("before\n")
		_ = log.file.Close() // what a full disk is to the next write
		write("lost\n")
		write("after\n")
		if stdout, _, cut := b.store.Output(id); stdout != "before\n"+sys.CutMark(5)+"after\n" || !cut {
			t.Fatalf("the output is %q, %v", stdout, cut)
		}
	})
}
