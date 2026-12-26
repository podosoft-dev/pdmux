// Package aicli puts the AI CLIs on this host that the server says it is to have, each in
// exactly one version, and takes away those it no longer names.
//
// ⚠ ALL OF IT IS IN ONE FOLDER OF THE AGENT'S OWN. A CLI that a person installed is neither
// changed nor removed, and no file of a shell is written. The one thing outside is a link in
// ~/.local/bin, where the name meant nothing before.
//
// ⚠ THE LIST IS EVERYTHING, as with the credentials: what is there and not in it goes. The
// server decides when to try again, and says so with the list (`hold`).
//
//	<dir>/<program>/<version>/    what was received, as it was
//	<dir>/<program>/.partial/     the install under way: one at a time, always of this name
//	<dir>/bin/<command>           the launcher
//	<dir>/installed.json          what is there (ledger.go)
package aicli

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// What an answer says of a CLI. The contract keeps both words open.
const (
	StateInstalled   = "installed"
	StateDownloading = "downloading"
	StateWaiting     = "waiting"
	StateFailed      = "failed"
	StateRemoving    = "removing"

	CodePlatform = "AI_CLI_PLATFORM"
	CodeDownload = "AI_CLI_DOWNLOAD"
	CodeDigest   = "AI_CLI_DIGEST"
	CodeDisk     = "AI_CLI_DISK"
	CodeStart    = "AI_CLI_START"
	// CodeArchive is of an archive that is not unpacked, for what is in it.
	CodeArchive = "AI_CLI_ARCHIVE"
	// CodeRefused is of an item that asks for something that is not in the agent's own table.
	CodeRefused = "AI_CLI_REFUSED"
	CodeFailed  = "AI_CLI_FAILED"
)

const (
	partialDir = ".partial"
	binDir     = "bin"

	// foldersMax is how many versions of one CLI there may be: the one in use, the one before
	// it, and one more, which is either still running or the next.
	foldersMax = 3
	// keepFor is how long the version before stays, for a way back without a download.
	keepFor = 7 * 24 * time.Hour
	// spareBytes is what an install leaves free on the disk.
	spareBytes = 1 << 30
	// startWithin is how long the new program has to say its version.
	startWithin = 10 * time.Second
	// stallFor is how long a download may bring nothing.
	stallFor = time.Minute
	// fetchMax is how long a download may take in all, below the two hours the server gives an
	// install. The largest file known, 326 MB, takes 87 minutes at 0.5 Mbit/s.
	fetchMax = 90 * time.Minute
	// lookEvery is how often it is looked whether anything still runs an old version.
	lookEvery = 30 * time.Second
)

// process is one process and the paths it was started by.
type process struct {
	pid   int
	paths []string
}

// placed is what a launcher starts, for those who ask while Run works.
type placed struct{ version, digest, revision string }

// Options configure a Keeper.
type Options struct {
	Logger *log.Logger
	// Dir is the agent's own folder for the CLIs. "": it installs none.
	Dir string
	// Home is where the link for a person goes.
	Home string
	// Send sends an answer and says whether it reached the socket.
	Send func(protocol.AgentAiCliState) bool
	// LoginPath is the PATH of the account's login shell, "" when it is not known.
	LoginPath func(context.Context) string
	// Changed is told when a launcher starts another version, or is gone.
	Changed func()
	// Client replaces the one files are fetched with.
	Client *http.Client
}

// DirFor is where an agent with this state folder keeps its CLIs on this machine (MachineID),
// below the home of its account; "" without one of the three.
//
// ⚠ EACH AGENT OF EACH MACHINE HAS ITS OWN. Several may run for one account, and several
// machines may share its home. Each takes away what its own server does not name, and sees
// the processes of its own machine only.
func DirFor(stateDir, home, machineID string) string {
	if stateDir == "" || home == "" || machineID == "" {
		return ""
	}
	// Hashed: a machine's id is not to be readable in a home that others may see.
	sum := sha256.Sum256([]byte("pdmux ai-cli\x00" + machineID + "\x00" + filepath.Clean(stateDir)))
	return filepath.Join(home, ".local", "share", "pdmux", "ai-cli-"+hex.EncodeToString(sum[:6]))
}

