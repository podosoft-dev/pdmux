package activity

// Proc is one process, as much of it as judging a terminal needs.
type Proc struct {
	PID, PPID, PGID int
	// TPGID is the foreground process group of the process's controlling
	// terminal, or 0 when it has none or the platform cannot say.
	TPGID int
	Comm  string
	// Start is when the process started, in the platform's own form: the same for its
	// whole life, and different for a later process given the same pid. "" when the
	// platform did not say.
	Start string
	// Zombie has ended and waits for its parent to ask how.
	Zombie bool
}

// Processes is the process table as a list. ok is false when it could not be read,
// which says nothing about what runs.
func Processes() ([]Proc, bool) {
	table, ok := Snapshot()
	if !ok {
		return nil, false
	}
	taken, ok := table.(*snapshot)
	if !ok {
		return nil, false
	}
	procs := make([]Proc, 0, len(taken.procs))
	for _, proc := range taken.procs {
		procs = append(procs, proc)
	}
	return procs, true
}

// Table is a snapshot of the host's processes, taken once per pass.
type Table interface {
	Proc(pid int) (Proc, bool)
	// Members are the processes of one process group.
	Members(pgid int) []Proc
	// Argv is a process's arguments; nil when they cannot be read (another
	// user's process, or one that exited since the snapshot).
	Argv(pid int) []string
}

// snapshot is a Table filled once.
type snapshot struct {
	procs   map[int]Proc
	groups  map[int][]int
	argv    func(pid int) []string
	argvMem map[int][]string
}

func newSnapshot(procs []Proc, argv func(int) []string) *snapshot {
	s := &snapshot{procs: make(map[int]Proc, len(procs)), groups: make(map[int][]int), argv: argv, argvMem: make(map[int][]string)}
	for _, proc := range procs {
		s.procs[proc.PID] = proc
		s.groups[proc.PGID] = append(s.groups[proc.PGID], proc.PID)
	}
	return s
}

func (s *snapshot) Proc(pid int) (Proc, bool) {
	proc, ok := s.procs[pid]
	return proc, ok
}

func (s *snapshot) Members(pgid int) []Proc {
	members := make([]Proc, 0, len(s.groups[pgid]))
	for _, pid := range s.groups[pgid] {
		members = append(members, s.procs[pid])
	}
	return members
}

func (s *snapshot) Argv(pid int) []string {
	if argv, ok := s.argvMem[pid]; ok {
		return argv
	}
	argv := s.argv(pid)
	s.argvMem[pid] = argv
	return argv
}
