package session

import (
	"strings"
	"sync"
	"testing"
	"time"
)

// ownerClock is the engine's clock in these tests: time moves only when the
// test says, and a timer runs only when time passes it.
type ownerClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*ownerTimer
}

type ownerTimer struct {
	at      time.Time
	run     func()
	stopped bool
}

func (c *ownerClock) read() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *ownerClock) after(delay time.Duration, run func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	timer := &ownerTimer{at: c.now.Add(delay), run: run}
	c.timers = append(c.timers, timer)
	return func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		was := !timer.stopped
		timer.stopped = true
		return was
	}
}

// advance moves time on and runs what became due, outside the clock's lock,
// since a timer takes the engine's lock and reads the clock under it.
func (c *ownerClock) advance(by time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(by)
	var due []*ownerTimer
	for _, timer := range c.timers {
		if !timer.stopped && !timer.at.After(c.now) {
			timer.stopped = true
			due = append(due, timer)
		}
	}
	c.mu.Unlock()
	for _, timer := range due {
		timer.run()
	}
}

// ownerPgid lets an automated send through the guard, as a Unix PTY would.
type ownerPgidProcess struct{ *screenProcess }

func (ownerPgidProcess) ForegroundPgid() (int, bool) { return 77, true }

type ownerLab struct {
	t     *testing.T
	e     *Engine
	clock *ownerClock
	id    string
}

func newOwnerLab(t *testing.T, creator Request) (*ownerLab, *View) {
	t.Helper()
	p := &screenProcess{output: make(chan []byte, 8), exit: make(chan *int, 1), written: make(chan string, 256)}
	e := NewEngine(func(int, int, string) (Process, error) { return ownerPgidProcess{p}, nil })
	t.Cleanup(e.Close)
	clock := &ownerClock{now: time.Unix(1_800_000_000, 0)}
	e.now, e.after = clock.read, clock.after
	creator.Action, creator.Name = "create", "owner"
	view, info, err := e.Open(creator)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(view.Close)
	return &ownerLab{t: t, e: e, clock: clock, id: info.ID}, view
}

// attach opens a viewer the way an agent that knows size owners does.
func (l *ownerLab) attach(cols, rows int, more ...func(*Request)) *View {
	l.t.Helper()
	request := Request{Action: "attach", ID: l.id, Cols: cols, Rows: rows, Owners: true}
	for _, change := range more {
		change(&request)
	}
	view, _, err := l.e.Open(request)
	if err != nil {
		l.t.Fatal(err)
	}
	l.t.Cleanup(view.Close)
	return view
}

func (l *ownerLab) apply(v *View, r Request) {
	l.t.Helper()
	if err := v.Apply(r); err != nil {
		l.t.Fatal(err)
	}
}

func (l *ownerLab) size() (int, int) {
	l.e.mu.Lock()
	defer l.e.mu.Unlock()
	s := l.e.sessions[l.id]
	return s.cols, s.rows
}

func (l *ownerLab) owner() *View {
	l.e.mu.Lock()
	defer l.e.mu.Unlock()
	return l.e.sessions[l.id].owner
}

func (l *ownerLab) want(cols, rows int, owner *View, why string) {
	l.t.Helper()
	if c, r := l.size(); c != cols || r != rows {
		l.t.Fatalf("%s: the screen is %dx%d, want %dx%d", why, c, r, cols, rows)
	}
	if got := l.owner(); got != owner {
		l.t.Fatalf("%s: the owner is %p, want %p", why, got, owner)
	}
}

// screen is the newest screen v was sent.
func screen(t *testing.T, v *View) *Screen {
	t.Helper()
	select {
	case reply := <-v.Frames():
		if reply.Screen == nil {
			t.Fatalf("no screen in %+v", reply)
		}
		return reply.Screen
	case <-time.After(time.Second):
		t.Fatal("no screen")
		return nil
	}
}

func passive(r *Request)  { r.Passive = true }
func oldAgent(r *Request) { r.Owners = false }