// Keeper has the CLIs of this host.
type Keeper struct {
	options Options
	client  *http.Client
	machine machine
	// Replaced in specs.
	free    func(dir string) (int64, error)
	running func() ([]process, bool)
	now     func() time.Time
	stall   time.Duration
	total   time.Duration
	// at is told how far an install is.
	at func(stage string)
	// personal are the folders besides PATH in which a person may have a CLI of their own.
	personal func(home string) []string

	wake chan struct{}
	news chan struct{}

	// ledger is Run's own; what others ask is in current.
	ledger ledger

	mu sync.Mutex
	// list is the last one received, and listed whether there was one.
	list   protocol.AgentAiClis
	listed bool
	serial uint64
	// answers is whether the server still waits to hear of list on this connection.
	answers bool
	states  map[string]protocol.AgentAiCliItemState
	// current is what the launchers start, by program.
	current map[string]placed
	// fetching is the revision of the install under way, and stop ends it.
	fetching string
	stop     context.CancelFunc
}

// New is a keeper of what an earlier process put there. Run does the work.
func New(options Options) *Keeper {
	if options.Logger == nil {
		options.Logger = log.Silent()
	}
	if options.LoginPath == nil {
		options.LoginPath = func(context.Context) string { return "" }
	}
	if options.Changed == nil {
		options.Changed = func() {}
	}
	if !installs || options.Home == "" {
		options.Dir = ""
	}
	k := &Keeper{
		options:  options,
		client:   options.Client,
		machine:  thisMachine(),
		free:     freeBytes,
		running:  running,
		now:      time.Now,
		stall:    stallFor,
		total:    fetchMax,
		at:       func(string) {},
		personal: sys.PersonalBinDirs,
		wake:     make(chan struct{}, 1),
		news:     make(chan struct{}, 1),
		ledger:   ledger{Programs: map[string]*installed{}},
		states:   map[string]protocol.AgentAiCliItemState{},
		current:  map[string]placed{},
	}
	if k.client == nil {
		k.client = newClient()
	}
	if options.Dir != "" {
		k.ledger = k.readLedger()
		k.noteCurrent()
	}
	return k
}

// Ability is what the hello says.
func (k *Keeper) Ability() protocol.AgentAiCliAbility {
	return protocol.AgentAiCliAbility{Install: k.options.Dir != ""}
}

// Launcher is the full path that starts command in its set version, "" where none is.
func (k *Keeper) Launcher(command string) string {
	k.mu.Lock()
	defer k.mu.Unlock()
	for id := range k.current {
		if table[id].command == command {
			return k.launcherPath(command)
		}
	}
	return ""
}

// Bin is the folder of the launchers, "" while there is none.
func (k *Keeper) Bin() string {
	k.mu.Lock()
	defer k.mu.Unlock()
	if len(k.current) == 0 {
		return ""
	}
	return filepath.Join(k.options.Dir, binDir)
}

// Receive takes a list. It runs on the read loop: the work is Run's.
func (k *Keeper) Receive(list protocol.AgentAiClis) {
	if k.options.Dir == "" {
		return
	}
	k.mu.Lock()
	k.take(list, true)
	k.mu.Unlock()
	signal(k.news)
	signal(k.wake)
}

// HostDeleted takes everything away: the server said that this host is no more.
func (k *Keeper) HostDeleted() {
	if k.options.Dir == "" {
		return
	}
	k.mu.Lock()
	k.take(protocol.AgentAiClis{}, false)
	k.mu.Unlock()
	signal(k.wake)
}

// Disconnected drops the answers that are owed: they belong to the connection that asked. An
// install goes on, for the list still is the last the server said.
func (k *Keeper) Disconnected() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.answers = false
}

func signal(to chan struct{}) {
	select {
	case to <- struct{}{}:
	default:
	}
}

