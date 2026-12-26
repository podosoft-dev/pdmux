package activity

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// An idle CLI is told that notes wait by its own means: a background hook of Claude Code,
// a plugin of opencode, Codex's queue (docs/SESSION-NOTES.md §3). What is here is shared by them: which
// note was told, how often that may happen with nobody there, and that one process asks for
// each session. Notes belong to a session, so all of that is kept by the session (SessionKey),
// whichever pane's CLI heard it. It is in files, so a restarted agent goes on from there.

const (
	// WakeBurst is how many calls go at once in a rolling hour with nobody typing.
	WakeBurst = 10
	wakeHour  = time.Hour
	// WakeSlow is the time from one call to the next above that. ⚠ SLOWED, NEVER STOPPED:
	// a limit that stopped left a session asleep for six hours.
	WakeSlow = 10 * time.Minute
	// sameTelling is how long after a call pdmux's sentence that arrives as a prompt is that
	// call's own: Codex looks at its queue every 10 seconds.
	sameTelling = time.Minute
)

// wakeAgain is how long after it was last told a note that is still unread is told again.
// After these it is not, until a new note comes. ⚠ ONE TELLING MORE IS THE SERVER'S, 30 minutes
// later: it types its sentence, which the AI also gets where nothing said here reaches it.
var wakeAgain = [...]time.Duration{10 * time.Minute}

const (
	wakeSuffix = ".wake"
	waitSuffix = ".wait"
	askSuffix  = ".asks"
	noteSuffix = ".notes"
)

// SessionKey names the session a CLI runs in, from its environment: KeyFromEnv for a native
// session, and for a tmux pane the session it was opened in.
func SessionKey(getenv func(string) string) (string, bool) {
	key, ok := KeyFromEnv(getenv)
	if ok && strings.HasPrefix(key, "t-") {
		if fields := strings.Split(getenv("TMUX"), ","); len(fields) > 2 {
			key = tmuxSessionKey(key, fields[2])
		}
	}
	return key, ok
}

// SessionKeyIn is key once the agent said which session it found: a pane can have been moved
// to another one since it was opened.
func SessionKeyIn(key string, found *protocol.LocalSession) string {
	switch {
	case found == nil:
	case found.Backend == "tmux":
		if found.TmuxID != nil && strings.HasPrefix(key, "t-") {
			return tmuxSessionKey(key, *found.TmuxID)
		}
	case found.SessionID != nil && validKey(*found.SessionID):
		return NativeKey(*found.SessionID)
	}
	return key
}

// tmuxSessionKey is the key of session id (`$3`, or 3 as TMUX has it) on the tmux server of
// key, which is a pane's or a session's there. The `s` keeps it apart from pane 3's.
func tmuxSessionKey(key, id string) string {
	number := strings.TrimPrefix(id, "$")
	if _, err := strconv.ParseUint(number, 10, 32); err != nil {
		return key
	}
	return key[:strings.LastIndexByte(key, '-')+1] + "s" + number
}

// wakePace is when a session's CLI was called since a person last typed there.
type wakePace struct {
	// Called are Unix milliseconds, oldest first, at most WakeBurst.
	Called []int64 `json:"called"`
	// HumanAt is the person's input the count began after.
	HumanAt int64 `json:"humanAt,omitempty"`
}

// next is how long the next call has to wait, 0 for none.
func (p wakePace) next(now time.Time) time.Duration {
	if len(p.Called) < WakeBurst {
		return 0
	}
	oldest, latest := time.UnixMilli(p.Called[0]), time.UnixMilli(p.Called[len(p.Called)-1])
	// A clock that was set back must not hold a call.
	if latest.After(now) {
		return 0
	}
	return max(0, min(WakeSlow-now.Sub(latest), wakeHour-now.Sub(oldest)))
}

// Arrived is whether a note arrived between what a CLI was last told and what is known now.
// A server that gives no time leaves the count to say it, which a late answer cannot.
func (told NoteMark) Arrived(now NoteMark) bool {
	return now.Unread > 0 && now.NewestAt > told.NewestAt || !told.outdates(now) && now.Unread > told.Unread
}