// A terminal's answers to queries are not a person at that screen; keys and
// pastes are, including a paste whose text happens to hold such an answer.
func TestTypingLeavesTerminalAnswersOut(t *testing.T) {
	t.Run("[TC-PDTERM-197] a terminal's answers to a program's queries are not typing", func(t *testing.T) {
		for _, answer := range []string{
			"\x1b[?1;2c", "\x1b[>0;276;0c", "\x1bP!|00000000\x1b\\", "\x1b[0n", "\x1b[12;40R", "\x1b[?12;40;1R",
			"\x1b[?2004;1$y", "\x1b[2;2$y", "\x1b[?0u", "\x1b[8;24;80t", "\x1b[4;600;800t",
			"\x1b]10;rgb:d2d2/d2d2/d2d2\x1b\\", "\x1b]11;rgb:2b2b/2b2b/2b2b\x07", "\x1b]4;1;rgb:cdcd/0000/0000\x1b\\",
			"\x1bP>|xterm.js(5.5.0)\x1b\\", "\x1bP1$r0m\x1b\\",
			"\x1b[?1;2c\x1b[>0;276;0c",
		} {
			if Typing(answer, "") {
				t.Errorf("%q counted as typing", answer)
			}
		}
		for _, key := range []string{
			"x", "\r", "\x1b", "\x1b[A", "\x1b[1;5A", "\x1b[15~", "\x1b[Z", "\x1bOR", "\x1bP", "\x1b[3~",
			"\x1b[97;5u", "\x1b[200~\x1b[?1;2c\x1b[201~", "\x1b[?1;2cx",
		} {
			if !Typing(key, "") {
				t.Errorf("%q not counted as typing", key)
			}
		}
	})
}

