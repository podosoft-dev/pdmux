package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// Store is the agent's side of the jobs under one folder.
//
// ⚠ ONE STATE FOLDER CAN HOLD THE JOBS OF SEVERAL HOSTS: of two agents of one account, each
// with its own server, or of one agent that was removed and installed for another. Each
// host's jobs are in a folder named by the host's id, and an agent tells, sends, stops and
// starts only those of the host its server welcomed it as. What it does for the others is
// what nobody else may be there for: it ends what a dead supervisor left, and removes old
// files where no agent holds the folder.
type Store struct {
	root, executable string
	// host names the folder of this agent's jobs; nil until a server said which host it is.
	host atomic.Pointer[string]
	// held are the folders no other agent may tidy, by name (hold).
	holding sync.Mutex
	held    map[string]*os.File
	// starting makes the limit exact: one start at a time counts and starts.
	starting sync.Mutex
	// settling lets one look at a time end what a lost job left and note it.
	settling sync.Mutex
}

// Open is the store in root, which need not exist yet. executable is the binary that has
// the supervisor. ⚠ TAKE ITS PATH ONCE, WHEN THE AGENT STARTS: after an update the
// running binary's own path ends in " (deleted)".
func Open(root, executable string) *Store { return &Store{root: root, executable: executable} }

// Own says which host this agent is, as its server named it. ⚠ THE HOST'S ID AND NOT THE
// SERVER'S ADDRESS: the same host goes on with its jobs when its server is reached by another
// address. No server gives two hosts one id, and nothing of it is secret.
func (s *Store) Own(hostID string) {
	if name, ok := folderName(hostID); ok {
		s.host.Store(&name)
	}
}

// Host is the host Own named, "" before that.
func (s *Store) Host() string {
	if name := s.host.Load(); name != nil {
		return *name
	}
	return ""
}

// folder is the folder of one of this host's jobs. ok is false when there can be none.
func (s *Store) folder(id string) (path string, ok bool) {
	name, ok := folderName(id)
	host := s.Host()
	return filepath.Join(s.root, host, name), ok && host != ""
}

// hold keeps other agents from removing the files of this one's jobs: those of its host, and
// as long as it has not been welcomed, those of every host there is, as each could be its
// own. An end the server was not told of outlasts any time without a connection that way.
func (s *Store) hold() {
	s.holding.Lock()
	defer s.holding.Unlock()
	host, held := s.Host(), map[string]*os.File{}
	for _, name := range foldersIn(s.root) {
		if host != "" && name != host {
			continue
		}
		file := s.held[name]
		if file == nil {
			file = lockFolder(filepath.Join(s.root, name), false)
		}
		if file != nil {
			held[name] = file
		}
	}
	for name, file := range s.held {
		if held[name] == nil {
			_ = file.Close()
		}
	}
	s.held = held
}

