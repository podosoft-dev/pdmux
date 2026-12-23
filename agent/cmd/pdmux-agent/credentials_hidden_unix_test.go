//go:build linux || darwin

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// begin starts a script whose output is asked for while it runs, as a command or a job.
func (a *realAgent) begin(job bool, script string) (id string) {
	a.Helper()
	yes := true
	id = a.id()
	if job {
		a.send(&protocol.JobStartFrame{Job: protocol.AgentJobStart{JobID: id, Command: "sh", Args: []string{"-c", script}, TimeoutMs: 30_000, Stream: &yes}})
		return id
	}
	frame := protocol.NewAgentExec()
	frame.CommandID, frame.Command, frame.Args, frame.TimeoutMs, frame.Stream = id, "sh", []string{"-c", script}, 30_000, &yes
	a.send(&protocol.ExecFrame{Exec: frame})
	return id
}

// live is what has come of a script's standard output.
func (a *realAgent) live(id string) (text string) {
	for _, frame := range upstream[*protocol.ExecOutputFrame](a) {
		if frame.Output.CommandID == id {
			text += frame.Output.Stdout
		}
	}
	return text
}

// result waits for the end of a script and gives both of its streams.
func (a *realAgent) result(job bool, id string) (stdout, stderr string) {
	a.Helper()
	eventuallyTrue(a.T, "the end of a script", func() bool {
		for _, frame := range upstream[*protocol.JobStateFrame](a) {
			if job && frame.Job.JobID == id && frame.Job.State == protocol.JobExited {
				stdout, stderr = frame.Job.Stdout, frame.Job.Stderr
				return true
			}
		}
		for _, frame := range upstream[*protocol.ExecResultFrame](a) {
			if !job && frame.Result.CommandID == id {
				stdout, stderr = frame.Result.Stdout, frame.Result.Stderr
				return true
			}
		}
		return false
	})
	return stdout, stderr
}

func TestCredentialsInOutput(t *testing.T) {
	const secret, inFile = "sentinel-e07c-🙂-value", "{\"token\":\n \"sentinel-41d9-file\"}"
	kinds := map[string]bool{"a command": false, "a job": true}

	t.Run("[TC-PDAGENT-563][TC-PDAGENT-551] the result, the live output and a job's log have none of them", func(t *testing.T) {
		a := newRealAgent(t)
		a.run()
		a.open("native", "one")
		file := a.file("auth.json", inFile+"\n")
		a.give(a.env("SPEC_KEY", secret), file)
		path := filepath.Join(a.home, "auth.json")
		for name, job := range kinds {
			goOn := filepath.Join(a.home, "go-"+a.id())
			// The last line is a prompt that ends like a value begins, and is seen before the end.
			id := a.begin(job, `echo "<$SPEC_KEY>"; echo "err <$SPEC_KEY>" >&2; cat auth.json; echo plain 🙂; printf 'more? sen'
while [ ! -e `+goOn+` ]; do sleep 0.02; done; echo; printf sentinel-e07`)
			eventuallyTrue(t, "the prompt of "+name, func() bool { return strings.HasSuffix(a.live(id), "more? sen") })
			want := "<***>\n***\nplain 🙂\nmore? sen"
			if got := a.live(id); got != want {
				t.Errorf("while %s ran: %q", name, got)
			}
			a.nowhere("sentinel-e07c", a.log.Name())
			a.nowhere("sentinel-41d9", path)
			if err := os.WriteFile(goOn, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if stdout, stderr := a.result(job, id); stdout != want+"\nsentinel-e07" || stderr != "err <***>\n" {
				t.Errorf("%s gave %q and %q", name, stdout, stderr)
			}
		}
		a.nowhere("sentinel-e07c")
	})

	t.Run("[TC-PDAGENT-563] a value at the place where a long output is cut leaves no part of itself", func(t *testing.T) {
		a := newRealAgent(t)
		a.run()
		a.give(a.env("SPEC_KEY", secret))
		for name, job := range kinds {
			// Longer than a frame, and nothing but the value: wherever the cut is, it is in one.
			stdout, _ := a.result(job, a.begin(job, `i=0; while [ $i -lt 9000 ]; do printf '%s,' "$SPEC_KEY"; i=$((i+1)); done; printf '%70000s'; printf '%s' "$SPEC_KEY"`))
			if strings.Contains(stdout, "sentinel") || strings.Contains(stdout, "value") || !strings.HasPrefix(stdout, "***,***,") || !strings.HasSuffix(stdout, " ***") {
				t.Errorf("%s gave %.60q … %q", name, stdout, stdout[max(0, len(stdout)-60):])
			}
		}
	})

	t.Run("[TC-PDAGENT-565] a value that was replaced or taken away is hidden until what was given it ends", func(t *testing.T) {
		a := newRealAgent(t)
		_, stop := a.run()
		a.open("native", "one")
		item, file := a.env("SPEC_KEY", secret), a.file("auth.json", inFile)
		a.give(item, file)
		goOn := filepath.Join(a.home, "go")
		script := `text=$(cat auth.json); echo ready; while [ ! -e ` + goOn + ` ]; do sleep 0.02; done; echo "<$SPEC_KEY> $text"`
		command, job := a.begin(false, script), a.begin(true, script)
		eventuallyTrue(t, "both to have read the file", func() bool { return a.live(command) == "ready\n" && a.live(job) == "ready\n" })
		next := a.env("SPEC_KEY", "another-value-of-it")
		next.ID = item.ID
		a.give(next, file)
		a.give()
		// Another command says nothing of the values the first one has.
		if got := a.exec("sh", "-c", "echo 'sentinel-e07c-🙂-value'"); got.Stdout != "***\n" {
			t.Errorf("another command printed it: %q", got.Stdout)
		}
		if err := os.WriteFile(goOn, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		for kind, id := range map[bool]string{false: command, true: job} {
			if stdout, _ := a.result(kind, id); stdout != "ready\n<***> ***\n" {
				t.Errorf("job %t: it gave %q", kind, stdout)
			}
		}
		stop()
		a.nowhere("sentinel-e07c")
	})

	t.Run("[TC-PDAGENT-565] a job goes on hiding them when its agent is gone, and the next agent knows the files", func(t *testing.T) {
		a := newRealAgent(t)
		_, stop := a.run()
		a.open("native", "one")
		a.give(a.env("SPEC_KEY", secret), a.file("auth.json", inFile))
		goOn, wrote := filepath.Join(a.home, "go"), filepath.Join(a.home, "wrote")
		job := a.begin(true, `echo ready; while [ ! -e `+goOn+` ]; do sleep 0.02; done; echo "<$SPEC_KEY>"; touch `+wrote+`; sleep 0.1`)
		eventuallyTrue(t, "the job to run", func() bool { return a.live(job) == "ready\n" })
		stop()
		if err := os.WriteFile(goOn, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		eventuallyTrue(t, "the job to print", func() bool { return a.there("wrote") })
		a.run()
		if stdout, _ := a.result(true, job); stdout != "ready\n<***>\n" {
			t.Errorf("the job gave %q", stdout)
		}
		// No list has come: what the files hold is read from them.
		if got := a.exec("cat", "auth.json"); got.Stdout != "***" {
			t.Errorf("the next agent's command printed %q", got.Stdout)
		}
	})
}
