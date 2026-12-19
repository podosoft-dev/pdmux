package session

import (
	"testing"
	"time"
)

func pressed(button, x, y int) Request { return Request{Action: "mouse", Button: button, X: x, Y: y} }

// wantInput says what the program read since it was last asked; "" is nothing. The PTY
// writer runs on its own, so a key typed after it marks where nothing came before.
func (l *ownerLab) wantInput(v *View, want, why string) {
	l.t.Helper()
	l.apply(v, typing("|"))
	got := ""
	for {
		select {
		case data := <-l.written():
			if data == "|" {
				if got != want {
					l.t.Fatalf("%s: the program read %q, want %q", why, got, want)
				}
				return
			}
			got += data
		case <-time.After(5 * time.Second):
			l.t.Fatalf("%s: the program read nothing at all", why)
		}
	}
}

func TestMouseAction(t *testing.T) {
	t.Run("[TC-PDTERM-280] a click reaches the program as one byte for each value, up to the last column", func(t *testing.T) {
		l, v := newOwnerLab(t, Request{Cols: 230, Rows: 40, Owners: true})
		l.print("\x1b[?1000h")
		for x, want := range map[int]string{1: "\x1b[M !%", 95: "\x1b[M \x7f%", 96: "\x1b[M \x80%", 163: "\x1b[M \xc3%", 223: "\x1b[M \xff%"} {
			l.apply(v, pressed(0, x, 5))
			l.wantInput(v, want, "a click")
		}
		// Two bytes that together are one UTF-8 character are still two values.
		l.apply(v, pressed(0, 0xc3-32, 0xa9-32))
		l.wantInput(v, "\x1b[M \xc3\xa9", "a click whose bytes are a character")
		for _, r := range []Request{pressed(0, 224, 5), pressed(0, 5, 224), pressed(0, 0, 5), pressed(-1, 5, 5), pressed(224, 5, 5)} {
			l.apply(v, r)
			l.wantInput(v, "", "a report the encoding cannot say")
		}
	})

	t.Run("[TC-PDTERM-280] a narrower viewer's click lands where its part of the screen is", func(t *testing.T) {
		l, creator := newOwnerLab(t, Request{Cols: 230, Rows: 40, Owners: true})
		l.print("\x1b[?1002h")
		phone := l.attach(60, 20)
		l.apply(phone, Request{Action: "viewport", X: 100, Y: 10})
		l.apply(phone, pressed(0, 50, 5))
		l.wantInput(creator, "\x1b[M \xb6/", "a click as numbers")
		// The same report as text, from a viewer whose terminal counts below 96.
		l.apply(phone, typing("\x1b[M R%"))
		l.wantInput(creator, "\x1b[M \xb6/", "a click as text")
		l.apply(phone, Request{Action: "viewport", X: 170, Y: 10})
		l.apply(phone, pressed(0, 60, 5))
		l.wantInput(creator, "", "a click past the last column there is a byte for")
		// Mode 1005 asks for characters instead of bytes.
		l.print("\x1b[?1005h")
		l.apply(phone, pressed(0, 60, 5))
		l.wantInput(creator, "\x1b[M \u0106/", "a click for a program that reads UTF-8")
	})

	t.Run("[TC-PDTERM-280] it passes no check that a click sent as text would not", func(t *testing.T) {
		l, owner := newOwnerLab(t, Request{Cols: 120, Rows: 40, Owners: true})
		l.apply(owner, pressed(0, 100, 5))
		l.wantInput(owner, "", "a program that does not ask for the mouse")

		l.print("\x1b[?1000h")
		other := l.attach(60, 20)
		before := l.activity().InputSeq
		l.apply(other, pressed(0, 50, 5))
		l.want(120, 40, owner, "a click does not take the size")
		if after := l.activity().InputSeq; after != before {
			t.Fatalf("a click counted as typing: %d, then %d", before, after)
		}
		l.wantInput(owner, "\x1b[M R%", "a click from the other viewer")

		l.apply(other, typing("\x1b[200~half a paste"))
		l.wantInput(owner, "\x1b[200~half a paste", "the paste")
		l.apply(other, pressed(0, 50, 5))
		l.wantInput(owner, "", "a click inside a paste")
		l.apply(other, typing("\x1b[201~"))
		l.wantInput(owner, "\x1b[201~", "the end of the paste")

		for range 60 {
			l.print("line\r\n")
		}
		l.apply(other, Request{Action: "history", Y: 5})
		l.apply(other, pressed(0, 50, 5))
		l.wantInput(owner, "", "a click from a viewer reading the history")
	})

	t.Run("[TC-PDTERM-280] a button says who is using the session, the wheel and a passing pointer do not", func(t *testing.T) {
		l, one := newOwnerLab(t, Request{Cols: 120, Rows: 40, Owners: true})
		l.print("\x1b[?1003h")
		two := l.attach(120, 40)
		for _, test := range []struct {
			name   string
			button int
			user   *View
		}{{"press", 0, two}, {"drag", 32, two}, {"release", 3, two}, {"wheel", 64, one}, {"passing", 35, one}} {
			l.apply(one, typing("x"))
			l.apply(two, pressed(test.button, 100, 5))
			l.print(osc52("copy of " + test.name))
			for _, v := range []*View{one, two} {
				want := ""
				if v == test.user {
					want = "copy of " + test.name
				}
				l.wantCopy(v, want, test.name)
			}
		}
	})
}
