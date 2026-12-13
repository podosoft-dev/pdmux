package session

import (
	"context"
	"encoding/base64"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// feedFilter runs input through a filter in chunks of size bytes and returns
// what reaches the emulator and the notifications it completed.
func feedFilter(input string, size int) (string, []capturedOSC) {
	var filter windowTitleFilter
	var output []byte
	var captured []capturedOSC
	for at := 0; at < len(input); at += size {
		output = append(output, filter.filter([]byte(input[at:min(at+size, len(input))]))...)
		captured = append(captured, filter.take()...)
	}
	return string(output), captured
}

func TestNoticeCapture(t *testing.T) {
	t.Run("[TC-PDAGENT-150] notification sequences are taken out of the output whole, at every chunk boundary", func(t *testing.T) {
		korean := "\ube4c\ub4dc \uc644\ub8cc \U0001F389" // Hangul and an emoji; one Hangul syllable ends in the byte 0x9c
		for _, test := range []struct {
			name, input, screen string
			command             int
			payload             string
		}{
			{"osc 9 with BEL", "a\x1b]9;Build finished\ab", "ab", 9, "Build finished"},
			{"osc 9 with ST", "a\x1b]9;Build finished\x1b\\b", "ab", 9, "Build finished"},
			{"osc 9 Korean", "a\x1b]9;" + korean + "\ab", "ab", 9, korean},
			{"osc 9 C1", "a\x9d9;done\x9cb", "ab", 9, "done"},
			{"osc 777", "a\x1b]777;notify;Title;Body;with;semicolons\x1b\\b", "ab", 777, "notify;Title;Body;with;semicolons"},
			{"osc 99", "a\x1b]99;i=1:d=0;Hello\x1b\\b", "ab", 99, "i=1:d=0;Hello"},
		} {
			for size := 1; size <= len(test.input); size++ {
				screen, captured := feedFilter(test.input, size)
				if screen != test.screen {
					t.Fatalf("%s, chunk %d: screen %q, want %q", test.name, size, screen, test.screen)
				}
				if len(captured) != 1 || captured[0].command != test.command || string(captured[0].payload) != test.payload {
					t.Fatalf("%s, chunk %d: captured %+v", test.name, size, captured)
				}
			}
		}
	})
	t.Run("[TC-PDAGENT-150] cancelled, unterminated and oversized sequences raise nothing", func(t *testing.T) {
		for _, test := range []struct{ name, input, screen string }{
			{"cancel", "a\x1b]9;half\x18b", "ab"},
			{"substitute", "a\x1b]9;half\x1ab", "ab"},
			{"escape", "a\x1b]9;half\x1b[31mb", "a\x1b[31mb"},
			{"restarted", "a\x1b]9;old\x1b]2;title\ab", "ab"},
			{"unterminated", "a\x1b]9;never ends", "a"},
			{"oversized", "a\x1b]9;" + strings.Repeat("x", maxCapturedOSC+1) + "\ab", "ab"},
		} {
			for _, size := range []int{1, 7, len(test.input)} {
				screen, captured := feedFilter(test.input, size)
				if screen != test.screen || len(captured) != 0 {
					t.Fatalf("%s, chunk %d: screen %q, captured %d", test.name, size, screen, len(captured))
				}
			}
		}
		var filter windowTitleFilter
		_ = filter.filter([]byte("\x1b]9;"))
		for range 64 {
			_ = filter.filter([]byte(strings.Repeat("x", 4096)))
		}
		if cap(filter.capture) > maxCapturedOSC*2 {
			t.Fatalf("an unterminated notification grew a %d byte buffer", cap(filter.capture))
		}
	})
	t.Run("[TC-PDAGENT-150] other OSC commands still reach the emulator", func(t *testing.T) {
		for _, input := range []string{"\x1b]8;;https://example.test\x1b\\x\x1b]8;;\x1b\\", "\x1b]11;?\a", "\x1b]90;not a notice\a", "\x1b]7;file:///tmp\a"} {
			screen, captured := feedFilter(input, 3)
			if screen != input || len(captured) != 0 {
				t.Fatalf("%q became %q with %d captured", input, screen, len(captured))
			}
		}
	})
}

func TestNoticeParsing(t *testing.T) {
	t.Run("[TC-PDAGENT-151] OSC 9 is a message unless it is a numbered ConEmu command", func(t *testing.T) {
		for payload, want := range map[string]bool{
			"Build finished": true,
			"4;1;50":         false,
			"4;0;":           false,
			"12;x":           false,
			"123;x":          true,
			"4":              true,
			"9:30 meeting":   true,
		} {
			text, ok := parseOSC9([]byte(payload))
			if ok != want || ok && (text.body != payload || text.source != NoticeOSC9) {
				t.Fatalf("%q: %+v %v, want %v", payload, text, ok, want)
			}
		}
	})
	t.Run("[TC-PDAGENT-151] OSC 777 is a notification only for notify", func(t *testing.T) {
		text, ok := parseOSC777([]byte("notify;Title;Body;more"))
		if !ok || text.title != "Title" || text.body != "Body;more" || text.source != NoticeOSC777 {
			t.Fatalf("notify: %+v %v", text, ok)
		}
		if text, ok := parseOSC777([]byte("notify;Only title")); !ok || text.title != "Only title" || text.body != "" {
			t.Fatalf("title only: %+v %v", text, ok)
		}
		for _, payload := range []string{"precmd", "preexec;ls", "notify", "Notify;a;b"} {
			if _, ok := parseOSC777([]byte(payload)); ok {
				t.Fatalf("%q raised a notification", payload)
			}
		}
	})
	t.Run("[TC-PDAGENT-151] OSC 99 joins titles and bodies, in chunks and base64", func(t *testing.T) {
		now := time.Unix(1_765_615_000, 0)
		var kitty kittyAssembler
		if text, ok := kitty.add([]byte(";Hello"), now); !ok || text.title != "Hello" || text.source != NoticeOSC99 {
			t.Fatalf("single: %+v %v", text, ok)
		}
		steps := []string{"i=7:d=0;Build ", "i=7:d=0;done", "i=7:p=body:d=0;", "i=7:p=body:e=1:d=0;" + base64.StdEncoding.EncodeToString([]byte("\ube4c\ub4dc ")), "i=7:p=body:e=1;" + base64.RawStdEncoding.EncodeToString([]byte("\uc644\ub8cc \U0001F389"))}
		for index, step := range steps {
			text, ok := kitty.add([]byte(step), now)
			if last := index == len(steps)-1; ok != last {
				t.Fatalf("step %d completed=%v", index, ok)
			} else if last && (text.title != "Build done" || text.body != "\ube4c\ub4dc \uc644\ub8cc \U0001F389") {
				t.Fatalf("joined: %+v", text)
			}
		}
		// Two notifications interleaved by id stay apart.
		kitty.add([]byte("i=a:d=0;A"), now)
		kitty.add([]byte("i=b:d=0;B"), now)
		if text, _ := kitty.add([]byte("i=a:p=body;a"), now); text.title != "A" || text.body != "a" {
			t.Fatalf("a: %+v", text)
		}
		if text, _ := kitty.add([]byte("i=b:p=body;b"), now); text.title != "B" || text.body != "b" {
			t.Fatalf("b: %+v", text)
		}
		// An icon chunk only ends its notification.
		kitty.add([]byte("i=c:d=0;With icon"), now)
		if text, ok := kitty.add([]byte("i=c:p=icon:e=1;AAAA"), now); !ok || text.title != "With icon" {
			t.Fatalf("icon end: %+v %v", text, ok)
		}
	})
	t.Run("[TC-PDAGENT-151] OSC 99 queries, close, bad base64 and oversized text raise nothing", func(t *testing.T) {
		now := time.Unix(1_765_615_000, 0)
		var kitty kittyAssembler
		for _, payload := range []string{"i=1:p=?;", "i=1:p=close;", "i=1:p=alive;", "no separator", "i=1:e=1;!!!not base64!!!", "i=" + strings.Repeat("x", 65) + ";long id"} {
			if text, ok := kitty.add([]byte(payload), now); ok {
				t.Fatalf("%q raised %+v", payload, text)
			}
		}
		chunk := strings.Repeat("x", 1024)
		for range 5 {
			kitty.add([]byte("i=big:d=0;"+chunk), now)
		}
		if _, ok := kitty.add([]byte("i=big;end"), now); ok {
			t.Fatal("an oversized notification was raised")
		}
	})
	t.Run("[TC-PDAGENT-151] unfinished OSC 99 notifications are bounded and expire", func(t *testing.T) {
		now := time.Unix(1_765_615_000, 0)
		var kitty kittyAssembler
		for index := range 10 {
			kitty.add([]byte("i="+string(rune('a'+index))+":d=0;x"), now)
		}
		if len(kitty.pending) != kittyPending || len(kitty.order) != kittyPending {
			t.Fatalf("%d pending", len(kitty.pending))
		}
		if _, ok := kitty.add([]byte("i=a;y"), now); !ok {
			// "a" was evicted, so this is a fresh one-chunk notification.
			t.Fatal("a completed notification after eviction was lost")
		}
		kitty.add([]byte("i=old:d=0;stale"), now)
		later := now.Add(kittyExpiry + time.Second)
		if text, ok := kitty.add([]byte("i=old;fresh"), later); !ok || text.title != "fresh" {
			t.Fatalf("an expired chunk joined a new notification: %+v", text)
		}
		if len(kitty.pending) != 0 {
			t.Fatalf("%d pending after expiry", len(kitty.pending))
		}
	})
	t.Run("[TC-PDAGENT-151] text is plain, valid and cut on a character boundary", func(t *testing.T) {
		for _, test := range []struct {
			name, input string
			max         int
			want        string
		}{
			{"controls", "a\x1b[31mb\x07c\x7fd\u0085e", 100, "a[31mbcde"},
			{"line breaks", " line one\r\nline\ttwo ", 100, "line one  line two"},
			{"invalid UTF-8", "ok\xff\xfeok", 100, "ok�ok"},
			{"Korean", strings.Repeat("\ud55c", 130), 120, strings.Repeat("\ud55c", 120)},
			{"emoji", strings.Repeat("\U0001F389", 130), 120, strings.Repeat("\U0001F389", 120)},
			{"joined emoji", "ab\U0001F468‍\U0001F469", 3, "ab\U0001F468"},
		} {
			got := CleanNoticeText(test.input, test.max)
			if got != test.want || !utf8.ValidString(got) || utf8.RuneCountInString(got) > test.max {
				t.Fatalf("%s: %q, want %q", test.name, got, test.want)
			}
		}
	})
}

func TestNoticeRate(t *testing.T) {
	t.Run("[TC-PDAGENT-152] one notice per two seconds and twenty per minute", func(t *testing.T) {
		start := time.Unix(1_765_615_000, 0)
		var limiter noticeLimiter
		if !limiter.allow(start) || limiter.allow(start.Add(time.Second)) || !limiter.allow(start.Add(2*time.Second)) {
			t.Fatal("the two second gap is not kept")
		}
		limiter = noticeLimiter{}
		accepted := 0
		for step := range 60 {
			if limiter.allow(start.Add(time.Duration(step) * 2 * time.Second)) {
				accepted++
			}
		}
		// Every two seconds for two minutes: twenty in the first minute, and the
		// second minute opens as the first one's notices age out.
		if accepted != 40 {
			t.Fatalf("%d accepted in two minutes", accepted)
		}
		limiter = noticeLimiter{}
		accepted = 0
		for step := range 30 {
			if limiter.allow(start.Add(time.Duration(step) * 2 * time.Second)) {
				accepted++
			}
		}
		if accepted != noticesPerMinute {
			t.Fatalf("%d accepted in one minute", accepted)
		}
	})
}

// noticeSession opens one session on a fake terminal and returns the engine, the
// view, the session and a way to make the program print.
func noticeSession(t *testing.T) (*Engine, *View, *running, func(string)) {
	t.Helper()
	p := &screenProcess{output: make(chan []byte, 64), exit: make(chan *int, 1), written: make(chan string, 64)}
	e := NewEngine(func(int, int, string) (Process, error) { return p, nil })
	t.Cleanup(e.Close)
	view, info, err := e.Open(Request{Action: "create", Name: "notices", Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(view.Close)
	e.mu.Lock()
	s := e.sessions[info.ID]
	e.mu.Unlock()
	return e, view, s, func(output string) { p.output <- []byte(output) }
}

func waitNotices(t *testing.T, e *Engine, after uint64, count int) []Notice {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		notices, _, _, _ := e.Notices(after)
		if len(notices) >= count {
			return notices
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d notices, want %d", len(notices), count)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestEngineNotices(t *testing.T) {
	t.Run("[TC-PDAGENT-153] each form becomes one notice, and the screen is what it was without them", func(t *testing.T) {
		e, view, s, print := noticeSession(t)
		print("one\x1b]9;Build finished\a two")
		first := waitNotices(t, e, 0, 1)
		if first[0].Source != NoticeOSC9 || first[0].Body != "Build finished" || first[0].Title != "" || first[0].Session != s.info.ID || first[0].Seq != 1 {
			t.Fatalf("osc 9: %+v", first[0])
		}
		// The rate allows one notice per two seconds; let each form through.
		e.mu.Lock()
		s.limiter = noticeLimiter{}
		e.mu.Unlock()
		print("\x1b]777;notify;Title;Body\x1b\\ three")
		second := waitNotices(t, e, 1, 1)
		if second[0].Source != NoticeOSC777 || second[0].Title != "Title" || second[0].Body != "Body" {
			t.Fatalf("osc 777: %+v", second[0])
		}
		e.mu.Lock()
		s.limiter = noticeLimiter{}
		e.mu.Unlock()
		print("\x1b]99;i=1:d=0;Done\x1b\\\x1b]99;i=1:p=body;All tests passed\x1b\\ four")
		third := waitNotices(t, e, 2, 1)
		if third[0].Source != NoticeOSC99 || third[0].Title != "Done" || third[0].Body != "All tests passed" {
			t.Fatalf("osc 99: %+v", third[0])
		}
		e.mu.Lock()
		s.limiter = noticeLimiter{}
		e.mu.Unlock()
		print("\a five")
		fourth := waitNotices(t, e, 3, 1)
		if fourth[0].Source != NoticeBell || fourth[0].Title != "" || fourth[0].Body != "" {
			t.Fatalf("bell: %+v", fourth[0])
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			e.mu.Lock()
			row := plainRow(s.vt, 0)
			e.mu.Unlock()
			if row == "one two three four five" {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("screen row %q", row)
			}
			time.Sleep(5 * time.Millisecond)
		}
		_ = view
	})
	t.Run("[TC-PDAGENT-153] a bell right after typing is the person's, and a bell ending a string is no bell", func(t *testing.T) {
		e, view, s, print := noticeSession(t)
		if err := view.Apply(Request{Action: "input", Data: "ls"}); err != nil {
			t.Fatal(err)
		}
		print("\x1b]2;title\a\x1b]8;;https://example.test\aLINK\x1b]8;;\a\a")
		deadline := time.Now().Add(500 * time.Millisecond)
		for time.Now().Before(deadline) {
			if notices, _, _, _ := e.Notices(0); len(notices) != 0 {
				t.Fatalf("raised %+v", notices)
			}
			time.Sleep(10 * time.Millisecond)
		}
		e.mu.Lock()
		now := time.Now()
		s.lastInput = now.Add(-bellAfterTyping + 100*time.Millisecond)
		e.bell(s, now)
		s.lastInput = now.Add(-bellAfterTyping)
		e.bell(s, now)
		e.mu.Unlock()
		if notices, _, _, _ := e.Notices(0); len(notices) != 1 || notices[0].Source != NoticeBell {
			t.Fatalf("after three seconds: %+v", notices)
		}
	})
	t.Run("[TC-PDAGENT-153] a flood is cut to the rate and counted", func(t *testing.T) {
		e, _, _, print := noticeSession(t)
		print(strings.Repeat("\x1b]9;spam\a\a", 50))
		waitNotices(t, e, 0, 1)
		deadline := time.Now().Add(5 * time.Second)
		for {
			notices, _, _, dropped := e.Notices(0)
			if dropped == 99 {
				if len(notices) != 1 {
					t.Fatalf("%d notices kept", len(notices))
				}
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("dropped %d", dropped)
			}
			time.Sleep(5 * time.Millisecond)
		}
	})
}

func TestNoticeRing(t *testing.T) {
	t.Run("[TC-PDAGENT-154] each session keeps its share, and readers page with their own cursor", func(t *testing.T) {
		ring := newNoticeRing()
		now := time.Now()
		for index := range 40 {
			ring.push(Notice{Session: "a", At: now.UnixMilli(), Source: NoticeBell, Body: string(rune('A' + index%26))})
		}
		ring.push(Notice{Session: "b", At: now.UnixMilli(), Source: NoticeBell})
		all, next := ring.after(0, now)
		if len(all) != noticesPerSession+1 || next != 41 || all[0].Seq != 25 || all[len(all)-1].Session != "b" {
			t.Fatalf("%d kept, next %d, first %d", len(all), next, all[0].Seq)
		}
		for range noticesTotal {
			ring.push(Notice{Session: "c", At: now.UnixMilli(), Source: NoticeBell})
		}
		if count := len(ring.notices); count > noticesTotal {
			t.Fatalf("ring holds %d", count)
		}
		// Two readers on the same ring see the same notices.
		ring = newNoticeRing()
		for range 3 {
			ring.push(Notice{Session: "a", At: now.UnixMilli(), Source: NoticeBell})
		}
		first, cursor := ring.after(0, now)
		second, _ := ring.after(0, now)
		if len(first) != 3 || len(second) != 3 || cursor != 3 {
			t.Fatalf("readers took from each other: %d %d", len(first), len(second))
		}
		if rest, _ := ring.after(cursor, now); len(rest) != 0 {
			t.Fatalf("a cursor saw %d again", len(rest))
		}
		// A reply is bounded; the cursor it returns continues where it stopped.
		ring = newNoticeRing()
		for index := range maxNoticesReply + 10 {
			ring.push(Notice{Session: string(rune('a' + index%16)), At: now.UnixMilli(), Source: NoticeBell})
		}
		page, cursor := ring.after(0, now)
		rest, _ := ring.after(cursor, now)
		if len(page) != maxNoticesReply || len(rest) != 10 || rest[0].Seq != page[len(page)-1].Seq+1 {
			t.Fatalf("pages %d and %d", len(page), len(rest))
		}
		// Old notices age out.
		if kept, _ := ring.after(0, now.Add(noticeKeep)); len(kept) != 0 {
			t.Fatalf("%d notices outlived the ring's keep", len(kept))
		}
	})
	t.Run("[TC-PDAGENT-154] a reader starts at now, keeps its cursor, and starts over with a new engine", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		root := t.TempDir()
		p := &screenProcess{output: make(chan []byte, 64), exit: make(chan *int, 1), written: make(chan string, 64)}
		finished := make(chan error, 1)
		go func() {
			finished <- Serve(ctx, root, "test", func(int, int, string) (Process, error) { return p, nil })
		}()
		client := &Client{Root: root}
		deadline := time.Now().Add(5 * time.Second)
		for {
			if _, err := client.Request(ctx, Request{Action: "ping"}); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("engine unavailable")
			}
			time.Sleep(time.Millisecond)
		}
		attachment, err := client.Attach(ctx, Request{Action: "create", Name: "reader", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer attachment.Close()
		p.output <- []byte("\x1b]9;before the reader\a")
		time.Sleep(200 * time.Millisecond)
		reader := NewNoticeReader(time.Now())
		other := NewNoticeReader(time.Now().Add(-time.Hour))
		if notices, _ := reader.Read(ctx, client); len(notices) != 0 {
			t.Fatalf("a fresh reader replayed %+v", notices)
		}
		time.Sleep(noticeGap)
		p.output <- []byte("\x1b]9;after\a")
		var got []Notice
		deadline = time.Now().Add(5 * time.Second)
		for len(got) == 0 && time.Now().Before(deadline) {
			got, _ = reader.Read(ctx, client)
			time.Sleep(10 * time.Millisecond)
		}
		if len(got) != 1 || got[0].Body != "after" {
			t.Fatalf("reader got %+v", got)
		}
		if again, _ := reader.Read(ctx, client); len(again) != 0 {
			t.Fatalf("read again %+v", again)
		}
		// Another reader with its own cursor still sees both.
		if both, _ := other.Read(ctx, client); len(both) != 2 {
			t.Fatalf("the second reader got %+v", both)
		}
		// Another engine in the same directory: the cursor is for the old one.
		reader.mu.Lock()
		reader.cursors[root].epoch = "another engine"
		reader.cursors[root].after = 1
		reader.since = 0
		reader.mu.Unlock()
		if restarted, _ := reader.Read(ctx, client); len(restarted) != 2 {
			t.Fatalf("after an engine change the reader got %+v", restarted)
		}
	})
}