// take makes list the one that counts. mu is held.
//
// What it can say of each at once it does: the first answer must not call a CLI that is there
// "waiting", which the server would take for an install that begins.
func (k *Keeper) take(list protocol.AgentAiClis, answers bool) {
	k.list, k.listed, k.answers = list, true, answers
	k.serial++
	before := k.states
	k.states = map[string]protocol.AgentAiCliItemState{}
	stays := false
	for _, item := range list.Items {
		stays = stays || item.Revision == k.fetching
		had, known := before[item.ProgramID]
		known = known && had.Revision == item.Revision
		held := item.Hold != nil && *item.Hold
		state := StateWaiting
		now, there := k.current[item.ProgramID]
		file, fits := k.machine.fileFor(item.Files)
		switch {
		case there && fits && now.version == item.Version && now.digest == file.Digest:
			state = StateInstalled
		case known && had.State == StateFailed && held, known && item.Revision == k.fetching:
			k.states[item.ProgramID] = had
			continue
		}
		k.states[item.ProgramID] = protocol.AgentAiCliItemState{ProgramID: item.ProgramID, Revision: item.Revision, State: state}
	}
	for id, had := range before {
		if _, listed := k.states[id]; !listed && had.State == StateRemoving {
			k.states[id] = had
		}
	}
	for id, now := range k.current {
		if _, listed := k.states[id]; !listed {
			k.states[id] = protocol.AgentAiCliItemState{ProgramID: id, Revision: now.revision, State: StateRemoving}
		}
	}
	if !stays && k.stop != nil {
		k.stop()
	}
}

// Run does the work, one install at a time, until ctx ends.
func (k *Keeper) Run(ctx context.Context) {
	if k.options.Dir == "" {
		return
	}
	var speaking sync.WaitGroup
	speaking.Add(1)
	go func() { defer speaking.Done(); k.speak(ctx) }()
	defer speaking.Wait()
	k.recover()
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-k.wake:
		case <-timer.C:
		}
		if again := k.pass(ctx); again > 0 {
			timer.Reset(again)
		} else {
			timer.Stop()
		}
	}
}

// speak sends how things stand whenever that is another than was sent: the whole, and only the
// newest, for an answer in between says nothing the next does not.
func (k *Keeper) speak(ctx context.Context) {
	var told protocol.AgentAiCliState
	for {
		select {
		case <-ctx.Done():
			return
		case <-k.news:
		}
		state, owed := k.standing()
		if !owed || reflect.DeepEqual(state, told) {
			continue
		}
		if k.options.Send(state) {
			told = state
		}
	}
}

// answerMax is the contract's cap on the items of an answer.
const answerMax = 32

func (k *Keeper) standing() (protocol.AgentAiCliState, bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	state := protocol.AgentAiCliState{SyncID: k.list.SyncID, Items: []protocol.AgentAiCliItemState{}}
	for _, id := range slices.Sorted(keys(k.states)) {
		item := k.states[id]
		if now, ok := k.current[id]; ok {
			item.Version = &now.version
		}
		state.Items = append(state.Items, item)
	}
	state.Items = state.Items[:min(len(state.Items), answerMax)]
	return state, k.answers
}

func keys[V any](of map[string]V) func(func(string) bool) {
	return func(yield func(string) bool) {
		for key := range of {
			if !yield(key) {
				return
			}
		}
	}
}

// say sets how one of the list stands, while that list is the newest or the newest asks for
// the same.
//
// ⚠ NOT OF ONE THAT IS BEING TAKEN AWAY. It keeps the revision it had, and only "removing" ends
// with the CLI (sayHeld): "installed" from the pass before would be said for ever.
func (k *Keeper) say(serial uint64, item protocol.AgentAiCli, state, code string, inUse int) {
	k.mu.Lock()
	defer k.mu.Unlock()
	had, listed := k.states[item.ProgramID]
	if k.serial != serial && (!listed || had.State == StateRemoving || had.Revision != item.Revision) {
		return
	}
	next := protocol.AgentAiCliItemState{ProgramID: item.ProgramID, Revision: item.Revision, State: state}
	if code != "" {
		next.Code = &code
	}
	if inUse > 0 {
		next.InUse = &inUse
	} else if listed && had.State == state {
		next.InUse = had.InUse // counted anew at the end of the pass (clear)
	}
	k.states[item.ProgramID] = next
	signal(k.news)
}

