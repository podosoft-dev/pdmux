package agent

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// What reached the panes of the tmux server without going through a viewer of pdmux's: a client
// attached elsewhere, and `tmux send-keys` or `paste-buffer` from any program, which move no
// time and leave no client.
//
// ⚠ TMUX KEEPS THE LAST COMMANDS IT RAN (`show-messages`, 1,000 by default, measured with 3.4),
// AND THAT IS THE ONLY TRACE OF THE SECOND KIND. Each look leaves a mark there and reads back to
// the last one. tmux shows the messages only while some client is attached; with none, the agent
// holds one of its own (inlet_watch.go).
//
// ⚠ THE MESSAGES HOLD WHAT WAS TYPED. They are read here and never kept or logged.

// tmuxOpenUnseen is the rule for what could not be seen in tmux: keys from before this agent
// started, commands tmux dropped before they were read, and a server that shows none. True: only
// a key that was seen closes the way in. False: it is closed unless proven open, as in a native
// session. Nothing depends on it but tmuxUnseen.
const tmuxOpenUnseen = true

// tmuxUnseen is until when (Unix milliseconds) keys may have gone unseen, 0 for never. The
// caller holds mu.
func (i *inlets) tmuxUnseen(sight tmuxSight) int64 {
	switch {
	case tmuxOpenUnseen:
		return 0
	case !sight.whole:
		return time.Now().UnixMilli()
	}
	return max(i.since, i.marks.missed)
}

// tmuxClient is a client of a session: when a key, the mouse or a change of focus last came from
// it, and when it attached, in Unix seconds.
type tmuxClient struct {
	pid            int
	last, attached int64
}

// tmuxSeen is what tmux says of a session: when a client last did anything in it, and when one
// last attached or, before any did, when it was made (Unix seconds); its clients; and the
// sessions that show one of its windows, itself among them.
type tmuxSeen struct {
	name           string
	last, attached int64
	clients        []tmuxClient
	shares         []string
	// watchable: a client of the agent's own disturbs nothing there (inlet_watch.go).
	watchable bool
}

// tmuxWindow is a pane of a window in a session, by what a target can call it.
type tmuxWindow struct {
	session, id, index, pane, name string
	// active: the window is the session's current one.
	active bool
}

// tmuxSight is one look. whole is that the commands since the look before it were read.
type tmuxSight struct {
	sessions map[string]*tmuxSeen
	panes    map[string][]string
	windows  []tmuxWindow
	// server is the tmux server, by its process and start.
	server string
	whole  bool
	// watch is the flags of the agent's own client, "" without one.
	watch string
}

// tmuxMarks is where the last whole look stood in the messages.
type tmuxMarks struct {
	tag  string
	n    int
	last string
	// at is when that look began, and missed when commands were last found dropped (Unix
	// milliseconds).
	at, missed int64
	// own are the processes of the tmux commands this agent typed with, and when.
	own map[int]int64
}

// tmuxOwnKeep is how long own remembers a process: the messages may be out of reach meanwhile.
const tmuxOwnKeep = time.Hour

// askTmux reads it all in one call, for every session at once.
func askTmux(ctx context.Context, mark string) string {
	return sys.Run(ctx, sys.ResolveBinary("tmux", ""), sys.TmuxUTF8(
		"list-sessions", "-F", "S #{session_id} #{session_activity} #{?session_last_attached,#{session_last_attached},#{session_created}} #{window_bell_flag}#{window_activity_flag}#{window_silence_flag}#{focus-events}#{exit-unattached}#{detach-on-destroy} #{pid}:#{start_time} #{session_name}", ";",
		"list-panes", "-a", "-F", "P #{session_id} #{pane_id} #{window_id} #{window_index} #{pane_index} #{window_active} #{window_name}", ";",
		"list-clients", "-F", "C #{session_id} #{client_pid} #{client_activity} #{client_created} #{client_flags}", ";",
		"display-message", "-p", mark, ";", "show-messages",
	), sys.Options{TimeoutMs: 2000}).Stdout
}

// readTmux reads the facts of askTmux. watch is the process of the agent's own client, or 0.
func readTmux(facts string, watch int) tmuxSight {
	sight := tmuxSight{sessions: map[string]*tmuxSeen{}, panes: map[string][]string{}}
	for _, line := range strings.Split(facts, "\n") {
		// A name comes last, and may hold spaces.
		if f := strings.SplitN(line, " ", 7); len(f) == 7 && f[0] == "S" {
			sight.server = f[5]
			sight.sessions[f[1]] = &tmuxSeen{name: f[6], last: activitySecond(f[2]), attached: activitySecond(f[3]), watchable: f[4] == "00000on"}
			continue
		}
		f := strings.SplitN(line, " ", 8)
		if len(f) < 3 || sight.sessions[f[1]] == nil {
			continue
		}
		if f[0] == "P" && len(f) == 8 {
			sight.windows = append(sight.windows, tmuxWindow{session: f[1], id: f[3], index: f[4], pane: f[5], active: f[6] == "1", name: f[7]})
			sight.panes[f[2]] = append(sight.panes[f[2]], f[1])
		} else if f[0] == "C" && len(f) == 6 {
			pid, _ := strconv.Atoi(f[2])
			if pid == watch {
				sight.watch = f[5]
				continue
			}
			found := sight.sessions[f[1]]
			found.clients = append(found.clients, tmuxClient{pid: pid, last: activitySecond(f[3]), attached: activitySecond(f[4])})
		}
	}
	for _, sessions := range sight.panes {
		for _, id := range sessions {
			for _, other := range sessions {
				if found := sight.sessions[id]; !slices.Contains(found.shares, other) {
					found.shares = append(found.shares, other)
				}
			}
		}
	}
	return sight
}

