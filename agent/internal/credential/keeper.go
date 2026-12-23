// Package credential keeps what the server gave this host to sign in with.
//
// ⚠ THE LIST IS EVERYTHING. Each `credentials` frame names all the host is to have; what is
// kept here and not in it is taken away. So nothing has to be remembered about a frame that
// was missed, and of two that come close together only the later one counts.
//
// ⚠ A VALUE IS NEVER AN ARGUMENT, NEVER IN A LOG AND NEVER IN AN ERROR. A variable is in
// memory alone: an agent that starts again is given it again after its welcome. A file's is in
// that file alone (files.go).
package credential

import (
	"context"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// What an answer says of an item. The contract keeps both words open.
const (
	StateApplied = "applied"
	// StateFailed always comes with a code. What the host had of the item before stays.
	StateFailed = "failed"
	// StateRemoved is of an item that the host does not have: the list has it no longer, or it
	// came without a value and there is nothing here to keep.
	StateRemoved = "removed"

	CodeNameRefused = "CREDENTIAL_NAME_REFUSED"
	CodeConflict    = "CREDENTIAL_CONFLICT"
	CodeUnreadable  = "CREDENTIAL_UNREADABLE"
	CodeInvalid     = "CREDENTIAL_INVALID"
	CodePathRefused = "CREDENTIAL_PATH_REFUSED"
	// CodeFileExists is of a file this agent did not write and may not replace.
	CodeFileExists = "CREDENTIAL_FILE_EXISTS"
	// CodeFileChanged is of one it wrote that is no longer as it was written.
	CodeFileChanged = "CREDENTIAL_FILE_CHANGED"
	CodeWriteFailed = "CREDENTIAL_WRITE_FAILED"
	// CodeUnsupported is of a kind the hello did not offer.
	CodeUnsupported = "CREDENTIAL_KIND_UNSUPPORTED"
)

// FirstWait is how long the commands after the first welcome wait for the first list.
const FirstWait = 5 * time.Second

// answerMax is the contract's cap on credentialState.items: twice what one host has.
const answerMax = 2 * 16

// valueMin is the fewest characters of a value, without the white space around it. A shorter
// one could not be hidden in a text without hiding other text as well. The server's rule too.
const valueMin = 8

// Options configure a Keeper.
type Options struct {
	Logger *log.Logger
	// Send sends an answer and says whether it reached the socket.
	Send func(protocol.AgentCredentialState) bool
	// Wait replaces FirstWait when it is not 0.
	Wait time.Duration
	// Dir is the agent's own folder for files without a path, and for the note of which files
	// it wrote. "": it takes no files.
	Dir string
	// Identity tells this registration from an earlier one on the same machine. It is written
	// down, so it must not give away the token.
	Identity string
	// Home is the folder the files are below.
	Home string
	// Own are the agent's own files and folders. No credential goes there.
	Own []string
	// Protect tells the file readers which files not to hand out.
	Protect func(paths []string)
}

// variable is one credential that is an environment variable.
type variable struct{ name, value, revision string }

// delivery is one list on its way to being applied.
type delivery struct {
	// serial tells whether it is still the newest, and its connection the present one.
	serial uint64
	// number is the list's own: a connection that ends does not make it an old one.
	number uint64
	list   protocol.AgentCredentials
	// states answers the items, in their order.
	states []protocol.AgentCredentialItemState
}

// Keeper holds the credentials of this host.
type Keeper struct {
	options Options

	// first is closed once a list came, or the wait for it is over.
	first     chan struct{}
	firstOnce sync.Once
	welcomed  bool

	wake chan struct{}

	// filesMu is for the disk and is taken before mu, never after it: the read loop takes mu
	// and must not wait for a disk.
	filesMu sync.Mutex
	files   files

	mu        sync.Mutex
	host      string
	variables map[string]variable // by id
	// contents are the values of the files that are there, by id, and coming those of a list
	// that is on its way to the disk.
	contents map[string]string
	coming   []string
	// held are the files the host has, and known whether that is certain.
	held    []protocol.AgentCredentialHeld
	known   bool
	serial  uint64
	lists   uint64
	pending *delivery
	// gone are the variables that were taken away and no answer said yet: id to revision.
	gone map[string]string
	// leases are the commands that run with what they were given.
	leases map[*Lease]struct{}
	// hidden are the values the logger hides now.
	hidden map[string]bool
}

// New is a keeper with nothing in it. Run applies what Receive takes.
func New(options Options) *Keeper {
	if options.Logger == nil {
		options.Logger = log.Silent()
	}
	if options.Wait == 0 {
		options.Wait = FirstWait
	}
	if options.Protect == nil {
		options.Protect = func([]string) {}
	}
	if runtime.GOOS == "windows" || options.Home == "" {
		// The mode 0600 means nothing there, and an account's access list is not written yet.
		options.Dir = ""
	}
	k := &Keeper{
		options:   options,
		first:     make(chan struct{}),
		wake:      make(chan struct{}, 1),
		variables: map[string]variable{},
		gone:      map[string]string{},
		leases:    map[*Lease]struct{}{},
		hidden:    map[string]bool{},
		contents:  map[string]string{},
	}
	k.files = files{dir: options.Dir, home: options.Home, agent: options.Identity, own: options.Own, logger: options.Logger, guard: options.Protect}
	k.held, k.known = k.files.begin()
	return k
}

// Ability is what the hello says: which kinds this host takes, and what it holds of them.
func (k *Keeper) Ability() protocol.AgentCredentialAbility {
	ability := protocol.NewAgentCredentialAbility()
	ability.Env, ability.File = true, k.options.Dir != ""
	ability.Held = k.heldNow()
	return ability
}

// heldNow is what the host holds; nil when that cannot be said.
func (k *Keeper) heldNow() *[]protocol.AgentCredentialHeld {
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.known {
		return nil
	}
	held := append([]protocol.AgentCredentialHeld{}, k.held...)
	for id, one := range k.variables {
		held = append(held, protocol.AgentCredentialHeld{ID: id, Revision: one.revision})
	}
	held = held[:min(len(held), answerMax)]
	return &held
}

// noteHeld takes over what the files are now. filesMu is held.
func (k *Keeper) noteHeld() {
	if k.files.host == "" {
		return
	}
	held, known := k.files.ledger.held(), !k.files.lost(k.files.host)
	k.mu.Lock()
	defer k.mu.Unlock()
	k.held, k.known = held, known
}

// Welcomed says which host this is and starts the wait for the first list. Later welcomes
// start none: what this process was given it still has.
func (k *Keeper) Welcomed(host string) {
	k.mu.Lock()
	k.host = host
	if !k.welcomed {
		k.welcomed = true
		time.AfterFunc(k.options.Wait, k.firstDone)
	}
	k.mu.Unlock()
	k.wakeUp()
}

func (k *Keeper) wakeUp() {
	select {
	case k.wake <- struct{}{}:
	default:
	}
}

func (k *Keeper) firstDone() { k.firstOnce.Do(func() { close(k.first) }) }

// Disconnected drops the answer that is owed: it belongs to the connection that asked. The
// list itself still counts, being the last the server said.
func (k *Keeper) Disconnected() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.serial++
}