func (k *Keeper) newest(serial uint64) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.serial == serial
}

// noteCurrent takes over from the ledger what the launchers start.
func (k *Keeper) noteCurrent() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.current = map[string]placed{}
	for id, one := range k.ledger.Programs {
		if one.Current != nil {
			k.current[id] = placed{version: one.Current.Version, digest: one.Current.Digest, revision: one.Revision}
		}
	}
}

func (k *Keeper) folder(programID, name string) string {
	return filepath.Join(k.options.Dir, programID, name)
}

// isFolder is false for a link to one.
func isFolder(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir()
}

// holds says whether a folder of the agent's own is there as the agent made it. ⚠ ASKED BEFORE
// ANYTHING IN IT IS REMOVED: behind a link in its place are files of somebody else's.
func (k *Keeper) holds(name string) bool {
	return isFolder(k.options.Dir) && isFolder(filepath.Join(k.options.Dir, name))
}

// makeFolder has a folder of the agent's own there, and refuses a link in its place.
func (k *Keeper) makeFolder(name string) error {
	for _, dir := range []string{k.options.Dir, filepath.Join(k.options.Dir, name)} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
		if !isFolder(dir) {
			return errors.New("a link is in the place of a folder of the agent's")
		}
	}
	return nil
}

// discard removes one folder of a CLI.
func (k *Keeper) discard(programID, name string) error {
	if !k.holds(programID) {
		return nil
	}
	return os.RemoveAll(k.folder(programID, name))
}

// recover puts right what an earlier process was stopped in the middle of. It needs no list.
func (k *Keeper) recover() {
	for id, one := range table {
		_ = k.discard(id, partialDir)
		here := k.ledger.Programs[id]
		if here != nil && here.Current != nil {
			if err := k.writeLauncher(id, here.Current); err != nil {
				k.options.Logger.Warn("Cannot write the launcher of an AI CLI", log.F("program", id), log.F("error", err))
			}
			continue
		}
		k.unlink(one.command)
		k.removeLauncher(one.command)
	}
}

// pass makes the host what the newest list says, and tells when to look again; 0: when a list
// comes.
func (k *Keeper) pass(ctx context.Context) time.Duration {
	k.mu.Lock()
	list, listed, serial := k.list, k.listed, k.serial
	k.mu.Unlock()
	waits := false
	if listed {
		k.drop(list)
		k.sweep()
		seen := map[string]bool{}
		for _, item := range list.Items {
			if seen[item.ProgramID] {
				continue
			}
			seen[item.ProgramID] = true
			if ctx.Err() != nil || !k.newest(serial) {
				break // the newer one has woken Run already
			}
			waits = k.ensure(ctx, serial, item) || waits
		}
	}
	if ctx.Err() != nil {
		return 0
	}
	if listed && len(k.ledger.Programs) > 0 && k.links(ctx) {
		k.options.Changed()
	}
	again := k.clear(serial)
	if waits {
		again = lookEvery
	}
	return again
}

// drop has the launchers and links of what the list does not name gone at once. The folders
// go when nothing runs from them (clear).
func (k *Keeper) drop(list protocol.AgentAiClis) {
	dropped := false
	for id, one := range k.ledger.Programs {
		if one.Current == nil || slices.ContainsFunc(list.Items, func(item protocol.AgentAiCli) bool { return item.ProgramID == id }) {
			continue
		}
		k.leave(one)
		dropped = true
		k.unlink(table[id].command)
		k.removeLauncher(table[id].command)
		k.options.Logger.Info("Taking an AI CLI away", log.F("program", id))
	}
	if dropped {
		k.keepLedger()
		k.noteCurrent()
		k.options.Changed()
	}
}

