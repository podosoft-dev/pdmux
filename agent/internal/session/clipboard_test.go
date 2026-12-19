package session

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// copied is Hangul and an emoji over three lines, the last one ended.
const copiedText = "\ubcf5\uc0ac\ud55c \uae00 \U0001F389\nsecond\tline\r\nthird\n"

func osc52(text string) string {
	return "\x1b]52;c;" + base64.StdEncoding.EncodeToString([]byte(text)) + "\a"
}

// print makes the session's program write, and waits until the engine read it.
func (l *ownerLab) print(output string) {
	l.t.Helper()
	l.e.mu.Lock()
	s := l.e.sessions[l.id]
	before := s.outputSeq
	l.e.mu.Unlock()
	// The dot always reaches the emulator, so the count moves for output that does not.
	s.process.(ownerPgidProcess).output <- []byte(output + ".")
	for deadline := time.Now().Add(5 * time.Second); l.activity().OutputSeq == before; {
		if time.Now().After(deadline) {
			l.t.Fatal("the engine did not read the output")
		}
		time.Sleep(time.Millisecond)
	}
}

func (l *ownerLab) written() chan string {
	l.e.mu.Lock()
	defer l.e.mu.Unlock()
	return l.e.sessions[l.id].process.(ownerPgidProcess).written
}

// wantCopy says what one viewer received since it was last asked; "" is nothing.
func (l *ownerLab) wantCopy(v *View, want, why string) {
	l.t.Helper()
	got := ""
	select {
	case got = <-v.clipboard:
	default:
	}
	if got != want {
		l.t.Fatalf("%s: the viewer received %d bytes, want %d (%.40q)", why, len(got), len(want), got)
	}
}

func typing(data string) Request { return Request{Action: "input", Data: data} }

