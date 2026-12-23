package mask

import (
	"bytes"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// through sends the pieces through a masker and returns all that came out.
func through(values []string, pieces ...string) string {
	var out bytes.Buffer
	w := NewWriter(&out, values, 0)
	for _, piece := range pieces {
		_, _ = w.Write([]byte(piece))
	}
	w.End()
	return out.String()
}

// marked is the plain way: mark every byte of every value, then show each marked run that
// begins as a value of its own once.
func marked(text string, values []string) string {
	type part struct{ from, to int }
	var parts []part
	for _, value := range values {
		for at := 0; at+len(value) <= len(text); at++ {
			if text[at:at+len(value)] == value {
				parts = append(parts, part{at, at + len(value)})
			}
		}
	}
	slices.SortFunc(parts, func(a, b part) int { return a.from - b.from })
	out, at := "", 0
	for _, one := range parts {
		if one.from >= at {
			out += text[at:one.from] + Shown
		}
		at = max(at, one.to)
	}
	return out + text[at:]
}

func TestMasked(t *testing.T) {
	t.Run("[TC-PDAGENT-564] a value is found wherever it is cut, and nothing else changes", func(t *testing.T) {
		values := []string{"s3cret-🙂-é世-value", "line one\nline two\n  three"}
		text := "before s3cret-🙂-é世-valu s3cret-🙂-é世-value after 🙂\nline one\nline two\nline one\nline two\n  three!\r\n\x00\xff"
		want := "before s3cret-🙂-é世-valu *** after 🙂\nline one\nline two\n***!\r\n\x00\xff"
		if got := through(values, text); got != want {
			t.Fatalf("whole: %q", got)
		}
		for cut := range len(text) {
			if got := through(values, text[:cut], text[cut:]); got != want {
				t.Fatalf("cut at %d: %q", cut, got)
			}
		}
		if got := through(values, strings.Split(text, "")...); got != want {
			t.Errorf("by character: %q", got)
		}
	})

	t.Run("[TC-PDAGENT-564] values in, over and after each other are hidden whole", func(t *testing.T) {
		values := []string{"middle-part", "a-middle-part-z", "part-z-and-on", "a-middle"}
		for text, want := range map[string]string{
			"[a-middle-part-z]":          "[***]",
			"[a-middle-part-y]":          "[***-y]",
			"[a-middle-part-z-and-on]":   "[***]",
			"[xmiddle-party]":            "[x***y]",
			"[part-z-and-on]":            "[***]",
			"middle-partmiddle-part":     "******",
			"[a-middle-par] a-middle-pa": "[***-par] ***-pa",
		} {
			if got := through(values, text); got != want {
				t.Errorf("%q became %q, want %q", text, got, want)
			}
			if got := through(values, strings.Split(text, "")...); got != want {
				t.Errorf("%q by character became %q, want %q", text, got, want)
			}
		}
	})

	t.Run("[TC-PDAGENT-564] any text in any pieces is what the plain way gives", func(t *testing.T) {
		random := rand.New(rand.NewPCG(1, 2))
		word := func(n int) string {
			text := make([]byte, n)
			for i := range text {
				text[i] = "ab"[random.IntN(2)]
			}
			return string(text)
		}
		hidden := 0
		for round := range 20000 {
			values := []string{word(1 + random.IntN(6)), word(3 + random.IntN(6)), word(2 + random.IntN(8))}
			text := word(random.IntN(60))
			var pieces []string
			for rest := text; rest != ""; {
				n := 1 + random.IntN(len(rest))
				pieces, rest = append(pieces, rest[:n]), rest[n:]
			}
			want := marked(text, values)
			if got := through(values, pieces...); got != want {
				t.Fatalf("round %d: %q in %q became %q, want %q", round, values, pieces, got, want)
			}
			if want != text {
				hidden++
			}
		}
		if hidden < 1000 {
			t.Errorf("only %d texts had a value", hidden)
		}
	})

	t.Run("[TC-PDAGENT-564] a text that never ends a value is not kept without bound", func(t *testing.T) {
		m := newMasker([]string{strings.Repeat("a", 100)})
		for range 1000 {
			m.write(bytes.Repeat([]byte("a"), 1000))
			if len(m.held) > 100 || len(m.found) > 0 {
				t.Fatalf("it keeps %d bytes and %d places", len(m.held), len(m.found))
			}
		}
	})
}

// seen is a writer to look at while another goroutine writes.
type seen struct {
	mu   sync.Mutex
	text bytes.Buffer
}

func (s *seen) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.text.Write(p)
}

func (s *seen) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.text.String()
}

func TestPausedOutput(t *testing.T) {
	const pause = 40 * time.Millisecond
	secret := "ghp_0123456789abcdefghijklmnopqrstuv" // 36: up to 9 characters may be shown
	until := func(t *testing.T, out *seen, want string) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); out.String() != want; time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("it shows %q, want %q", out.String(), want)
			}
		}
	}

	t.Run("[TC-PDAGENT-564] a prompt that ends like a value begins is shown when nothing follows", func(t *testing.T) {
		out := &seen{}
		w := NewWriter(out, []string{secret}, pause)
		fmt.Fprint(w, "Continue? g")
		if got := out.String(); got != "Continue? " {
			t.Errorf("at once: %q", got)
		}
		until(t, out, "Continue? g")
		// The value may still come: what is left of it is hidden.
		fmt.Fprint(w, secret[1:4])
		until(t, out, "Continue? ghp_")
		fmt.Fprint(w, secret[4:]+"\n")
		until(t, out, "Continue? ghp_***\n")
		w.End()
		until(t, out, "Continue? ghp_***\n")
	})

	t.Run("[TC-PDAGENT-564] more than a small part of a value waits, and the end gives on what was none", func(t *testing.T) {
		out := &seen{}
		w := NewWriter(out, []string{secret}, pause)
		fmt.Fprint(w, "x "+secret[:20])
		time.Sleep(4 * pause)
		if got := out.String(); got != "x " {
			t.Errorf("half of the value was shown: %q", got)
		}
		w.End()
		until(t, out, "x "+secret[:20])
	})

	t.Run("[TC-PDAGENT-564] text that keeps coming is not a pause", func(t *testing.T) {
		out := &seen{}
		w := NewWriter(out, []string{secret}, 400*time.Millisecond)
		for i := range 8 {
			fmt.Fprint(w, secret[i:i+1])
			time.Sleep(80 * time.Millisecond)
		}
		fmt.Fprint(w, secret[8:])
		w.End()
		until(t, out, "***")
	})
}