// leave makes the current version the first of the older ones.
func (k *Keeper) leave(one *installed) {
	if one.Current == nil {
		return
	}
	one.Current.Left = k.now()
	one.Older = append([]*version{one.Current}, one.Older...)
	one.Current = nil
}

func (k *Keeper) keepLedger() {
	if err := k.writeLedger(); err != nil {
		k.options.Logger.Warn("Cannot write down which AI CLIs are installed", log.F("error", err))
	}
}

// ensure has one CLI there in its version. It is true when it has to wait for sessions to end.
func (k *Keeper) ensure(ctx context.Context, serial uint64, item protocol.AgentAiCli) bool {
	file, fits := k.machine.fileFor(item.Files)
	if !fits {
		k.say(serial, item, StateFailed, CodePlatform, 0)
		return false
	}
	if !allowed(item, file) {
		k.options.Logger.Warn("Refused an AI CLI that asks for something unknown", log.F("program", printable(item.ProgramID)))
		k.say(serial, item, StateFailed, CodeRefused, 0)
		return false
	}
	here := k.ledger.Programs[item.ProgramID]
	if here == nil {
		here = &installed{}
	}
	if one := k.there(item, file, here); one != nil {
		if err := k.use(ctx, item, here, one); err != nil {
			k.failed(serial, item, err)
			return false
		}
		k.say(serial, item, StateInstalled, "", 0)
		return false
	}
	if k.failedAlready(item) {
		return false
	}
	if item.Hold != nil && *item.Hold {
		k.say(serial, item, StateWaiting, "", 0)
		return false
	}
	if inUse, full := k.full(item.ProgramID, here); full {
		k.say(serial, item, StateWaiting, "", inUse)
		return true
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	if !k.begin(serial, item.Revision, stop) {
		return false
	}
	k.say(serial, item, StateDownloading, "", 0)
	began := k.now()
	one, err := k.install(ctx, item, file)
	k.begin(serial, "", nil)
	if ctx.Err() != nil {
		return false // not wanted any more, or the agent ends
	}
	if err == nil {
		err = k.use(ctx, item, here, one)
	}
	if err != nil {
		k.failed(serial, item, err)
		return false
	}
	k.options.Logger.Info("Installed an AI CLI", log.F("program", item.ProgramID), log.F("version", item.Version), log.F("ms", k.now().Sub(began).Milliseconds()))
	k.say(serial, item, StateInstalled, "", 0)
	return false
}

// begin notes the install under way; false when a newer list came, which is looked at first.
func (k *Keeper) begin(serial uint64, revision string, stop context.CancelFunc) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	if stop != nil && k.serial != serial {
		return false
	}
	k.fetching, k.stop = revision, stop
	return true
}

func (k *Keeper) failed(serial uint64, item protocol.AgentAiCli, err error) {
	code := codeOf(err)
	k.options.Logger.Warn("Could not install an AI CLI", log.F("program", item.ProgramID), log.F("version", item.Version), log.F("code", code), log.F("error", err))
	k.say(serial, item, StateFailed, code, 0)
}

// failedAlready says that this list's try was made. Another is the server's to ask for.
func (k *Keeper) failedAlready(item protocol.AgentAiCli) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	state := k.states[item.ProgramID]
	return state.State == StateFailed && state.Revision == item.Revision
}

// there is the folder that holds what the item asks for, whole; nil when none does.
func (k *Keeper) there(item protocol.AgentAiCli, file protocol.AgentAiCliFile, here *installed) *version {
	for _, one := range append([]*version{here.Current}, here.Older...) {
		if one == nil || one.Version != item.Version || one.Digest != file.Digest || one.Entry != item.Entry {
			continue
		}
		if info, err := os.Stat(filepath.Join(k.folder(item.ProgramID, one.Folder), filepath.FromSlash(one.Entry))); err == nil && info.Mode().IsRegular() {
			return one
		}
	}
	return nil
}