// Receive takes a list. It runs on the read loop, and the variables are in force when it
// returns: a command whose frame follows sees them. Run does what can take time.
func (k *Keeper) Receive(list protocol.AgentCredentials) {
	k.mu.Lock()
	k.serial++
	k.lists++
	next := &delivery{serial: k.serial, number: k.lists, list: list, states: make([]protocol.AgentCredentialItemState, len(list.Items))}
	k.takeVariables(next)
	k.pending = next
	for _, item := range list.Items {
		if item.Kind == protocol.CredentialFile && item.Value != nil && valueAllowed(*item.Value) {
			k.coming = append(k.coming, *item.Value)
		}
	}
	k.hide()
	k.mu.Unlock()
	k.firstDone()
	k.wakeUp()
}

// takeVariables makes the variables those of the list. mu is held.
func (k *Keeper) takeVariables(next *delivery) {
	named := map[string]int{}
	seen := map[string]bool{}
	for _, item := range next.list.Items {
		if item.Kind == protocol.CredentialEnv && item.Name != nil && !seen[item.ID] {
			named[*item.Name]++
		}
		seen[item.ID] = true
	}
	kept := map[string]variable{}
	clear(seen)
	for i, item := range next.list.Items {
		next.states[i] = failed(item, CodeInvalid)
		again := seen[item.ID]
		seen[item.ID] = true
		delete(k.gone, item.ID)
		if item.Kind != protocol.CredentialEnv || item.Name == nil {
			continue
		}
		had, has := k.variables[item.ID]
		held := has && had.name == *item.Name
		code := ""
		switch {
		case !NameAllowed(*item.Name):
			code = CodeNameRefused
		case again, named[*item.Name] > 1 && !held:
			// Several of one name: the one that is in force stays, and no other takes its place.
			code = CodeConflict
		case item.Value == nil || item.Unreadable != nil && *item.Unreadable:
			code = CodeUnreadable
		case !valueAllowed(*item.Value):
			code = CodeInvalid
		default:
			kept[item.ID] = variable{name: *item.Name, value: *item.Value, revision: item.Revision}
			next.states[i] = applied(item)
			continue
		}
		next.states[i] = failed(item, code)
		if again {
			continue
		}
		// What it was stays, under the name it had if that is nobody else's now.
		if has && (held || named[had.name] == 0) {
			kept[item.ID] = had
		} else if code == CodeUnreadable {
			next.states[i].State = StateRemoved
		}
	}
	for id, had := range k.variables {
		if !seen[id] {
			k.gone[id] = had.revision
		}
	}
	k.variables = kept
}