// outdates is whether found answers an older question than the mark does.
func (told NoteMark) outdates(found NoteMark) bool { return found.KnownAt < told.KnownAt }

// with is the mark after found. ⚠ IT NEVER GOES BACK IN TIME: two processes ask at once, and
// one that wrote what it had heard a second earlier had a told note told a second time.
func (told NoteMark) with(found NoteMark) NoteMark {
	next := told
	if !told.outdates(found) {
		next.Unread, next.KnownAt = found.Unread, found.KnownAt
	}
	newest := found.NewestAt
	if newest == 0 && found.Unread > 0 {
		newest = found.KnownAt // no time given: what was counted had arrived when it was asked
	}
	next.NewestAt, next.AskedAt = max(told.NewestAt, newest), max(told.AskedAt, found.AskedAt)
	return next
}

// again is whether a note told before, still unread, is to be told once more.
func (told NoteMark) again(found NoteMark, now time.Time) bool {
	return found.Unread > 0 && told.ToldAt > 0 && told.Again < len(wakeAgain) &&
		now.Sub(time.UnixMilli(told.ToldAt)) >= wakeAgain[told.Again]
}

// unclocked is whether an agent that did not keep the time told the notes.
func (told NoteMark) unclocked(found NoteMark) bool {
	return told.ToldAt == 0 && told.Unread > 0 && found.Unread > 0
}

// Timed is the mark with the time one without it stands for. It was kept by an older agent,
// or came from a server that gives no time: what was counted had arrived when the hook asked.
func (told NoteMark) Timed() NoteMark {
	if told.NewestAt == 0 && told.Unread > 0 {
		told.NewestAt = told.AskedAt
	}
	return told
}

// TellByHook records what the CLI's hook found and says whether the hook is to tell it: a
// note arrived since the session was last told, by any means. fresh is a CLI that starts, which
// was told nothing. What cannot be recorded is not told.
func (s *HookStore) TellByHook(key string, found NoteMark, fresh bool) bool {
	if s.ensure() != nil {
		return false
	}
	unlock, err := s.lock(key, hookLockWait)
	if err != nil {
		return false
	}
	defer unlock()
	told := s.ReadNoteMark(key).Timed()
	next, tell := told.with(found), told.Arrived(found) || fresh && found.Unread > 0
	if tell {
		next.ToldAt, next.Again = found.AskedAt, 0
	}
	return s.WriteNoteMark(key, next) == nil && tell
}

// AskedInVain records that the CLI's hook asked at askedAt and heard nothing about notes. A
// CLI that starts (fresh) was told nothing, so whoever asks next tells it.
func (s *HookStore) AskedInVain(key string, askedAt int64, fresh bool) {
	s.changeMark(key, func(told *NoteMark) bool {
		if fresh && told.KnownAt <= askedAt {
			*told = NoteMark{}
		}
		told.AskedAt = max(told.AskedAt, askedAt)
		return true
	})
}

// ToldByPrompt records that pdmux's sentence reached the CLI as a prompt. pdmux typed it, so
// what was told before was told once more.
func (s *HookStore) ToldByPrompt(key string, now time.Time) {
	s.changeMark(key, func(told *NoteMark) bool {
		if told.ToldAt == 0 || now.Sub(time.UnixMilli(told.ToldAt)) < sameTelling {
			return false
		}
		told.ToldAt, told.Again = now.UnixMilli(), told.Again+1
		return true
	})
}

// ForgetTold drops what a session's CLI was told, once it has ended: the next one was told
// nothing. What was learned after askedAt stays, as another CLI heard it.
func (s *HookStore) ForgetTold(key string, askedAt int64) {
	s.changeMark(key, func(told *NoteMark) bool {
		if told.KnownAt > askedAt {
			return false
		}
		*told = NoteMark{}
		return true
	})
}

func (s *HookStore) changeMark(key string, change func(*NoteMark) bool) {
	if s.ensure() != nil {
		return
	}
	unlock, err := s.lock(key, hookLockWait)
	if err != nil {
		return
	}
	defer unlock()
	if mark := s.ReadNoteMark(key).Timed(); change(&mark) {
		_ = s.WriteNoteMark(key, mark)
	}
}

