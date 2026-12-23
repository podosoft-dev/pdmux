// Package session owns persistent terminals independently of the network agent.
// Only the local engine holds PTYs; connections are disposable viewers.
package session

import "time"

const (
	Protocol       = 1
	MaxSessions    = 16
	MaxViewers     = 64
	HistoryLines   = 5000
	HistoryBytes   = 8 << 20
	MaxScreenBytes = 256 << 10
	MaxPacketBytes = 16 << 20
	IdleTimeout    = time.Minute
	// OwnerGrace is how long a session stays without a size owner before a
	// viewer left alone in it owns it (owner.go).
	OwnerGrace = 5 * time.Second
)

// Process is implemented by the existing Unix PTY and Windows ConPTY adapters.
type Process interface {
	Pid() *int
	Write(string) error
	Resize(int, int) error
	Kill()
	Output() <-chan []byte
	Exit() <-chan *int
}

type Factory func(cols, rows int, directory string) (Process, error)

// SpawnRequest is what the engine knows about a session it starts a shell for.
type SpawnRequest struct {
	// ID is the session's UUID, which the shell sees as PDMUX_SESSION_ID.
	ID, Name   string
	Cols, Rows int
	Directory  string
	// Environment is set in the shell on top of what the engine gives every shell. ⚠ IT
	// HOLDS SECRETS: for the spawn alone, never kept or written (Request.Environment).
	Environment map[string]string
}

// Spawner starts a session's shell knowing which session it is for. A Factory
// is a Spawner that does not need to know.
type Spawner func(SpawnRequest) (Process, error)

func (f Factory) spawner() Spawner {
	return func(r SpawnRequest) (Process, error) { return f(r.Cols, r.Rows, r.Directory) }
}

// ForegroundReader is implemented by a process whose terminal can say which
// process group it delivers input to: the shell itself at a prompt, the program
// the shell started otherwise. Unix PTYs can; ConPTY cannot, and a test fake need
// not, so it is a separate interface rather than a method every Process owes.
type ForegroundReader interface {
	ForegroundPgid() (int, bool)
}

// EndReader is implemented by a process that knows that its program has ended before
// Exit says so, which waits for the last output to be read. A test fake need not.
type EndReader interface {
	Ended() bool
}

type Info struct {
	Cols     int    `json:"cols"`
	Rows     int    `json:"rows"`
	ID       string `json:"id"`
	Name     string `json:"name"`
	Attached int    `json:"attached"`
	PID      *int   `json:"pid"`
	// CreatedAt is when this engine started the session's shell, in Unix seconds. The
	// same id can come back with another shell after the machine restarted, and then
	// with another time. ⚠ 0 IS "IT DOES NOT SAY": an engine outlives agent updates, and
	// one from before this field never sets it.
	CreatedAt int64 `json:"createdAt,omitempty"`
	// Restored is set only on the info an attach returns, and only when that
	// session was reopened after the machine restarted (RestoredReboot). Helpers
	// older than restore never set it, which reads as "not restored".
	Restored string `json:"restored,omitempty"`
	// Activity is set only when a `list` or `tail` asked for it. An older helper
	// never sets it, which is how the agent tells "this helper cannot say" from
	// "nothing happened".
	Activity *Activity `json:"activity,omitempty"`
}