// answer is the one line a supervisor writes before it goes on alone.
type answer struct {
	// Started, or Taken: another supervisor has this job. Neither, with a Code: refused.
	Started bool   `json:"started"`
	Taken   bool   `json:"taken"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Start starts a job, or returns why it did not. nil also when the job is there already,
// whoever started it and whether or not it still runs: Look says. When ctx ends first
// the answer is a refusal, but the job may have started and the next agent finds it.
func (s *Store) Start(ctx context.Context, spec Spec) *Refusal {
	if !Supported {
		return &Refusal{CodeUnsupported, "This host cannot run detached jobs"}
	}
	folder, ok := s.folder(spec.ID)
	if !ok || spec.Command == "" || spec.Timeout <= 0 {
		return &Refusal{CodeStartFailed, "The job needs a host, an id, a command and a time limit"}
	}
	s.starting.Lock()
	defer s.starting.Unlock()
	// Before the limit: to ask again for a job that is there starts nothing.
	if known(folder) {
		return nil
	}
	if s.running() >= MaxRunning {
		return &Refusal{CodeLimit, "This host already runs as many jobs as it may"}
	}
	if spec.Cwd == "" {
		spec.Cwd, _ = os.Getwd()
	}
	for _, dir := range []string{s.root, filepath.Dir(folder)} {
		if err := state.EnsureDir(dir); err != nil {
			return &Refusal{CodeStartFailed, "The folder for jobs cannot be used: " + err.Error()}
		}
	}
	s.hold()
	// One that is there without a record is left for the supervisors to settle (claim).
	if err := os.Mkdir(folder, folderMode); err != nil && !errors.Is(err, fs.ErrExist) {
		return &Refusal{CodeStartFailed, "The job's folder cannot be made: " + err.Error()}
	}
	got := s.launch(ctx, folder, spec)
	if got.Started || known(folder) {
		return nil
	}
	_ = os.Remove(folder) // only if nothing is in it
	if got.Code == "" {
		return &Refusal{CodeStartFailed, "The job did not start in time"}
	}
	return &Refusal{got.Code, got.Message}
}

// launch runs the supervisor and waits for its answer.
func (s *Store) launch(ctx context.Context, folder string, spec Spec) answer {
	text, err := json.Marshal(spec)
	if err != nil {
		return answer{Code: CodeStartFailed, Message: "The job cannot be handed on"}
	}
	cmd := exec.Command(s.executable, Argument, folder)
	// Nothing of the job here: its folder is the only argument, and a mount the agent was
	// started in can still be unmounted while the job runs.
	cmd.Dir, cmd.Env, cmd.Stdin = "/", sys.ChildEnv(), bytes.NewReader(text)
	detach(cmd)
	out, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		return answer{Code: CodeStartFailed, Message: "The job's supervisor did not start: " + err.Error()}
	}
	answers := make(chan answer, 1)
	go func() {
		var got answer
		if json.NewDecoder(out).Decode(&got) != nil {
			got = answer{}
		}
		answers <- got
		// For as long as the job runs and this agent lives: somebody has to ask how the
		// supervisor ended, or it stays in the process table.
		_ = cmd.Wait()
	}()
	limit := time.NewTimer(startWait)
	defer limit.Stop()
	select {
	case got := <-answers:
		if !got.Taken {
			return got
		}
	case <-ctx.Done():
		return answer{}
	case <-limit.C:
		// ⚠ NOT ONCE THE JOB IS WRITTEN DOWN. The command may run, and nobody else keeps its time
		// limit or ends it when asked. Before that nothing has run, and nothing will.
		if !known(folder) {
			_ = cmd.Process.Kill()
			<-answers
		}
		return answer{} // the caller looks for the record
	}
	// Another supervisor has the folder, one an agent before this one started. It says so
	// with the record.
	for !known(folder) {
		select {
		case <-ctx.Done():
			return answer{}
		case <-limit.C:
			return answer{}
		case <-time.After(20 * time.Millisecond):
		}
	}
	return answer{Started: true}
}

// known says a command began in this folder, or is about to.
func known(folder string) bool {
	_, err := os.Lstat(filepath.Join(folder, recordFile))
	return err == nil
}

// foldersIn are the folders in path that are named as hosts and jobs are.
func foldersIn(path string) []string {
	entries, _ := os.ReadDir(path)
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if name, ok := folderName(entry.Name()); ok && name == entry.Name() && entry.IsDir() {
			names = append(names, name)
		}
	}
	return names
}

// every are the folders of all jobs of all hosts.
func (s *Store) every() (folders []string) {
	for _, host := range foldersIn(s.root) {
		for _, name := range foldersIn(filepath.Join(s.root, host)) {
			folders = append(folders, filepath.Join(s.root, host, name))
		}
	}
	return folders
}

// running counts the jobs that run on this machine, whoever asked for them, and looks at
// each: what a dead supervisor left is ended here for a host no agent serves any more.
func (s *Store) running() int {
	count := 0
	for _, folder := range s.every() {
		if s.lookAt(folder, "").State == protocol.JobRunning {
			count++
		}
	}
	return count
}

// EndLost ends what is left of every job whose supervisor is gone, whichever host's it is,
// and returns how many jobs still run. For an agent no server has welcomed yet: a command
// whose supervisor is gone has no time limit, and must not wait for a server.
func (s *Store) EndLost() int {
	s.hold()
	return s.running()
}

// open opens the folder of one of this host's jobs; fs.ErrNotExist when there is none.
// Everything below goes through the handle, so it stays in that folder even when the folder
// is removed and made again meanwhile.
func (s *Store) open(id string) (*os.Root, error) {
	folder, ok := s.folder(id)
	if !ok {
		return nil, fs.ErrNotExist
	}
	return os.OpenRoot(folder)
}

// Look says what is known about a job. When its supervisor is gone without a word, it
// ends what is left of the command, notes the job as lost and only then answers, which
// can take some seconds once.
//
// ⚠ WHAT CANNOT BE READ NOW IS NEITHER OVER NOR UNKNOWN. An agent out of descriptors
// fails to read every job it has; those still count as running, and the next look says
// what they are.
func (s *Store) Look(id string) Status {
	folder, ok := s.folder(id)
	if !ok {
		return Status{ID: id, State: protocol.JobUnknown}
	}
	return s.lookAt(folder, id)
}

func (s *Store) lookAt(folder, id string) Status {
	status := Status{ID: id, State: protocol.JobRunning}
	end, err := s.look(folder, &status)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return Status{ID: id, State: protocol.JobUnknown}
	case err != nil:
		status.Message = "The job could not be looked at: " + err.Error()
	case end != nil:
		status.State, status.ExitCode, status.EndedAt = end.State, end.ExitCode, end.EndedAt
		status.TimedOut, status.Message = end.TimedOut, end.Message
	}
	return status
}

// look fills in what the record says and returns the end, nil for a job that runs.
func (s *Store) look(folder string, status *Status) (*ending, error) {
	root, err := os.OpenRoot(folder)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	rec, found, err := readRecord(root)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, fs.ErrNotExist
	}
	status.Stream = rec.Stream
	if rec.StartedAt > 0 {
		status.StartedAt = &rec.StartedAt
	}
	end, ended, err := readEnding(root)
	if err == nil && !ended {
		if !rec.otherBoot() && !rec.Supervisor.gone() {
			return nil, nil
		}
		// Again: it may have written the end and left between the two looks.
		if end, ended, err = readEnding(root); err == nil && !ended {
			return s.settle(root, rec)
		}
	}
	if err != nil {
		return nil, err
	}
	return &end, nil
}

// otherBoot says the job ran before the host started again. A boot that cannot be told
// is no other one; a process is known by its start as well.
func (r record) otherBoot() bool {
	now := sys.BootID()
	return r.BootID != "" && now != "" && r.BootID != now
}

// settle notes a job whose supervisor is gone as lost. nil while the command still runs
// and could not be ended: that is a job that runs, whatever became of its supervisor.
func (s *Store) settle(root *os.Root, rec record) (*ending, error) {
	s.settling.Lock()
	defer s.settling.Unlock()
	if end, ended, err := readEnding(root); err != nil || ended {
		return &end, err
	}
	var message string
	switch {
	case rec.otherBoot():
		message = "The host started again while the job ran"
	case rec.Child == nil:
		message = "What kept the job is gone, and what it wrote does not say which process the command is. It may still run"
	case rec.Child.gone():
		// ⚠ NOTHING IS ENDED HERE. The command's process and session numbers may be
		// another program's by now.
		message = "What kept the job ended without saying how the job did. The command had ended too; processes it left were not looked for"
	case !endTree(*rec.Child, lostGrace):
		return nil, nil
	default:
		message = "What kept the job ended without saying how the job did. The command still ran and was ended"
	}
	end := ending{State: protocol.JobLost, Message: message, NotedAt: time.Now().Unix()}
	// Not written, the next look finds the same and says the same.
	_ = writeWhole(root, endFile, end)
	return &end, nil
}

// Stop ends a job and every process it started, and waits until they are gone. true when
// the job is not running: it ended, now or before, or there is none. false when that
// could not be confirmed in time or ctx ended; the job is then still running, as far as
// anyone can tell.
func (s *Store) Stop(ctx context.Context, id string) bool {
	if root, err := s.open(id); err == nil {
		if _, found, err := readRecord(root); err == nil && !found {
			// A supervisor an earlier agent started is at work here and has not written the job
			// down. It looks for this file after it has, and before the command begins; the look
			// below comes after the file. One of the two sees the other.
			_ = touch(root, stopFile)
		}
		_ = root.Close()
	}
	if s.Look(id).State != protocol.JobRunning {
		return true
	}
	if root, err := s.open(id); err == nil {
		rec, _, _ := readRecord(root)
		// First the file, then the signal: a supervisor that is told to end without it was
		// told by somebody else, and says lost.
		_ = touch(root, stopFile)
		rec.Supervisor.signal(syscall.SIGTERM)
		_ = root.Close()
	}
	limit := time.NewTimer(stopWait)
	defer limit.Stop()
	for s.Look(id).State == protocol.JobRunning {
		select {
		case <-ctx.Done():
			return false
		case <-limit.C:
			return false
		case <-time.After(50 * time.Millisecond):
		}
	}
	return true
}

// IDs are the jobs of this host the server has to hear about after a connect, named as it named them:
// those that run, and those that ended and were not reported (MarkReported).
func (s *Store) IDs() []string {
	s.hold()
	ids := []string{}
	for _, name := range foldersIn(filepath.Join(s.root, s.Host())) {
		root, err := s.open(name)
		if err != nil {
			continue
		}
		if rec, found, _ := readRecord(root); found && !has(root, reportedFile) {
			if same, _ := folderName(rec.JobID); same == name {
				name = rec.JobID
			}
			ids = append(ids, name)
		}
		_ = root.Close()
	}
	return ids
}

// MarkReported notes that the server was told a job's end.
func (s *Store) MarkReported(id string) {
	if root, err := s.open(id); err == nil {
		_ = touch(root, reportedFile)
		_ = root.Close()
	}
}

// Output is the start and the end of each stream, cut to what a frame may carry and marked
// where something is missing, and whether anything is. For a job that has ended.
func (s *Store) Output(id string) (stdout, stderr string, truncated bool) {
	root, err := s.open(id)
	if err != nil {
		return "", "", false
	}
	defer root.Close()
	end, _, _ := readEnding(root)
	stdout, cut := viewLog(root, Stdout).ends(end.StdoutBytes)
	stderr, cutToo := viewLog(root, Stderr).ends(end.StderrBytes)
	return stdout, stderr, cut > 0 || cutToo > 0
}

// Tail is what a stream has after from, at most the newest max bytes of it, and where in
// the stream that begins. at > from says that what is between them was skipped. The
// next call asks from at+len(data). Never a piece of a character: one that has not come
// whole waits for the next call.
func (s *Store) Tail(id, stream string, from int64, max int) (data []byte, at int64) {
	root, err := s.open(id)
	if err != nil {
		return nil, from
	}
	defer root.Close()
	view := viewLog(root, stream)
	start := from
	if newest := view.total - int64(max); newest > start {
		start = newest
	}
	if start >= view.total {
		return nil, from
	}
	data, at = view.read(start, int(view.total-start))
	if len(data) == 0 {
		return nil, from
	}
	if at > from {
		skip := wholeStart(data)
		data, at = data[skip:], at+int64(skip)
	}
	return wholeEnd(data), at
}

// unstartedFor is how long a folder without a record may be one that is being started.
const unstartedFor = time.Minute

// Sweep removes old files and returns of how many jobs: the ends the server was told more
// than KeepFor ago and those past the newest MaxKept of them, and folders in which no command
// ever began. For a host no agent holds (hold) nobody is left to tell: its ends go KeepFor
// after they came.
//
// ⚠ NEVER A JOB WITHOUT AN END, however old it is: it runs, or nobody has looked at it yet.
// ⚠ AND NOT AN END THE SERVER WAS NOT TOLD OF, whatever the clock says: a step waits for it.
// Those are bounded by their number, the newest MaxKept.
//
// Before a server said which host this is, it removes nothing: any end could be its own.
func (s *Store) Sweep(now time.Time) int {
	host := s.Host()
	if host == "" {
		return 0
	}
	removed := 0
	for _, name := range foldersIn(s.root) {
		folder := filepath.Join(s.root, name)
		if name == host {
			removed += s.sweep(folder, true, now)
		} else if lock := lockFolder(folder, true); lock != nil {
			removed += s.sweep(folder, false, now)
			_ = lock.Close()
		}
	}
	return removed
}

// sweep removes the old files of one host. own is whether this agent tells its server.
func (s *Store) sweep(host string, own bool, now time.Time) int {
	type ended struct {
		folder string
		at     time.Time
	}
	var told, untold []ended
	removed := 0
	remove := func(folder string) {
		removeFolder(folder)
		removed++
	}
	for _, name := range foldersIn(host) {
		folder := filepath.Join(host, name)
		if !own {
			s.lookAt(folder, "") // nobody else ends what a dead supervisor left
		}
		root, err := os.OpenRoot(folder)
		if err != nil {
			continue
		}
		_, found, unread := readRecord(root)
		end, over, _ := readEnding(root)
		info, infoErr := root.Stat(".")
		report, reportErr := root.Stat(reportedFile)
		_ = root.Close()
		switch {
		case unread != nil:
		case !found:
			if infoErr == nil && now.Sub(info.ModTime()) > unstartedFor {
				remove(folder)
			}
		case !over:
		case reportErr == nil:
			told = append(told, ended{folder, report.ModTime()})
		case !own:
			told = append(told, ended{folder, time.Unix(end.NotedAt, 0)})
		default:
			untold = append(untold, ended{folder, time.Unix(end.NotedAt, 0)})
		}
	}
	for _, ends := range [][]ended{told, untold} {
		sort.SliceStable(ends, func(i, j int) bool { return ends[i].at.After(ends[j].at) })
	}
	for i, end := range told {
		if i >= MaxKept || now.Sub(end.at) > KeepFor {
			remove(end.folder)
		}
	}
	for _, end := range untold[min(MaxKept, len(untold)):] {
		remove(end.folder)
	}
	return removed
}