// TellByWake says whether the session's CLI is to be woken now for the notes found, and
// records the call: for a note that arrived, and for told ones still unread when their time has
// come (wakeAgain). later is how long a note that arrived has to wait for its turn: it is
// not marked told then, and goes with whatever came by that time. humanAt is a person's
// latest input there, Unix milliseconds: a later one than before starts the count over.
func (s *HookStore) TellByWake(key string, found NoteMark, humanAt int64, now time.Time) (tell bool, later time.Duration) {
	file, err := s.path(key)
	if err != nil || s.ensure() != nil {
		return false, 0
	}
	unlock, err := s.lock(key, hookLockWait)
	if err != nil {
		return false, 0
	}
	defer unlock()
	told := s.ReadNoteMark(key).Timed()
	next, arrived := told.with(found), told.Arrived(found)
	if !arrived && !told.again(found, now) {
		if told.unclocked(found) {
			next.ToldAt = now.UnixMilli()
		}
		if next != told {
			_ = s.WriteNoteMark(key, next)
		}
		return false, 0
	}
	next.ToldAt, next.Again = now.UnixMilli(), next.Again+1
	if arrived {
		next.Again = 0
	}
	file = strings.TrimSuffix(file, ".json") + wakeSuffix
	pace := readPace(file)
	if humanAt > pace.HumanAt {
		pace = wakePace{HumanAt: humanAt}
	}
	if later = pace.next(now); later > 0 {
		return false, later
	}
	pace.Called = append(pace.Called, now.UnixMilli())
	pace.Called = pace.Called[max(0, len(pace.Called)-WakeBurst):]
	// The pace first: a note told and not counted would lift the limit.
	if s.replaceWake(file, pace) != nil || s.WriteNoteMark(key, next) != nil {
		return false, 0
	}
	return true, 0
}

func readPace(path string) wakePace {
	var pace wakePace
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1024 {
		return pace
	}
	data, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(data, &pace) != nil || len(pace.Called) > WakeBurst {
		return wakePace{}
	}
	return pace
}

func (s *HookStore) replaceWake(path string, pace wakePace) error {
	data, _ := json.Marshal(pace)
	temporary, err := os.CreateTemp(s.Dir, ".wake-*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	_, err = temporary.Write(data)
	if closeErr := temporary.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(temporary.Name(), path)
}

// HoldWait makes this process the one that waits beside the CLI holder names, in the terminal
// key, until release or its end. ok is false when another one does.
func (s *HookStore) HoldWait(key, holder string) (release func(), ok bool) {
	return s.hold(key, holderSuffix(holder), true)
}

// HoldAsk makes this process the one that asks for the session's notes and wakes a CLI there,
// until release or its end. ok is false when another one does.
func (s *HookStore) HoldAsk(session string) (release func(), ok bool) {
	return s.hold(session, askSuffix, false)
}

func holderSuffix(holder string) string { return "-" + shortHash(holder, 4) + waitSuffix }

// hold locks a file of key's. once says that the file is of no use after the release.
func (s *HookStore) hold(key, suffix string, once bool) (release func(), ok bool) {
	if _, err := s.path(key); err != nil || s.ensure() != nil {
		return nil, false
	}
	file := filepath.Join(s.Dir, key+suffix)
	unlock, err := lockFile(file, 0)
	if err != nil {
		return nil, false
	}
	return func() {
		if once {
			_ = os.Remove(file)
		}
		unlock()
	}, true
}

// KeepWait keeps Prune from the files of the process that waits beside holder: it takes what
// nobody has written for a day, and a session can be idle, or its agent away, for longer.
func (s *HookStore) KeepWait(key, holder, session string, now time.Time) {
	for _, name := range []string{key + holderSuffix(holder), session + askSuffix, session + wakeSuffix, session + noteSuffix} {
		_ = os.Chtimes(filepath.Join(s.Dir, name), now, now)
	}
}