// Activity is what the engine knows about a session without judging it.
//
// FACTS, NOT A VERDICT. This helper outlives agent updates by weeks, so a rule
// that decides "the AI is waiting" frozen in here would outlive its own fixes.
// The network agent reads these and decides.
//
// The two counters move with the session itself. Screen.Sequence does not: it
// counts renders per viewer, and stands still when nobody is watching, which is
// exactly when an automation acts.
type Activity struct {
	// OutputSeq counts writes the program made to the terminal.
	OutputSeq uint64 `json:"outputSeq"`
	// InputSeq counts input a person typed or pasted through a viewer. Wheel,
	// mouse and focus reports are not typing and do not move it.
	InputSeq uint64 `json:"inputSeq"`
	// LastOutputAt and LastInputAt are Unix milliseconds; 0 means never.
	LastOutputAt int64 `json:"lastOutputAt,omitempty"`
	LastInputAt  int64 `json:"lastInputAt,omitempty"`
	Alternate    bool  `json:"alternate"`
	CursorX      int   `json:"cursorX"`
	CursorY      int   `json:"cursorY"`
	// Scrolled counts the rows that left the top of the screen. ⚠ 0 ALSO WHERE THE ENGINE
	// DOES NOT SAY: one from before this field keeps its sessions over agent updates.
	Scrolled uint64 `json:"scrolled,omitempty"`
	// BracketedPaste is whether the program asked for pasted text to be marked.
	BracketedPaste bool `json:"bracketedPaste"`
	// Pasting is whether a viewer is in the middle of a bracketed paste.
	Pasting bool `json:"pasting"`
	// ForegroundPgid is the process group the terminal delivers input to; 0 when
	// the platform cannot say.
	ForegroundPgid int `json:"foregroundPgid,omitempty"`
}

// Screen is a rendered viewport, never raw program escape sequences. Queries
// terminate at the engine, so N viewers cannot send N terminal replies.
type Screen struct {
	Alternate  bool   `json:"alternate"`
	History    int    `json:"history"`
	Data       string `json:"data"`
	Sequence   int    `json:"sequence"`
	Cols       int    `json:"cols"`
	Rows       int    `json:"rows"`
	CanvasCols int    `json:"canvasCols"`
	CanvasRows int    `json:"canvasRows"`
	X          int    `json:"x"`
	Y          int    `json:"y"`
	Follow     bool   `json:"follow"`
	// Owner is whether this viewer owns the session's size (CanvasCols x
	// CanvasRows). Helpers before size owners never set it, which is how the
	// agent tells them apart.
	Owner *bool `json:"owner,omitempty"`
	// modes is whether Data writes the input modes, for the engine alone: a frame
	// its viewer never got takes them with it.
	modes bool
}

type Request struct {
	Source    string `json:"source,omitempty"`
	Protocol  int    `json:"protocol"`
	Auth      string `json:"auth,omitempty"`
	Action    string `json:"action"`
	ID        string `json:"id,omitempty"`
	Name      string `json:"name,omitempty"`
	Directory string `json:"directory,omitempty"`
	Cols      int    `json:"cols,omitempty"`
	Rows      int    `json:"rows,omitempty"`
	Data      string `json:"data,omitempty"`
	X         int    `json:"x,omitempty"`
	Y         int    `json:"y,omitempty"`
	// Button is, with X and Y from 1, a `mouse` action: one report in the older
	// encoding, whose bytes Data cannot carry. ⚠ Only for an engine whose `ready`
	// said Mouse: an older one answers with an error, which ends the pane.
	Button int  `json:"button,omitempty"`
	Follow bool `json:"follow,omitempty"`
	// Restore marks an `ensure` made in place of a multiplexer session that is
	// gone. A new session then starts in the directory recorded for a native
	// session of the same name from an earlier boot, when there is one. Older
	// helpers ignore the field and simply ensure.
	Restore bool `json:"restore,omitempty"`
	// Activity asks `list` to include each session's Activity. Older helpers
	// ignore it and answer without.
	Activity bool `json:"activity,omitempty"`
	// Send is what a `send` must still find true when its text reaches the
	// program. Older helpers answer `send` with INVALID_SESSION_ACTION.
	Send *SendGuard `json:"send,omitempty"`
	// After is a `notices` reader's cursor: the sequence it last saw. Older
	// helpers answer `notices` with INVALID_SESSION_ACTION.
	After uint64 `json:"after,omitempty"`
	// Take on a `resize` makes the viewer the session's size owner. Owners on
	// an attach says the agent sends Take; without it every resize of that
	// viewer takes, as it did before size owners. Passive on an attach is a
	// viewer no person sits at, which never owns. Hold on an attach is how many
	// milliseconds a viewer left alone in the session waits before it owns,
	// because its agent has just reconnected and the session's other viewers
	// are on their way back. Older helpers ignore all four.
	Take    bool `json:"take,omitempty"`
	Owners  bool `json:"owners,omitempty"`
	Passive bool `json:"passive,omitempty"`
	Hold    int  `json:"hold,omitempty"`
	// Environment is the host's credentials for the shell of a session this request starts
	// or reopens. A session that runs is not given it, and the engine keeps none of it: the
	// restore record has no field for it. Older helpers ignore it.
	Environment map[string]string `json:"environment,omitempty"`
}