func TestSizeOwnerRules(t *testing.T) {
	t.Run("[TC-PDTERM-197] typing and take make the owner, and only the owner's resize sizes the screen", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 120, Rows: 40, Owners: true})
		b := lab.attach(40, 12)
		lab.want(120, 40, a, "the creator")
		lab.apply(b, Request{Action: "resize", Cols: 50, Rows: 15})
		lab.want(120, 40, a, "R3: a viewer that does not own resized")
		for _, report := range []Request{
			{Action: "input", Data: "\x1b[I"},
			{Action: "input", Data: "\x1b[O"},
			{Action: "input", Data: "\x1b[A", Source: "wheel"},
			{Action: "input", Data: "\x1b[<0;5;5M"},
			// What a browser terminal answers when a program (or tmux, on attach) asks.
			{Action: "input", Data: "\x1b[?1;2c"},
			{Action: "input", Data: "\x1b[>0;276;0c"},
			{Action: "input", Data: "\x1b]11;rgb:2b2b/2b2b/2b2b\x1b\\"},
			{Action: "input", Data: "\x1b[12;40R"},
		} {
			lab.apply(b, report)
		}
		lab.want(120, 40, a, "R1: wheel, mouse and focus reports and a terminal's answers are not typing")
		lab.apply(b, Request{Action: "input", Data: "x"})
		lab.want(50, 15, b, "R1: a key")
		lab.apply(a, Request{Action: "resize", Cols: 130, Rows: 41})
		lab.want(50, 15, b, "R3: the former owner resized")
		lab.apply(a, Request{Action: "input", Data: "\x1b[200~pasted\x1b[201~"})
		lab.want(130, 41, a, "R1: a paste")
		lab.apply(b, Request{Action: "resize", Cols: 60, Rows: 20, Take: true})
		lab.want(60, 20, b, "R2: take")
		lab.apply(b, Request{Action: "resize", Cols: 61, Rows: 21})
		lab.want(61, 21, b, "R3: the owner resized")
	})

	t.Run("[TC-PDTERM-198] attaching never moves owner or size, and a leaving owner leaves the size", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 120, Rows: 40, Owners: true})
		b := lab.attach(40, 12)
		c := lab.attach(200, 60)
		lab.want(120, 40, a, "R4: two viewers attached")
		lab.apply(b, Request{Action: "refresh"})
		lab.apply(c, Request{Action: "viewport", X: 3, Y: 2})
		lab.apply(c, Request{Action: "history", Y: 1})
		lab.want(120, 40, a, "R4: refresh, viewport and history")
		a.Close()
		lab.want(120, 40, nil, "R6: the owner left")
		lab.clock.advance(time.Minute)
		lab.want(120, 40, nil, "R6: two viewers remain, so nobody is alone")
		d := lab.attach(30, 10)
		lab.want(120, 40, nil, "R4: a viewer attached to a session nobody owns")
		lab.apply(d, Request{Action: "input", Data: "y"})
		lab.want(30, 10, d, "R1 after R6")
	})

	t.Run("[TC-PDTERM-199] a viewer left alone owns at once or when the grace runs out", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 120, Rows: 40, Owners: true})
		b := lab.attach(40, 12)
		a.Close()
		lab.clock.advance(OwnerGrace - 100*time.Millisecond)
		lab.want(120, 40, nil, "R5: within the grace")
		lab.clock.advance(100 * time.Millisecond)
		lab.want(40, 12, b, "R5: the grace ran out")

		// Another viewer arriving inside the grace cancels it. When one is left
		// alone again after the grace, it owns at once.
		c := lab.attach(70, 20)
		lab.apply(c, Request{Action: "input", Data: "z"})
		c.Close()
		lab.clock.advance(2 * time.Second)
		d := lab.attach(90, 30)
		lab.clock.advance(time.Minute)
		lab.want(70, 20, nil, "R5: two viewers were there when the grace ran out")
		d.Close()
		lab.want(40, 12, b, "R5: vacant for longer than the grace, so at once")

		// A session nobody ever owned (a passive viewer made it) is given at once.
		never, _ := newOwnerLab(t, Request{Cols: 20, Rows: 5, Owners: true, Passive: true})
		person := never.attach(100, 30)
		never.want(100, 30, person, "R5: never owned")

		// An agent that has just reconnected holds it, so the other panes it is
		// reopening have time to come back.
		held, first := newOwnerLab(t, Request{Cols: 120, Rows: 40, Owners: true})
		first.Close()
		held.clock.advance(time.Minute)
		hold := func(r *Request) { r.Hold = int(OwnerGrace / time.Millisecond) }
		alone := held.attach(50, 15, hold)
		held.clock.advance(OwnerGrace - 100*time.Millisecond)
		held.want(120, 40, nil, "R5 amendment: within the reconnect grace")
		held.clock.advance(100 * time.Millisecond)
		held.want(50, 15, alone, "R5 amendment: the reconnect grace ran out")
		alone.Close()
		held.clock.advance(time.Minute)
		held.attach(60, 18, hold)
		held.clock.advance(time.Second)
		held.attach(61, 19, hold)
		held.clock.advance(time.Minute)
		held.want(50, 15, nil, "R5 amendment: the second pane came back in time")
	})

	t.Run("[TC-PDTERM-200] each screen says who owns it, and automation and passive viewers never own", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 120, Rows: 40, Owners: true})
		b := lab.attach(40, 12)
		if got := screen(t, a); got.Owner == nil || !*got.Owner {
			t.Fatalf("the creator was not told it owns: %+v", got.Owner)
		}
		if got := screen(t, b); got.Owner == nil || *got.Owner || got.CanvasCols != 120 {
			t.Fatalf("an attached viewer was told it owns, or the wrong size: owner %v, canvas %d", got.Owner, got.CanvasCols)
		}
		lab.apply(b, Request{Action: "input", Data: "x"})
		if got := screen(t, a); got.Owner == nil || *got.Owner || got.CanvasCols != 40 {
			t.Fatalf("the former owner was not told at once: owner %v, canvas %d", got.Owner, got.CanvasCols)
		}
		if got := screen(t, b); got.Owner == nil || !*got.Owner {
			t.Fatalf("the typist was not told it owns: %+v", got.Owner)
		}

		// The same size: nothing is redrawn for a new size, and the former owner
		// must still be told.
		same := lab.attach(40, 12)
		screen(t, same)
		lab.apply(same, Request{Action: "input", Data: "w"})
		if got := screen(t, b); got.Owner == nil || *got.Owner {
			t.Fatalf("the former owner of a same-size screen was not told: owner %v", got.Owner)
		}
		lab.want(40, 12, same, "R1 at the same size")
		same.Close()
		lab.apply(b, Request{Action: "input", Data: "v"})

		before := lab.activity().InputSeq
		if _, err := lab.e.Send(lab.id, "auto", &SendGuard{Paste: true, Pgid: 77, InputSeq: before}); err != nil {
			t.Fatal(err)
		}
		lab.want(40, 12, b, "R1: automated input")

		tool := lab.attach(20, 5, passive)
		lab.apply(tool, Request{Action: "resize", Cols: 30, Rows: 8, Take: true})
		lab.apply(tool, Request{Action: "input", Data: "typed by a tool"})
		lab.want(40, 12, b, "a passive viewer typed and took")
		if got := screen(t, tool); got.Owner == nil || *got.Owner || got.Cols != 30 || got.CanvasCols != 40 {
			t.Fatalf("a passive viewer's screen: owner %v, cols %d, canvas %d", got.Owner, got.Cols, got.CanvasCols)
		}
		a.Close()
		b.Close()
		lab.clock.advance(time.Minute)
		lab.want(40, 12, nil, "R5: a passive viewer left alone")
	})

	t.Run("[TC-PDTERM-200] an agent from before size owners still sizes the screen with every resize", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 120, Rows: 40})
		b := lab.attach(40, 12, oldAgent)
		lab.want(120, 40, a, "attach")
		lab.apply(b, Request{Action: "resize", Cols: 50, Rows: 15})
		lab.want(50, 15, b, "a resize without take from an agent that never sends one")
	})
}