func TestClipboardSequence(t *testing.T) {
	encoded := base64.StdEncoding.EncodeToString([]byte(copiedText))
	parse := func(captured []capturedOSC) []string {
		var texts []string
		for _, osc := range captured {
			if osc.command != clipboardCommand {
				t.Fatalf("captured command %d", osc.command)
			}
			if text, ok := parseClipboard(osc.payload); ok {
				texts = append(texts, text)
			}
		}
		return texts
	}
	t.Run("[TC-PDTERM-244] a copy is taken out of the output whole, however it ends and wherever it is cut", func(t *testing.T) {
		for name, sequence := range map[string]string{
			"BEL":                "\x1b]52;c;" + encoded + "\a",
			"ST":                 "\x1b]52;c;" + encoded + "\x1b\\",
			"C1":                 "\x9d52;c;" + encoded + "\x9c",
			"no selection named": "\x1b]52;;" + encoded + "\a",
			"several selections": "\x1b]52;pc;" + encoded + "\a",
			"configured":         "\x1b]52;s0;" + encoded + "\a",
			"unpadded":           "\x1b]52;c;" + strings.TrimRight(encoded, "=") + "\a",
			"wrapped base64":     "\x1b]52;c;" + encoded[:20] + "\r\n" + encoded[20:] + "\n\a",
		} {
			input := "a" + sequence + "b"
			for size := 1; size <= len(input); size++ {
				screen, captured := feedFilter(input, size)
				if texts := parse(captured); screen != "ab" || len(texts) != 1 || texts[0] != copiedText {
					t.Fatalf("%s, chunk %d: screen %q, copies %q", name, size, screen, texts)
				}
			}
		}
		if !strings.HasSuffix(encoded, "=") {
			t.Fatal("the sample needs padding for the unpadded case to mean anything")
		}
	})
	t.Run("[TC-PDTERM-250] nothing is copied from an empty, broken, cancelled or primary-only sequence", func(t *testing.T) {
		for name, sequence := range map[string]string{
			"empty":          "\x1b]52;c;\a",
			"only controls":  osc52("\x1b\x07"),
			"not base64":     "\x1b]52;c;!!!!\a",
			"cut base64":     "\x1b]52;c;QUJDR\a",
			"not UTF-8":      "\x1b]52;c;" + base64.StdEncoding.EncodeToString([]byte("a\xff\xfeb")) + "\a",
			"primary":        "\x1b]52;p;" + encoded + "\a",
			"cut buffers":    "\x1b]52;07;" + encoded + "\a",
			"no selection":   "\x1b]52;" + encoded + "\a",
			"cancelled":      "\x1b]52;c;" + encoded + "\x18",
			"substituted":    "\x1b]52;c;" + encoded + "\x1a",
			"another escape": "\x1b]52;c;" + encoded + "\x1b[m",
			"restarted":      "\x1b]52;c;" + encoded + "\x1b]2;title\a",
		} {
			for _, size := range []int{1, 7, len(sequence)} {
				if _, captured := feedFilter(sequence, size); len(parse(captured)) != 0 {
					t.Fatalf("%s, chunk %d: copied %q", name, size, parse(captured))
				}
			}
		}
	})
	t.Run("[TC-PDTERM-251] the largest copy arrives whole, a larger one not at all, and no sequence grows without end", func(t *testing.T) {
		// The limit is in bytes and falls on the emoji: a copy is never cut, so it is never split.
		largest := strings.Repeat("x", MaxClipboardBytes-4) + "\U0001F389"
		for _, test := range []struct {
			name, text string
			copies     int
		}{{"at the limit", largest, 1}, {"one byte more", "x" + largest, 0}, {"far more", strings.Repeat(largest, 3), 0}} {
			screen, captured := feedFilter("a"+osc52(test.text)+"b", 4096)
			texts := parse(captured)
			if screen != "ab" || len(texts) != test.copies || test.copies == 1 && texts[0] != test.text {
				t.Fatalf("%s: screen %q, %d copies", test.name, screen, len(texts))
			}
		}
		var filter windowTitleFilter
		_ = filter.filter([]byte("\x1b]52;c;"))
		most := 0
		for range 1024 {
			_ = filter.filter([]byte(strings.Repeat("A", 4096)))
			most = max(most, cap(filter.capture))
		}
		if most > 2*maxCapturedClipboard || cap(filter.capture) > 2*maxCapturedOSC {
			t.Fatalf("an unterminated copy held %d bytes and keeps %d", most, cap(filter.capture))
		}
		// A finished copy gives its buffer back too, and a notification keeps its own, smaller limit.
		_ = filter.filter([]byte("\a" + osc52(largest)))
		if cap(filter.capture) > 2*maxCapturedOSC {
			t.Fatalf("a finished copy keeps %d bytes", cap(filter.capture))
		}
		if _, captured := feedFilter("\x1b]9;"+strings.Repeat("x", maxCapturedOSC+1)+"\a", 4096); len(captured) != 0 {
			t.Fatal("a notification took the limit of a copy")
		}
	})
	t.Run("[TC-PDTERM-252] control characters other than tabs and line breaks are removed", func(t *testing.T) {
		_, captured := feedFilter(osc52("a\x1b[201~b\x00\x07\x7f\u009b\u0085c\td\r\ne\u00a0"), 5)
		if texts := parse(captured); len(texts) != 1 || texts[0] != "a[201~bc\td\r\ne\u00a0" {
			t.Fatalf("copied %q", texts)
		}
	})
}