// use has the launcher start one, which is there.
func (k *Keeper) use(ctx context.Context, item protocol.AgentAiCli, here *installed, one *version) error {
	fresh := here.Current != one
	if fresh {
		here.Older = slices.DeleteFunc(here.Older, func(other *version) bool { return other == one })
		k.leave(here)
	}
	one.Left = time.Time{}
	one.Launcher = item.Launcher
	here.Current, here.Revision = one, item.Revision
	k.ledger.Programs[item.ProgramID] = here
	if err := k.writeLedger(); err != nil {
		return fail(CodeFailed, "write down: %w", err)
	}
	k.at("noted")
	if err := k.writeLauncher(item.ProgramID, one); err != nil {
		return fail(CodeFailed, "launcher: %w", err)
	}
	k.noteCurrent()
	// The link before the look that is asked for, which has to find it, and before the next
	// CLI's fetch, which may be long.
	if linked := k.links(ctx); linked || fresh {
		k.options.Changed()
	}
	return nil
}

// full says that there is no room for another version, and how many processes hold it. The
// version before gives up its place first: it is kept for convenience only.
func (k *Keeper) full(programID string, here *installed) (int, bool) {
	count := len(here.Older)
	if here.Current != nil {
		count++
	}
	if count < foldersMax {
		return 0, false
	}
	processes, known := k.running()
	inUse := 0
	for _, one := range slices.Clone(here.Older) {
		users := k.users(processes, programID, one.Folder)
		if known && users == 0 && count >= foldersMax {
			k.remove(programID, here, one)
			count--
			continue
		}
		inUse += users
	}
	return inUse, count >= foldersMax
}

// clear takes away what is old and nothing runs, and says how many processes run the rest.
// Its answer is when to look again; 0: there is nothing to wait for.
func (k *Keeper) clear(serial uint64) time.Duration {
	var processes []process
	known, asked := false, false
	inUse := func(programID, folder string) (int, bool) {
		if !asked {
			processes, known = k.running()
			asked = true
		}
		return k.users(processes, programID, folder), known
	}
	again := time.Duration(0)
	later := func(wait time.Duration) {
		if again == 0 || wait < again {
			again = wait
		}
	}
	for id := range table {
		here := k.ledger.Programs[id]
		if here == nil {
			here = &installed{}
		}
		held := 0
		for i, one := range slices.Clone(here.Older) {
			// A later one that left after it is why it is not the one to go back to.
			if stays := keepFor - k.now().Sub(one.Left); here.Current != nil && i == 0 && stays > 0 {
				later(min(stays, time.Hour))
				continue
			}
			users, sure := inUse(id, one.Folder)
			if users > 0 || !sure {
				held += users
				later(lookEvery)
				continue
			}
			k.remove(id, here, one)
		}
		if here.Current == nil && len(here.Older) == 0 && k.ledger.Programs[id] != nil {
			delete(k.ledger.Programs, id)
			k.keepLedger()
			k.options.Logger.Info("Took an AI CLI away", log.F("program", id))
		}
		if k.ledger.Programs[id] == nil && !k.inList(id) && k.holds(id) {
			_ = os.Remove(filepath.Join(k.options.Dir, id)) // stays while anything is in it
		}
		k.sayHeld(serial, id, here, held)
	}
	if len(k.ledger.Programs) == 0 && isFolder(k.options.Dir) {
		_ = os.Remove(k.ledgerPath())
		// Remove only an empty launcher directory. Removing a link would hide it from makeFolder.
		if k.holds(binDir) {
			_ = os.Remove(filepath.Join(k.options.Dir, binDir))
		}
		_ = os.Remove(k.options.Dir)
	}
	return again
}

// sweep removes folders that are not written down and that nothing runs from: an install ended
// between its last two steps, or the ledger was lost.
func (k *Keeper) sweep() {
	for id := range table {
		entries, err := os.ReadDir(filepath.Join(k.options.Dir, id))
		if err != nil {
			continue
		}
		for _, entry := range entries {
			name := entry.Name()
			// What is no folder, or of another name, is not of an install.
			if !entry.IsDir() || !folderShape.MatchString(name) || k.writtenDown(id, name) {
				continue
			}
			if processes, known := k.running(); known && k.users(processes, id, name) == 0 {
				_ = k.discard(id, name)
			}
		}
	}
}