func (l *ownerLab) activity() Activity {
	l.e.mu.Lock()
	defer l.e.mu.Unlock()
	return *l.e.sessions[l.id].activity()
}

// A viewer's terminal reports its focus the moment it is told to report it
// (xterm: setting mode 1004 reports at once), so modes written again with a
// redraw tell the program in the session that it lost the focus.
func TestRedrawKeepsTerminalModes(t *testing.T) {
	const reporting = "\x1b[?1004h"
	t.Run("[TC-PDTERM-270] a redraw writes the terminal modes only to a viewer that has not got them", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 120, Rows: 40, Owners: true})
		b := lab.attach(40, 12)
		// show applies the newest screen as the viewer's terminal does: the one at
		// the side of which nobody sits answers mode 1004 with "focus lost".
		show := func(v *View) string {
			t.Helper()
			data := screen(t, v).Data
			if v != lab.owner() && strings.Contains(data, reporting) {
				lab.apply(v, Request{Action: "input", Data: "\x1b[O"})
			}
			return data
		}
		heard := func() string {
			var text strings.Builder
			for {
				select {
				case data := <-lab.written():
					text.WriteString(data)
				case <-time.After(50 * time.Millisecond):
					return text.String()
				}
			}
		}
		show(a)
		show(b)
		lab.print("\x1b[?1049h\x1b[?1004h\x1b[?2004h")
		for _, v := range []*View{a, b} {
			if data := show(v); !strings.Contains(data, reporting) || !strings.Contains(data, "\x1b[?2004h") {
				t.Fatalf("changed modes were not sent: %q", data)
			}
		}
		if got := heard(); got != "\x1b[O" {
			t.Fatalf("the program heard %q when it asked for the focus", got)
		}

		for _, turn := range []struct{ typist, other *View }{{b, a}, {a, b}, {b, a}} {
			lab.apply(turn.typist, Request{Action: "input", Data: "x"})
			for _, v := range []*View{turn.typist, turn.other} {
				if data := show(v); !strings.Contains(data, "\x1b[2J") || strings.Contains(data, "?1004") {
					t.Fatalf("after the owner changed the screen was not drawn whole, or with its modes: %q", data)
				}
			}
		}
		if got := heard(); got != "xxx" {
			t.Fatalf("the program heard %q while the owner changed, want only the keys", got)
		}

		// Each frame is in the viewer's queue before the resize that draws the next.
		cols := 90
		next := func(printed string) string {
			t.Helper()
			lab.print(printed)
			waitFor(t, func() bool { return len(a.Frames()) > 0 })
			cols++
			lab.apply(a, Request{Action: "resize", Cols: cols, Rows: 30})
			return screen(t, a).Data
		}
		// A frame without modes takes none with it when the viewer does not read it.
		if data := next("one"); strings.Contains(data, "?1004") {
			t.Fatalf("the modes came again for a lost frame that held none: %q", data)
		}
		// One with modes does: the next frame has them, whether they went on or off.
		for _, change := range []string{"\x1b[?1006h", "\x1b[?1006l"} {
			want := strings.HasSuffix(change, "h")
			if data := next(change); !strings.Contains(data, reporting) || strings.Contains(data, "\x1b[?1006h") != want {
				t.Fatalf("modes of a lost frame did not arrive with the next one (%q): %q", change, data)
			}
		}

		for why, v := range map[string]*View{"attached": lab.attach(50, 20), "passive": lab.attach(50, 20, passive)} {
			if data := screen(t, v).Data; !strings.Contains(data, reporting) || !strings.Contains(data, "\x1b[?2004h") {
				t.Fatalf("a viewer that just %s did not get the modes: %q", why, data)
			}
			v.Close()
		}
		a.Close()
		a = lab.attach(120, 40)
		if data := screen(t, a).Data; !strings.Contains(data, reporting) {
			t.Fatalf("a viewer that came back did not get the modes: %q", data)
		}
		lab.apply(a, Request{Action: "refresh"})
		if data := screen(t, a).Data; !strings.Contains(data, reporting) {
			t.Fatalf("a viewer that asked for everything did not get the modes: %q", data)
		}
	})
}