// SendGuard is a compare-and-set for automated input: the facts the caller judged
// the session by, which must all still hold when the text is written.
//
// ⚠ AN AUTOMATION NEVER OVERWRITES A PERSON OR TYPES INTO A SHELL. The checks run
// when the text is queued and again at the PTY writer, just before the write,
// because a program that exits while the text waits in the queue hands the
// terminal back to the shell, which would run it.
type SendGuard struct {
	// Paste sends Data as pasted text, marked as a paste when the program asked
	// for that (mode 2004). Without it Data must be a key this helper knows.
	Paste bool `json:"paste,omitempty"`
	// Pgid is the foreground process group the caller judged. Required: a
	// terminal that cannot say who reads its input is refused.
	Pgid int `json:"pgid"`
	// InputSeq is Activity.InputSeq when the caller judged; a person who typed
	// since then wins.
	InputSeq uint64 `json:"inputSeq"`
	// OutputSeq, when set, is Activity.OutputSeq when the caller read the screen;
	// a program that wrote since then may no longer show what was judged.
	OutputSeq *uint64 `json:"outputSeq,omitempty"`
}

// MaxSendBytes is the most text one `send` takes: a terminal line discipline
// holds 4096 bytes, less the two paste markers.
const MaxSendBytes = 4096 - 2*len("\x1b[200~")

type Reply struct {
	Protocol int    `json:"protocol"`
	Type     string `json:"type"`
	Error    string `json:"error,omitempty"`
	Version  string `json:"version,omitempty"`
	// Mouse in a `ready` says that this engine takes the `mouse` action. Engines
	// outlive agent updates, so the agent asks the engine and not its own version.
	Mouse    bool     `json:"mouse,omitempty"`
	Info     *Info    `json:"info,omitempty"`
	Sessions []Info   `json:"sessions,omitempty"`
	Screen   *Screen  `json:"screen,omitempty"`
	Lines    []string `json:"lines,omitempty"`
	// Drawn answers `tail` (Engine.Tail): the rows around the cursor with their
	// attributes. An engine from before agent 0.1.54 never sets it.
	Drawn      []string `json:"drawn,omitempty"`
	ScreenOnly bool     `json:"screenOnly,omitempty"`
	Code       *int     `json:"code,omitempty"`
	// Notices, NoticeSeq, NoticeEpoch and NoticesDropped answer `notices`:
	// what came after the reader's cursor, the cursor to use next, the ring's
	// identity (a change means another engine), and how many the rate dropped.
	Notices        []Notice `json:"notices,omitempty"`
	NoticeSeq      uint64   `json:"noticeSeq,omitempty"`
	NoticeEpoch    string   `json:"noticeEpoch,omitempty"`
	NoticesDropped uint64   `json:"noticesDropped,omitempty"`
	// Partial says that a merged list left out an engine that may be running: its
	// sessions are not in Sessions. The client sets it; it never crosses the socket.
	Partial bool `json:"-"`
	// Clipboard is what a program copied (OSC 52), in a reply of type
	// ReplyClipboard to the viewer a person is using. Older agents pass over a
	// reply of a type they do not know.
	Clipboard string `json:"clipboard,omitempty"`
}