var (
	// `06:48: client-123 command: send-keys -t "%0" Enter`, or `/dev/pts/7 key C-b: …` for one
	// that a client's key ran. After a day the time becomes a date.
	tmuxRan = regexp.MustCompile(`^(\S+): (?:(\S+) )?(?:command|key \S+): (.*)$`)
	// tmuxFailed is what a client was told whose command found no such pane: it typed nothing.
	tmuxFailed = regexp.MustCompile(`^\S+: (\S+) message: can't find `)
)

// typedBy is whether client is a process this agent typed with.
func (m *tmuxMarks) typedBy(client string) bool {
	pid, err := strconv.Atoi(strings.TrimPrefix(client, "client-"))
	return err == nil && m.own[pid] != 0
}

// tmuxRanAt is the start and the end (Unix milliseconds) of the minute in which a command ran
// whose message says clock, where one of now says clockNow. ⚠ BY THE DISTANCE BETWEEN THE TWO:
// the server's time zone is its own. One with a date ran a day ago or earlier.
func tmuxRanAt(clock, clockNow string, now int64) (from, to int64) {
	const minute, day = int64(60_000), 24 * time.Hour
	current, err := time.Parse("15:04", clockNow)
	if err != nil {
		return now, now
	}
	ago := day
	if then, err := time.Parse("15:04", clock); err == nil {
		ago = (current.Sub(then) + day) % day
	}
	from = now - now%minute - ago.Milliseconds()
	return from, min(now, from+minute-1)
}

func (i *inlets) nextMark() string {
	marks := &i.marks
	if marks.tag == "" {
		var random [6]byte
		_, _ = rand.Read(random[:])
		marks.tag = "pdmux-" + hex.EncodeToString(random[:])
	}
	marks.n++
	return fmt.Sprintf("%s-%d", marks.tag, marks.n)
}

// lookTmux looks at the tmux server, and closes the way in of every session that a client or a
// command typed into.
func (i *inlets) lookTmux(ctx context.Context) tmuxSight {
	i.tmuxLook.Lock()
	defer i.tmuxLook.Unlock()
	var mark, messages string
	var sight tmuxSight
	var began int64
	ask := func() {
		mark, began = i.nextMark(), time.Now().UnixMilli()
		facts, rest, _ := strings.Cut(i.askTmux(ctx, mark), "\n"+mark+"\n")
		sight, messages = readTmux(facts, i.watch.pid()), rest
	}
	ask()
	i.recallTmux(sight)
	i.followTmux(sight)
	// ⚠ THE AGENT'S CLIENT TAKES THE PLACE OF WHAT TMUX SAYS OF THE KEYS BEFORE IT: they are kept
	// first, also for the agent that starts next, or there is no client.
	if messages == "" && i.keepTmux(sight) == nil && i.watch.begin(ctx, sight) {
		ask()
	}
	i.watch.keep(sight)
	sight.whole = i.readMessages(sight, messages, mark, began)
	_ = i.keepTmux(sight)
	return sight
}

// readMessages closes the way in of every session that a command typed into since the last whole
// look, and is whether this look, which began then and left mark, is one.
func (i *inlets) readMessages(sight tmuxSight, messages, mark string, began int64) (whole bool) {
	i.mu.Lock()
	defer i.mu.Unlock()
	marks := &i.marks
	now := time.Now().UnixMilli()
	missed, clockNow, failed := true, "", ""
	for _, line := range strings.Split(messages, "\n") {
		if marks.last != "" && strings.HasSuffix(line, " "+marks.last) {
			missed = false
			break
		}
		if told := tmuxFailed.FindStringSubmatch(line); told != nil {
			failed = told[1]
			continue
		}
		ran := tmuxRan.FindStringSubmatch(line)
		if ran == nil {
			continue
		}
		if strings.HasSuffix(line, " "+mark) {
			whole, clockNow = true, ran[1]
		}
		if failed != "" && ran[2] == failed {
			failed = ""
			continue
		}
		typing, typed := typingOf(ran[3])
		if !typed || marks.typedBy(ran[2]) {
			continue
		}
		// The message tells the minute, and the look before this one narrows it. What may leave the
		// conversation counts from the end of that; but of the time before the first look the
		// minute is all there is, and what a script pressed before a prompt would close for good.
		from, to := tmuxRanAt(ran[1], clockNow, now)
		from = max(from, marks.at)
		to = max(from, to)
		for _, session := range sight.means(typing.target) {
			touch := i.touch("tmux:" + session)
			at := from
			if marks.last != "" {
				at = to
			}
			if typing.leaves {
				touch.closed = max(touch.closed, at)
			} else {
				touch.wordsFrom, touch.wordsTo = max(touch.wordsFrom, from), max(touch.wordsTo, to)
			}
			if typing.sideways {
				touch.sideways = max(touch.sideways, at)
			}
		}
	}
	if whole {
		marks.last, marks.at = mark, began
		if missed {
			marks.missed = now
		}
	}
	return whole
}

