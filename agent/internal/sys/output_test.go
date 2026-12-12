package sys

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestOutputBuffers(t *testing.T) {
	t.Run("[TC-PDMCP-111] a stream that fits comes back whole, with nothing cut", func(t *testing.T) {
		b := &headTailBuffer{Limit: 1000}
		for i := 0; i < 10; i++ {
			_, _ = b.Write(bytes.Repeat([]byte{'a' + byte(i)}, 100))
		}
		text, cut := b.Text()
		if cut != 0 || len(text) != 1000 || strings.Contains(text, "cut") {
			t.Fatalf("cut = %d, len = %d, want the whole 1000 bytes", cut, len(text))
		}
	})

	t.Run("[TC-PDMCP-111] a longer stream keeps both ends within the limit and counts the middle", func(t *testing.T) {
		b := &headTailBuffer{Limit: 1000}
		var all bytes.Buffer
		for i := 0; i < 5000; i++ {
			line := []byte(strings.Repeat("x", i%7) + "\n")
			all.Write(line)
			_, _ = b.Write(line)
		}
		_, _ = b.Write([]byte("THE END\n"))
		all.WriteString("THE END\n")
		text, cut := b.Text()
		if len(text) > 1000 {
			t.Fatalf("len = %d, want at most the limit", len(text))
		}
		if !strings.HasPrefix(all.String(), text[:b.headSize()]) || !strings.HasSuffix(text, "THE END\n") {
			t.Fatalf("text does not keep the start and the end")
		}
		kept := len(text) - len(strings.SplitN(strings.SplitN(text, "\n… ", 2)[1], " …\n", 2)[0]) - len("\n…  …\n")
		if cut <= 0 || int64(kept)+cut != int64(all.Len()) {
			t.Fatalf("cut = %d with %d bytes kept, want the two to add up to %d", cut, kept, all.Len())
		}
	})

	t.Run("[TC-PDMCP-111] a cut inside a character leaves text, not pieces of one", func(t *testing.T) {
		b := &headTailBuffer{Limit: 300}
		_, _ = b.Write([]byte(strings.Repeat("\u20ac", 400))) // three bytes each, like most CJK text
		text, cut := b.Text()
		if cut == 0 || !utf8.ValidString(text) {
			t.Fatalf("cut = %d, valid = %v, want a cut that is still UTF-8", cut, utf8.ValidString(text))
		}
	})

	t.Run("[TC-PDMCP-111] the capped buffer counts what it drops", func(t *testing.T) {
		c := &cappedBuffer{Limit: 10}
		_, _ = c.Write([]byte("0123456789abcdef"))
		_, _ = c.Write([]byte("ghij"))
		if text, cut := c.Text(); text != "0123456789" || cut != 10 {
			t.Fatalf("text, cut = %q, %d; want the first 10 bytes and 10 cut", text, cut)
		}
	})

	t.Run("[TC-PDMCP-111] Run keeps the end only when asked", func(t *testing.T) {
		script := "i=0; while [ $i -lt 2000 ]; do echo line $i; i=$((i+1)); done; echo DONE"
		tail := Run(context.Background(), "sh", []string{"-c", script}, Options{TimeoutMs: 10_000, MaxOutput: 1000, KeepTail: true})
		if !strings.HasSuffix(tail.Stdout, "line 1999\nDONE\n") || tail.StdoutCut == 0 || len(tail.Stdout) > 1000 {
			t.Fatalf("KeepTail: cut = %d, len = %d, end %q", tail.StdoutCut, len(tail.Stdout), tail.Stdout[max(0, len(tail.Stdout)-30):])
		}
		head := Run(context.Background(), "sh", []string{"-c", script}, Options{TimeoutMs: 10_000, MaxOutput: 1000})
		if len(head.Stdout) != 1000 || !strings.HasPrefix(head.Stdout, "line 0\n") || head.StdoutCut == 0 || strings.Contains(head.Stdout, "DONE") {
			t.Fatalf("default: cut = %d, len = %d; want the first 1000 bytes, as git log and diff callers expect", head.StdoutCut, len(head.Stdout))
		}
	})
}