func TestClipboardRecipient(t *testing.T) {
	t.Run("[TC-PDTERM-244] the person who typed within five seconds receives the text, and the screen does not", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
		lab.apply(a, typing("x"))
		lab.clock.advance(5 * time.Second)
		lab.print("before" + osc52(copiedText) + "after")
		lab.wantCopy(a, copiedText, "the last moment")
		_, lines, _, err := lab.e.Tail(lab.id)
		if err != nil || !strings.HasPrefix(lines[0], "beforeafter.") {
			t.Fatalf("the screen shows %q (%v)", lines[0], err)
		}
	})
	t.Run("[TC-PDTERM-245] of several screens only the one used last receives it", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
		b := lab.attach(40, 12)
		idle := lab.attach(60, 20)
		lab.apply(b, typing("x"))
		lab.apply(a, typing("y"))
		lab.print(osc52("first"))
		lab.wantCopy(a, "first", "used last")
		lab.wantCopy(b, "", "used before")
		lab.apply(b, typing("x"))
		// Owning the size is not using the terminal.
		lab.apply(idle, Request{Action: "resize", Cols: 60, Rows: 20, Take: true})
		lab.print(osc52("second"))
		lab.wantCopy(b, "second", "used last")
		lab.wantCopy(a, "", "used before")
		lab.wantCopy(idle, "", "never used")
	})
	t.Run("[TC-PDTERM-246] pressing, dragging and releasing a button is use; scrolling, passing over and answers are not", func(t *testing.T) {
		for _, test := range []struct {
			name string
			r    Request
			use  bool
		}{
			{"press", typing("\x1b[<0;5;5M"), true},
			{"drag", typing("\x1b[<32;5;5M"), true},
			{"release", typing("\x1b[<0;5;5m"), true},
			{"drag with Shift", typing("\x1b[<36;5;5M"), true},
			{"right button with Ctrl", typing("\x1b[<18;5;5M"), true},
			{"a move, then a press", typing("\x1b[<35;5;5M\x1b[<0;5;5M"), true},
			{"legacy press", typing("\x1b[M !!"), true},
			{"legacy release", typing("\x1b[M#!!"), true},
			{"paste", typing("\x1b[200~\x1b[<35;5;5M\x1b[201~"), true},
			{"move", typing("\x1b[<35;5;5M"), false},
			{"move with Shift", typing("\x1b[<39;5;5M"), false},
			{"move with Alt", typing("\x1b[<43;5;5M"), false},
			{"move with Ctrl", typing("\x1b[<51;5;5M"), false},
			{"legacy move", typing("\x1b[MC!!"), false},
			{"wheel report", typing("\x1b[<64;5;5M"), false},
			{"wheel down with Shift", typing("\x1b[<69;5;5M"), false},
			{"wheel", Request{Action: "input", Data: "\x1b[<65;5;5M", Source: "wheel"}, false},
			{"focus", typing("\x1b[I"), false},
			{"blur", typing("\x1b[O"), false},
			{"device attributes", typing("\x1b[?1;2c"), false},
			{"colour answer", typing("\x1b]10;rgb:ffff/ffff/ffff\x1b\\"), false},
		} {
			lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
			lab.print("\x1b[?1003h\x1b[?1006h\x1b[?1004h")
			lab.apply(a, test.r)
			lab.print(osc52("picked"))
			want := ""
			if test.use {
				want = "picked"
			}
			lab.wantCopy(a, want, test.name)
		}
	})
	t.Run("[TC-PDTERM-246] a report the program did not ask for is not use", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
		lab.apply(a, typing("\x1b[<0;5;5M"))
		lab.print(osc52("picked"))
		lab.wantCopy(a, "", "no mouse mode")
	})
	t.Run("[TC-PDTERM-247] without recent input nobody receives it, then or later", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
		lab.print(osc52("nobody typed"))
		lab.wantCopy(a, "", "no input at all")
		lab.apply(a, typing("x"))
		lab.wantCopy(a, "", "typed after the copy")
		lab.clock.advance(5*time.Second + time.Millisecond)
		lab.print(osc52("too late"))
		lab.wantCopy(a, "", "just past five seconds")
		lab.apply(a, typing("y"))
		lab.wantCopy(a, "", "typed after the copy")
		a.Close()
		lab.print(osc52("the typist left"))
		lab.wantCopy(a, "", "left")
		b := lab.attach(80, 24)
		lab.wantCopy(b, "", "came after the copy")
	})
	t.Run("[TC-PDTERM-248] after automated input or a passive viewer's nobody receives it", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
		tool := lab.attach(20, 5, passive)
		lab.apply(a, typing("x"))
		lab.apply(tool, typing("typed by a tool"))
		lab.print(osc52("the tool's"))
		lab.wantCopy(tool, "", "passive")
		lab.wantCopy(a, "", "the person before the tool")
		lab.apply(a, typing("x"))
		activity := lab.activity()
		if _, err := lab.e.Send(lab.id, "\r", &SendGuard{Pgid: 77, InputSeq: activity.InputSeq}); err != nil {
			t.Fatal(err)
		}
		lab.print(osc52("the automation's"))
		lab.wantCopy(a, "", "the person before the automation")
		lab.apply(a, typing("x"))
		lab.print(osc52("the person's"))
		lab.wantCopy(a, "the person's", "typing again")
	})
	t.Run("[TC-PDTERM-249] a request to read the clipboard is answered to nobody", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
		lab.apply(a, typing("x"))
		lab.print(osc52("secret"))
		written := lab.written()
		<-written // the x
		for _, selection := range []string{"c", "", "p", "cps"} {
			lab.print("\x1b]52;" + selection + ";?\a\x1b]52;" + selection + ";?\x1b\\")
		}
		// What the program does get an answer to proves the channel is read.
		lab.print("\x1b[6n")
		select {
		case answer := <-written:
			if !strings.HasSuffix(answer, "R") || strings.Contains(answer, "]") {
				t.Fatalf("the program received %q", answer)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no cursor report")
		}
		lab.wantCopy(a, "secret", "the copy before the requests")
		lab.wantCopy(a, "", "the requests")
	})
	t.Run("[TC-PDTERM-253] screens drawn meanwhile do not push a copy out, and the newest copy wins", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
		lab.apply(a, typing("x"))
		lab.print(osc52("old"))
		lab.print(osc52("new"))
		for range 20 {
			lab.print("more output\r\n")
			lab.apply(a, Request{Action: "refresh"})
		}
		lab.wantCopy(a, "new", "after twenty screens")
		lab.wantCopy(a, "", "one copy only")
	})
}

