package jobs

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// A job's folder is <root>/<host id>/<job id>, 0700 with files 0600:
//
//	claim            the supervisor that has this folder was here first
//	job.json         the job, written before its command begins
//	end.json         how it ended, whole or not there
//	stop             the agent asked for the end
//	reported         the end was told to the server
//	stdout.<offset>  pieces of the log (log.go), stderr.<offset> the same
const (
	claimFile    = "claim"
	recordFile   = "job.json"
	endFile      = "end.json"
	stopFile     = "stop"
	reportedFile = "reported"

	folderMode = 0o700
	fileMode   = 0o600
)

// record is job.json. ⚠ NEVER THE ARGUMENTS, THE INPUT OR THE ENVIRONMENT: the file
// outlives the command.
type record struct {
	JobID      string  `json:"jobId"`
	Command    string  `json:"command"` // its file name, without the path
	StartedAt  int64   `json:"startedAt"`
	TimeoutMs  int64   `json:"timeoutMs"`
	Stream     bool    `json:"stream"`
	BootID     string  `json:"bootId"`
	Supervisor process `json:"supervisor"`
	// Child is the command's process, written down before the command begins in it.
	Child *process `json:"child,omitempty"`
}

// ending is end.json.
type ending struct {
	State    protocol.JobState `json:"state"`
	ExitCode *int              `json:"exitCode"`
	EndedAt  *int64            `json:"endedAt"`
	TimedOut bool              `json:"timedOut"`
	Message  string            `json:"message"`
	// NotedAt is when this was written, which a lost job has too.
	NotedAt int64 `json:"notedAt"`
	// How much the command printed. The files hold less of it where the disk was full.
	StdoutBytes int64 `json:"stdoutBytes"`
	StderrBytes int64 `json:"stderrBytes"`
}

// syncFile puts a file on the disk, which can take long; a spec makes it.
var syncFile = (*os.File).Sync

// writeWhole writes a file whole or not at all. ⚠ NOT state.WriteFilePrivate: that one
// makes the folder, and would bring back a job the agent has removed.
func writeWhole(root *os.Root, name string, value any) error {
	text, err := json.Marshal(value)
	if err != nil {
		return err
	}
	draft := name + ".tmp"
	file, err := root.OpenFile(draft, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, fileMode)
	if err != nil {
		return err
	}
	_, err = file.Write(text)
	if err == nil {
		err = syncFile(file)
	}
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err == nil {
		err = root.Rename(draft, name)
	}
	if err != nil {
		_ = root.Remove(draft)
	}
	return err
}

// touch makes an empty file; one that is there already is as good.
func touch(root *os.Root, name string) error {
	file, err := root.OpenFile(name, os.O_CREATE|os.O_WRONLY, fileMode)
	if err != nil {
		return err
	}
	return file.Close()
}

func has(root *os.Root, name string) bool {
	_, err := root.Stat(name)
	return err == nil
}

// readRecord reads job.json. found is false when there is none: the command never
// started. One that says nothing usable is found and empty: a command ran here, and no
// process is believed to be its. An error says that nobody knows, at this moment.
func readRecord(root *os.Root) (rec record, found bool, err error) {
	text, err := root.ReadFile(recordFile)
	if errors.Is(err, fs.ErrNotExist) {
		return record{}, false, nil
	}
	if err != nil {
		return record{}, false, err
	}
	if json.Unmarshal(text, &rec) != nil {
		return record{}, true, nil
	}
	return rec, true, nil
}

// readEnding reads end.json, in the same way; one that says nothing usable is no end.
func readEnding(root *os.Root) (end ending, ended bool, err error) {
	text, err := root.ReadFile(endFile)
	if errors.Is(err, fs.ErrNotExist) {
		return ending{}, false, nil
	}
	if err != nil {
		return ending{}, false, err
	}
	if json.Unmarshal(text, &end) != nil || !(Status{State: end.State}).Ended() {
		return ending{}, false, nil
	}
	return end, true, nil
}

// removeFolder removes a job's folder, its record first: a removal cut short leaves a
// folder that is no job, not a job without its end.
func removeFolder(folder string) {
	_ = os.Remove(filepath.Join(folder, recordFile))
	_ = os.RemoveAll(folder)
}