// Run applies what Receive took, one list at a time, until ctx ends.
func (k *Keeper) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-k.wake:
			k.settle()
		}
	}
}

// settle applies the newest list and answers it.
func (k *Keeper) settle() {
	k.filesMu.Lock()
	k.mu.Lock()
	next, host := k.pending, k.host
	k.pending = nil
	k.mu.Unlock()
	if host != "" && host != k.files.host {
		k.files.open(host)
		k.readBack()
	}
	done := next != nil && k.putFiles(next)
	k.noteHeld()
	k.filesMu.Unlock()
	if done {
		k.answer(next)
	}
}

// newest says whether no other list came since, and the host is still there.
func (k *Keeper) newest(one *delivery) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.lists == one.number
}

// putFiles makes the files those of the list. False: a newer list came, which says all
// there is to say; what was not reached yet is its.
func (k *Keeper) putFiles(next *delivery) bool {
	f := &k.files
	f.recover()
	wanted := func(one *entry) bool {
		return slices.ContainsFunc(next.list.Items, func(item protocol.AgentCredential) bool {
			return isFile(item) && item.ID == one.ID && one.same(placeOf(item))
		})
	}
	seen, given := map[string]bool{}, map[string]bool{}
	for _, item := range next.list.Items {
		seen[item.ID] = true
	}
	for i, item := range next.list.Items {
		again := slices.ContainsFunc(next.list.Items[:i], func(other protocol.AgentCredential) bool { return other.ID == item.ID })
		if !isFile(item) {
			given[item.ID] = next.states[i].State == StateApplied
			continue
		}
		if !k.newest(next) {
			return false
		}
		code, nothing := "", false
		where := placeOf(item)
		holder := f.at(where)
		held := holder != nil && holder.ID == item.ID
		var had entry
		if holder != nil {
			had = *holder
		}
		rivals := 0
		for _, other := range next.list.Items {
			if isFile(other) && where.same(placeOf(other)) {
				rivals++
			}
		}
		switch {
		case f.dir == "":
			code = CodeUnsupported
		case where.refused() != "":
			code = where.refused()
		case again, rivals > 1 && !held:
			code = CodeConflict
		case item.Value == nil || item.Unreadable != nil && *item.Unreadable:
			code = CodeUnreadable
			if held && f.missing(holder) {
				f.take(holder)
				held = false
			}
			// Its file may be in the place it had before.
			nothing = !held && !slices.ContainsFunc(f.ledger.Files, func(one *entry) bool { return one.ID == item.ID })
		case !valueAllowed(*item.Value):
			code = CodeInvalid
		default:
			if code = f.put(item); code != "" {
				break
			}
			given[item.ID] = true
			k.keepContent(item.ID, *item.Value)
			if had.Revision != "" && !seen[had.ID] {
				k.forget(had.ID) // its file is this one's now
			}
		}
		next.states[i] = applied(item)
		if code != "" {
			next.states[i] = failed(item, code)
		}
		if nothing {
			next.states[i].State = StateRemoved
		}
	}
	for _, one := range slices.Clone(f.ledger.Files) {
		if wanted(one) {
			continue
		}
		if !k.newest(next) {
			return false
		}
		id, revision := one.ID, one.Revision
		if revision == "" && one.Next != nil {
			revision = one.Next.Revision
		}
		if seen[id] && !given[id] {
			continue // what it should be is not there, so what it was stays
		}
		code := f.take(one)
		if seen[id] {
			continue // the answer is about where it is now
		}
		if code != "" {
			next.states = append(next.states, protocol.AgentCredentialItemState{ID: id, Revision: revision, State: StateFailed, Code: &code})
			continue
		}
		k.forget(id)
	}
	for _, one := range slices.Backward(f.ledger.Gone) { // the newest first, if there is no room for all
		if !seen[one.ID] {
			next.states = append(next.states, protocol.AgentCredentialItemState{ID: one.ID, Revision: one.Revision, State: StateRemoved})
		}
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.pending == nil {
		k.coming = nil
	}
	k.hide()
	return true
}

func (k *Keeper) forget(id string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	delete(k.contents, id)
}

func isFile(item protocol.AgentCredential) bool {
	return item.Kind == protocol.CredentialFile
}

func (k *Keeper) keepContent(id, value string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.contents[id] = value
}

// readBack learns the values of the files an earlier process wrote, to hide them as well.
func (k *Keeper) readBack() {
	for _, one := range k.files.ledger.Files {
		if value, ok := k.files.content(one); ok && valueAllowed(value) {
			k.keepContent(one.ID, value)
		}
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	k.hide()
}

// answer says what became of a list, unless a newer one came or its connection is gone:
// the server would read it as the state of what it asked for last.
func (k *Keeper) answer(done *delivery) {
	k.mu.Lock()
	if done.serial != k.serial {
		k.mu.Unlock()
		return
	}
	state := protocol.AgentCredentialState{SyncID: done.list.SyncID, Items: slices.Clone(done.states[:min(len(done.states), answerMax)])}
	told := map[string]string{}
	for id, revision := range k.gone {
		if len(state.Items) < answerMax {
			told[id] = revision
			state.Items = append(state.Items, protocol.AgentCredentialItemState{ID: id, Revision: revision, State: StateRemoved})
		}
	}
	k.mu.Unlock()
	problems := 0
	for _, item := range state.Items {
		if item.Code != nil {
			problems++
		}
	}
	if !k.options.Send(state) {
		return
	}
	k.options.Logger.Info("Took the host's credentials",
		log.F("items", len(done.states)), log.F("removed", len(told)), log.F("problems", problems))
	k.mu.Lock()
	defer k.mu.Unlock()
	for id, revision := range told {
		if k.gone[id] == revision {
			delete(k.gone, id)
		}
	}
}

// HostDeleted takes everything away: the server said that this host is no more. A file that
// somebody changed stays, as it does when it is taken away one by one.
func (k *Keeper) HostDeleted() {
	k.mu.Lock()
	k.serial++
	k.lists++ // a list that is being applied goes no further
	k.pending = nil
	clear(k.variables)
	clear(k.gone)
	k.hide()
	host := k.host
	k.mu.Unlock()

	k.filesMu.Lock()
	defer k.filesMu.Unlock()
	if host != "" {
		k.files.open(host)
	}
	k.files.recover()
	left := 0
	for _, one := range slices.Clone(k.files.ledger.Files) {
		if k.files.take(one) != "" {
			left++
		}
	}
	k.files.close(host)
	k.noteHeld()
	k.options.Logger.Info("This host was deleted; took its credentials away", log.F("left", left))
	k.mu.Lock()
	defer k.mu.Unlock()
	clear(k.contents)
	k.coming = nil
	k.hide()
}

// Environment is the variables for a session that is about to start; nil when there are none.
func (k *Keeper) Environment() map[string]string {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.environment()
}

func (k *Keeper) environment() map[string]string {
	if len(k.variables) == 0 {
		return nil
	}
	out := make(map[string]string, len(k.variables))
	for _, one := range k.variables {
		out[one.name] = one.value
	}
	return out
}

// Lease is what one command was given, for as long as it runs.
type Lease struct {
	keeper      *Keeper
	environment map[string]string
	// values are what the command may know, from here or from a file.
	values []string
}

// Lease waits for the first list, no longer than the wait that began with the first welcome,
// and gives a command what there is. Release it when the command has ended.
func (k *Keeper) Lease(ctx context.Context) *Lease {
	k.mu.Lock()
	wait := k.welcomed
	k.mu.Unlock()
	if wait {
		select {
		case <-k.first:
		case <-ctx.Done():
		}
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	lease := &Lease{keeper: k, environment: k.environment(), values: k.values()}
	k.leases[lease] = struct{}{}
	return lease
}

// Env is the variables as an environment has them, in order of their names.
func (l *Lease) Env() []string {
	out := make([]string, 0, len(l.environment))
	for name, value := range l.environment {
		out = append(out, name+"="+value)
	}
	slices.Sort(out)
	return out
}

// Values are the texts to hide in what the command prints. ⚠ AS THEY WERE WHEN IT BEGAN: one
// that is replaced or taken away meanwhile is still what this command has.
func (l *Lease) Values() []string { return l.values }

// Release says that the command has ended.
func (l *Lease) Release() {
	l.keeper.mu.Lock()
	defer l.keeper.mu.Unlock()
	delete(l.keeper.leases, l)
	l.keeper.hide()
}

// values are every value that is in force or that a running command was given. mu is held.
func (k *Keeper) values() []string {
	set := map[string]bool{}
	for _, one := range k.variables {
		set[Hidden(one.value)] = true
	}
	for _, value := range k.contents {
		set[Hidden(value)] = true
	}
	for _, value := range k.coming {
		set[Hidden(value)] = true
	}
	for lease := range k.leases {
		for _, value := range lease.values {
			set[value] = true
		}
	}
	out := make([]string, 0, len(set))
	for value := range set {
		out = append(out, value)
	}
	return out
}

// hide has the logger hide exactly values. mu is held.
func (k *Keeper) hide() {
	now := map[string]bool{}
	for _, value := range k.values() {
		now[value] = true
		if !k.hidden[value] {
			k.options.Logger.AddSecret(value)
		}
	}
	for value := range k.hidden {
		if !now[value] {
			k.options.Logger.RemoveSecret(value)
		}
	}
	k.hidden = now
}

// Hidden is the part of a value that is looked for in a text: without the white space around
// it. A file's value often ends with a line break that `$(cat file)` drops.
func Hidden(value string) string { return strings.TrimSpace(value) }

// valueAllowed says whether a value can be a variable or a file and be hidden again.
func valueAllowed(value string) bool {
	return !strings.ContainsRune(value, 0) && utf8.RuneCountInString(Hidden(value)) >= valueMin
}

var nameShape = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)

// Names that decide which program runs, how a program is loaded, or how the agent and git
// work. ⚠ LOOKED AT HERE TOO, WHATEVER THE SERVER DID: it is this host they would change.
var (
	refusedNames    = []string{"PATH", "HOME", "SHELL", "BASH_ENV", "NODE_OPTIONS"}
	refusedPrefixes = []string{"LD_", "DYLD_", "PDMUX_", "GIT_"}
)

// NameAllowed says whether a credential may be this variable.
func NameAllowed(name string) bool {
	return nameShape.MatchString(name) && !slices.Contains(refusedNames, name) &&
		!slices.ContainsFunc(refusedPrefixes, func(prefix string) bool { return strings.HasPrefix(name, prefix) })
}

func applied(item protocol.AgentCredential) protocol.AgentCredentialItemState {
	return protocol.AgentCredentialItemState{ID: item.ID, Revision: item.Revision, State: StateApplied}
}

func failed(item protocol.AgentCredential, code string) protocol.AgentCredentialItemState {
	return protocol.AgentCredentialItemState{ID: item.ID, Revision: item.Revision, State: StateFailed, Code: &code}
}