func (k *Keeper) inList(id string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return slices.ContainsFunc(k.list.Items, func(item protocol.AgentAiCli) bool { return item.ProgramID == id })
}

// sayHeld says of one CLI what still runs its old versions, and that one is gone.
func (k *Keeper) sayHeld(serial uint64, id string, here *installed, held int) {
	k.mu.Lock()
	defer k.mu.Unlock()
	state, said := k.states[id]
	if !said || k.serial != serial {
		return
	}
	if state.State == StateRemoving && here.Current == nil && len(here.Older) == 0 {
		delete(k.states, id)
		signal(k.news)
		return
	}
	if state.State != StateRemoving && state.State != StateInstalled {
		return
	}
	state.InUse = nil
	if held > 0 {
		state.InUse = &held
	}
	k.states[id] = state
	signal(k.news)
}

// remove takes one old version away: out of the ledger first, so that what is left of a folder
// after a crash is swept.
func (k *Keeper) remove(programID string, here *installed, one *version) {
	here.Older = slices.DeleteFunc(here.Older, func(other *version) bool { return other == one })
	k.keepLedger()
	if err := k.discard(programID, one.Folder); err != nil {
		k.options.Logger.Warn("Cannot remove an old version of an AI CLI", log.F("program", programID), log.F("error", err))
	}
}

// users counts the processes that run from a folder, and those of the launcher itself, which
// may be about to.
func (k *Keeper) users(processes []process, programID, folder string) int {
	inside := []string{k.folder(programID, folder) + string(filepath.Separator)}
	// The kernel names a file by where it really is.
	if real, err := filepath.EvalSymlinks(k.options.Dir); err == nil {
		inside = append(inside, filepath.Join(real, programID, folder)+string(filepath.Separator))
	}
	launcher := k.launcherPath(table[programID].command)
	count := 0
	for _, one := range processes {
		if slices.ContainsFunc(one.paths, func(path string) bool {
			return path == launcher || strings.HasPrefix(path, inside[0]) || strings.HasPrefix(path, inside[len(inside)-1])
		}) {
			count++
		}
	}
	return count
}

// links gives a person's shell each CLI it has not got, and says whether a link was made
// or taken away: what a look says of the shell changes with it.
func (k *Keeper) links(ctx context.Context) bool {
	login := k.options.LoginPath(ctx)
	if ctx.Err() != nil {
		return false // the login PATH may be missing for no other reason than that
	}
	search := append(filepath.SplitList(login), filepath.SplitList(os.Getenv("PATH"))...)
	changed := false
	for id, one := range k.ledger.Programs {
		if one.Current != nil {
			changed = k.link(table[id].command, append(slices.Clone(search), k.personal(k.options.Home)...)) || changed
		}
	}
	return changed
}

// install brings one version to the host, in a folder of its own. It changes nothing that is
// in use, and leaves nothing when it fails.
func (k *Keeper) install(ctx context.Context, item protocol.AgentAiCli, file protocol.AgentAiCliFile) (*version, error) {
	one := &version{Folder: k.freeName(item.ProgramID, item.Version, file.Digest), Version: item.Version, Digest: file.Digest, Entry: item.Entry, Launcher: item.Launcher}
	partial := k.folder(item.ProgramID, partialDir)
	if err := k.makeFolder(item.ProgramID); err != nil {
		return nil, fail(CodeFailed, "make a folder: %w", err)
	}
	_ = os.RemoveAll(partial)
	if err := os.MkdirAll(filepath.Join(partial, "tree"), 0o755); err != nil {
		return nil, fail(CodeFailed, "make a folder: %w", err)
	}
	defer func() {
		_ = os.RemoveAll(partial)
		_ = os.Remove(filepath.Dir(partial)) // where nothing came of the first install
	}()
	need := file.Size + file.UnpackedSize + spareBytes
	if free, err := k.free(partial); err != nil || free < need {
		return nil, fail(CodeDisk, "%d bytes free of the %d it takes", free, need)
	}
	k.at("made")
	download, tree := filepath.Join(partial, "download"), filepath.Join(partial, "tree")
	if err := fetch(ctx, k.client, file, download, k.stall, k.total); err != nil {
		return nil, err
	}
	k.at("fetched")
	if err := k.lay(ctx, item, file, download, tree); err != nil {
		return nil, err
	}
	k.at("unpacked")
	if err := k.tryOut(ctx, item, partial, tree); err != nil {
		return nil, err
	}
	k.at("tried")
	folder := k.folder(item.ProgramID, one.Folder)
	if err := os.Rename(tree, folder); err != nil {
		return nil, fail(CodeFailed, "put in place: %w", err)
	}
	k.at("placed")
	return one, nil
}