func TestClipboardBeforeExit(t *testing.T) {
	t.Run("[TC-PDTERM-253] a program's last copy goes before its exit, which ends the connection", func(t *testing.T) {
		lab, a := newOwnerLab(t, Request{Cols: 80, Rows: 24})
		lab.apply(a, typing("x"))
		// Both wait at once. A receive that took either would lose the copy every other time.
		for round := range 64 {
			lab.print(osc52("last"))
			lab.e.mu.Lock()
			a.offer(Reply{Type: "exit"})
			lab.e.mu.Unlock()
			var types []string
			a.replies(nil, func(reply Reply) bool { types = append(types, reply.Type); return true })
			if strings.Join(types, " ") != ReplyClipboard+" exit" {
				t.Fatalf("round %d: sent %v", round, types)
			}
		}
	})
}

// A copy travels the helper's own connection next to the screens, also when the
// program ends right after it.
func TestClipboardOverIPC(t *testing.T) {
	p := &screenProcess{output: make(chan []byte, 64), exit: make(chan *int, 1), written: make(chan string, 64)}
	root := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan struct{})
	go func() {
		defer close(served)
		_ = Serve(ctx, root, "test", func(int, int, string) (Process, error) { return p, nil })
	}()
	defer func() { cancel(); <-served }()
	client := &Client{Root: root}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		if _, err := client.Request(ctx, Request{Action: "ping"}); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("engine unavailable")
		}
	}
	attachment, err := client.Attach(ctx, Request{Action: "create", Name: "copy", Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	defer attachment.Close()
	if err := attachment.Send(typing("x")); err != nil {
		t.Fatal(err)
	}
	if got := <-p.written; got != "x" {
		t.Fatalf("the program received %q", got)
	}
	t.Run("[TC-PDTERM-253] a copy made right before the program exits still arrives", func(t *testing.T) {
		largest := strings.Repeat("x", MaxClipboardBytes)
		p.output <- []byte(osc52(largest) + "bye\r\n")
		p.Kill()
		copies := 0
		for reply := range attachment.Replies() {
			if reply.Type == ReplyClipboard {
				copies++
				if reply.Clipboard != largest {
					t.Fatalf("%d bytes arrived", len(reply.Clipboard))
				}
			}
			if reply.Type == "error" {
				t.Fatal(reply.Error)
			}
		}
		if copies != 1 {
			t.Fatalf("%d copies arrived", copies)
		}
	})
	t.Run("[TC-PDTERM-255] the helper leaves no trace of it on disk", func(t *testing.T) {
		err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
			if err != nil || !entry.Type().IsRegular() {
				return err
			}
			content, err := os.ReadFile(path)
			if err != nil {
				return nil // a lock file another process holds
			}
			if strings.Contains(string(content), "xxxxxxxx") {
				t.Errorf("%s holds the copied text", entry.Name())
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	})
}

func TestClipboardRaisesNoNotice(t *testing.T) {
	t.Run("[TC-PDTERM-255] a copy is no notification", func(t *testing.T) {
		e, view, _, print := noticeSession(t)
		if err := view.Apply(typing("x")); err != nil {
			t.Fatal(err)
		}
		print(osc52("copied") + "\x1b]9;a real one\a")
		if notices := waitNotices(t, e, 0, 1); len(notices) != 1 || notices[0].Body != "a real one" {
			t.Fatalf("notices %+v", notices)
		}
	})
}
