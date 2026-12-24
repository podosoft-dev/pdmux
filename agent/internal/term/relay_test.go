package term

import (
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
)

// relaying is an outputRelay between a reader and a consumer that the test plays itself.
type relaying struct {
	raw, output chan []byte
	ended, done chan struct{}
	mu          sync.Mutex
	lines       []string
}

func relay(quiet, limit time.Duration, consoleClosed bool) *relaying {
	return relayInto(make(chan []byte, outputQueueDepth), quiet, limit, consoleClosed)
}

func relayInto(output chan []byte, quiet, limit time.Duration, consoleClosed bool) *relaying {
	r := &relaying{raw: make(chan []byte), output: output, ended: make(chan struct{}), done: make(chan struct{})}
	logger := log.New(log.Options{Sink: func(line string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.lines = append(r.lines, line)
	}})
	go func() {
		defer close(r.done)
		outputRelay{quiet: quiet, limit: limit, consoleClosed: func() bool { return consoleClosed }, logger: logger}.run(r.raw, r.output, r.ended)
	}()
	return r
}

// read is the reader bringing one chunk; a relay that does not take it fails the test.
func (r *relaying) read(t *testing.T, chunk string) {
	t.Helper()
	select {
	case r.raw <- []byte(chunk):
	case <-time.After(10 * time.Second):
		t.Fatalf("the reader is blocked on %q", chunk)
	}
}

// next is what the consumer gets, and false once the output has ended.
func (r *relaying) next(t *testing.T) (string, bool) {
	t.Helper()
	select {
	case chunk, ok := <-r.output:
		return string(chunk), ok
	case <-time.After(10 * time.Second):
		t.Fatal("no output and no end of it")
		return "", false
	}
}

// rest is everything the consumer gets until the output ends.
func (r *relaying) rest(t *testing.T) []string {
	t.Helper()
	var got []string
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); {
		chunk, ok := r.next(t)
		if !ok {
			<-r.done
			return got
		}
		got = append(got, chunk)
	}
	t.Fatalf("the output does not end, %d chunks so far", len(got))
	return nil
}

func (r *relaying) logged() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.lines)
}

func TestOutputRelay(t *testing.T) {
	t.Run("[TC-PDTERM-309] an ended program's output ends although its reader does not", func(t *testing.T) {
		r := relay(100*time.Millisecond, time.Minute, false)
		r.read(t, "first")
		r.read(t, "last")
		close(r.ended)
		if got := r.rest(t); !slices.Equal(got, []string{"first", "last"}) {
			t.Fatalf("output: %q", got)
		}
		silent := relay(100*time.Millisecond, time.Minute, false)
		close(silent.ended)
		if got := silent.rest(t); len(got) != 0 {
			t.Fatalf("output of a silent program: %q", got)
		}
	})
	t.Run("[TC-PDTERM-310] a running program may be quiet for longer than that", func(t *testing.T) {
		r := relay(50*time.Millisecond, 100*time.Millisecond, false)
		r.read(t, "before")
		if chunk, ok := r.next(t); !ok || chunk != "before" {
			t.Fatalf("output: %q %v", chunk, ok)
		}
		time.Sleep(300 * time.Millisecond)
		r.read(t, "after")
		if chunk, ok := r.next(t); !ok || chunk != "after" {
			t.Fatalf("output after a silence: %q %v", chunk, ok)
		}
		close(r.raw)
		r.rest(t)
	})
	t.Run("[TC-PDTERM-311] what an ended program's output still brings is all passed on", func(t *testing.T) {
		// Together the gaps are longer than the quiet time, each one is shorter.
		r := relay(time.Second, time.Minute, false)
		close(r.ended)
		var want []string
		for i := range 8 {
			time.Sleep(200 * time.Millisecond)
			want = append(want, string(rune('a'+i)))
			r.read(t, want[i])
		}
		close(r.raw)
		if got := r.rest(t); !slices.Equal(got, want) {
			t.Fatalf("output: %q", got)
		}
	})
	t.Run("[TC-PDTERM-311] a reader that ends is not waited for any longer", func(t *testing.T) {
		r := relay(time.Minute, time.Minute, false)
		close(r.ended)
		r.read(t, "last")
		close(r.raw)
		if got := r.rest(t); !slices.Equal(got, []string{"last"}) {
			t.Fatalf("output: %q", got)
		}
	})
	t.Run("[TC-PDTERM-312] the time a consumer takes does not count", func(t *testing.T) {
		// No room to hand a chunk over before the consumer asks for it.
		r := relayInto(make(chan []byte), 300*time.Millisecond, 500*time.Millisecond, false)
		close(r.ended)
		want := []string{"one", "two", "three"}
		taken := make(chan struct{}, len(want))
		go func() {
			// Each next chunk, and the end, come a moment after the last was taken.
			for i, chunk := range want {
				if i > 0 {
					<-taken
					time.Sleep(50 * time.Millisecond)
				}
				r.raw <- []byte(chunk)
			}
			<-taken
			time.Sleep(50 * time.Millisecond)
			close(r.raw)
		}()
		// Longer than the quiet time and the limit for every single chunk.
		var got []string
		for range want {
			time.Sleep(700 * time.Millisecond)
			chunk, _ := r.next(t)
			got = append(got, chunk)
			taken <- struct{}{}
		}
		got = append(got, r.rest(t)...)
		if !slices.Equal(got, want) {
			t.Fatalf("output: %q", got)
		}
	})
	t.Run("[TC-PDTERM-313] an ended program's output that never stops is ended too", func(t *testing.T) {
		const limit = 500 * time.Millisecond
		r := relay(time.Minute, limit, false)
		stop := make(chan struct{})
		t.Cleanup(func() { close(stop) })
		go func() {
			for {
				select {
				case r.raw <- []byte("more"):
				case <-stop:
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
		}()
		started := time.Now()
		close(r.ended)
		if got := r.rest(t); len(got) == 0 {
			t.Fatal("nothing of the output was passed on")
		}
		if took := time.Since(started); took < limit {
			t.Fatalf("ended after %v, before the limit", took)
		}
	})
	t.Run("[TC-PDTERM-314] what a reader brings after it was given up on is dropped", func(t *testing.T) {
		r := relay(50*time.Millisecond, time.Minute, false)
		close(r.ended)
		if got := r.rest(t); len(got) != 0 {
			t.Fatalf("output: %q", got)
		}
		// More than any queue holds: none of it may block the reader.
		for range outputQueueDepth * 2 {
			r.read(t, "late")
		}
		close(r.raw)
		if chunk, ok := <-r.output; ok {
			t.Fatalf("output after its end: %q", chunk)
		}
	})
	t.Run("[TC-PDTERM-315] giving up on a reader is logged with the state of the console", func(t *testing.T) {
		for _, closed := range []bool{false, true} {
			r := relay(50*time.Millisecond, time.Minute, closed)
			close(r.ended)
			r.rest(t)
			want := "consoleClosed=" + strconv.FormatBool(closed)
			if lines := r.logged(); len(lines) != 1 || !strings.Contains(lines[0], want) {
				t.Fatalf("logged: %q, want %s", lines, want)
			}
		}
	})
	t.Run("[TC-PDTERM-315] an output that ends by itself is not logged", func(t *testing.T) {
		r := relay(time.Minute, time.Minute, false)
		r.read(t, "last")
		close(r.ended)
		close(r.raw)
		r.rest(t)
		if lines := r.logged(); len(lines) != 0 {
			t.Fatalf("logged: %q", lines)
		}
	})
}