// tmuxKeptFile keeps, in the state directory, when the way in of a tmux session was last closed.
const tmuxKeptFile = "inlet-tmux.json"

// tmuxKept is that file: the times of inletTouch (Unix milliseconds) by session, of one server.
type tmuxKept struct {
	Server   string           `json:"server"`
	Closed   map[string]int64 `json:"closed"`
	Sideways map[string]int64 `json:"sideways,omitempty"`
	Clicked  map[string]int64 `json:"clicked,omitempty"`
}

// recallTmux takes over what the agent before this one saw, at the first look at a server.
func (i *inlets) recallTmux(sight tmuxSight) {
	if i.keptPath == "" || i.recalled || sight.server == "" {
		return
	}
	i.recalled = true
	var kept tmuxKept
	data, err := os.ReadFile(i.keptPath)
	if err != nil || json.Unmarshal(data, &kept) != nil || kept.Server != sight.server {
		return
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	for id := range sight.sessions {
		touch := i.touch("tmux:" + id)
		touch.closed, touch.sideways = max(touch.closed, kept.Closed[id]), max(touch.sideways, kept.Sideways[id])
		touch.clicked = max(touch.clicked, kept.Clicked[id])
	}
	i.kept = kept
}

// keepTmux writes what is known of the sessions, when it changed.
func (i *inlets) keepTmux(sight tmuxSight) error {
	if i.keptPath == "" || sight.server == "" {
		return nil
	}
	next := tmuxKept{Server: sight.server, Closed: map[string]int64{}, Sideways: map[string]int64{}, Clicked: map[string]int64{}}
	i.mu.Lock()
	for id := range sight.sessions {
		if touch := i.touch("tmux:" + id); touch.closed != 0 || touch.sideways != 0 || touch.clicked != 0 {
			next.Closed[id] = touch.closed
			if touch.clicked != 0 {
				next.Clicked[id] = touch.clicked
			}
			if touch.sideways != 0 {
				next.Sideways[id] = touch.sideways
			}
		}
	}
	i.mu.Unlock()
	if next.Server == i.kept.Server && maps.Equal(next.Closed, i.kept.Closed) && maps.Equal(next.Sideways, i.kept.Sideways) && maps.Equal(next.Clicked, i.kept.Clicked) {
		return nil
	}
	data, err := json.Marshal(next)
	if err == nil {
		err = state.WriteFilePrivate(i.keptPath, data)
	}
	if err == nil {
		i.kept = next
	}
	return err
}

// followTmux closes the way in of every session for what tmux says a client did there that is
// not one of pdmux's own.
//
// ⚠ TMUX TELLS THE SECOND, AND NOT WHICH KEY. The second counts from its start: the Enter of a
// prompt and the CLI's report of it are mostly in the same one. A client that only attached
// pressed nothing.
func (i *inlets) followTmux(sight tmuxSight) {
	for id, session := range sight.sessions {
		var own []int
		if i.viewers != nil {
			own = i.viewers(id)
		}
		i.followSession(id, session, own)
	}
}

func (i *inlets) followSession(id string, session *tmuxSeen, own []int) {
	i.mu.Lock()
	defer i.mu.Unlock()
	touch := i.touch("tmux:" + id)
	seen := int64(0)
	if session.last > session.attached && session.last > touch.used/1000+1 {
		// Nobody's in pdmux: of a client that has left since, or is listed below.
		seen = session.last
	}
	for _, client := range session.clients {
		if client.last > client.attached && !slices.Contains(own, client.pid) {
			seen = max(seen, client.last)
		}
	}
	touch.closed = max(touch.closed, seen*1000)
}

// typedByOwn remembers a tmux command this agent types with, by its process.
func (m *tmuxMarks) typedByOwn(pid int) {
	now := time.Now()
	if m.own == nil {
		m.own = map[int]int64{}
	}
	for old, at := range m.own {
		if at < now.Add(-tmuxOwnKeep).UnixMilli() {
			delete(m.own, old)
		}
	}
	m.own[pid] = now.UnixMilli()
}