// freeName is the version, or something like it where that is taken: by the same number with
// another file, or by a folder that is not whole any more and that something still runs from.
func (k *Keeper) freeName(programID, number, digest string) string {
	_, sum, _ := strings.Cut(digest, ":")
	name := number
	for i := 1; ; i++ {
		if _, err := os.Lstat(k.folder(programID, name)); err != nil && !k.writtenDown(programID, name) {
			return name
		}
		name = number + "-" + sum[:8]
		if i > 1 {
			name += "-" + strconv.Itoa(i)
		}
	}
}

func (k *Keeper) writtenDown(programID, folder string) bool {
	here := k.ledger.Programs[programID]
	return here != nil && slices.ContainsFunc(append([]*version{here.Current}, here.Older...), func(one *version) bool { return one != nil && one.Folder == folder })
}

// lay makes of the download the folder of the version.
func (k *Keeper) lay(ctx context.Context, item protocol.AgentAiCli, file protocol.AgentAiCliFile, download, tree string) error {
	entry := filepath.Join(tree, filepath.FromSlash(item.Entry))
	if item.Unpack == unpackNone {
		if err := os.Rename(download, entry); err != nil {
			return fail(CodeFailed, "name the program: %w", err)
		}
	} else {
		if err := unpack(ctx, download, tree, file.UnpackedSize); err != nil {
			return err
		}
		if err := os.Remove(download); err != nil {
			return fail(CodeFailed, "remove the archive: %w", err)
		}
	}
	info, err := os.Lstat(entry)
	if err != nil || !info.Mode().IsRegular() {
		return fail(CodeArchive, "the program is not in it")
	}
	program, err := os.OpenFile(entry, os.O_RDWR, 0)
	if err != nil {
		return fail(CodeFailed, "open the program: %w", err)
	}
	defer program.Close()
	return settleFile(program, 0o755)
}

// tryOut starts the new program once and has it say its version. It gets a home of its own:
// some write there as soon as they start, and the account's is not to be touched for this.
func (k *Keeper) tryOut(ctx context.Context, item protocol.AgentAiCli, partial, tree string) error {
	home := filepath.Join(partial, "home")
	if err := os.Mkdir(home, 0o700); err != nil {
		return fail(CodeFailed, "make a home: %w", err)
	}
	env := sys.EnvWithout(sys.ChildEnv(), "HOME", "TERM", "NO_COLOR", "TMUX", "TMUX_PANE",
		"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR")
	env = append(env, "HOME="+home, "TERM=dumb", "NO_COLOR=1")
	for _, variable := range item.Launcher.Env {
		env = append(sys.EnvWithout(env, variable.Name), variable.Name+"="+*variable.Value)
	}
	program := filepath.Join(tree, filepath.FromSlash(item.Entry))
	args := append(slices.Clone(item.Launcher.Args), "--version")
	result := sys.Run(ctx, program, args, sys.Options{TimeoutMs: int(startWithin / time.Millisecond), Env: env, Dir: home, MaxOutput: 4096})
	if said := activity.ParseVersion(result); result.Code != 0 || said != item.Version {
		return fail(CodeStart, "exit %d, timed out %t, version %q", result.Code, result.TimedOut, said)
	}
	return nil
}

// printable is a word of the server's for the log, without anything a terminal acts on.
func printable(word string) string { return strconv.Quote(word) }
