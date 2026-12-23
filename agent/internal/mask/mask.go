// Package mask hides known values in a stream of text.
//
// ⚠ EXACTLY THE VALUES AND NOTHING ELSE. A value that a program prints in another form
// (base64, one line of it, in colours) is not found, and no other byte is changed.
package mask

import (
	"cmp"
	"io"
	"slices"
	"sync"
	"time"
)

// Shown is what stands where a value was.
const Shown = "***"

// span is a part of the stream, by its offsets.
type span struct{ from, to int64 }

// value is one value and how much of its start the stream ends with.
type value struct {
	text []byte
	// back is, for each length that matched, the longest shorter one that still does
	// (Knuth, Morris and Pratt), so no byte is looked at again.
	back    []int
	matched int
}

// masker finds the values, also one that comes in pieces, and gives the text back as soon as
// it is certain that it is none.
type masker struct {
	values []value
	starts [256]bool // the first byte of any value
	// held is the stream from out to at: what was not given back yet.
	held []byte
	out  int64
	at   int64
	// found are the values that end in held, as they came.
	found []span
	// hidden is where the last Shown ends. A value that begins before it is a part of the
	// same one: two that overlap are shown once.
	hidden int64
}

func newMasker(values []string) *masker {
	m := &masker{}
	values = slices.Clone(values)
	slices.Sort(values)
	for _, text := range slices.Compact(values) {
		if text == "" {
			continue
		}
		one := value{text: []byte(text), back: make([]int, len(text)+1)}
		for i, n := 1, 0; i < len(text); i++ {
			for n > 0 && text[i] != text[n] {
				n = one.back[n]
			}
			if text[i] == text[n] {
				n++
			}
			one.back[i+1] = n
		}
		m.starts[text[0]] = true
		m.values = append(m.values, one)
	}
	return m
}

// write takes the next piece and gives back what is certain.
func (m *masker) write(p []byte) []byte {
	if len(m.values) == 0 {
		return p
	}
	m.held = append(m.held, p...)
	open := m.open()
	for _, b := range p {
		m.at++
		if !open && !m.starts[b] {
			continue
		}
		open = false
		for i := range m.values {
			one := &m.values[i]
			n := one.matched
			for n > 0 && one.text[n] != b {
				n = one.back[n]
			}
			if one.text[n] == b {
				n++
			}
			if n == len(one.text) {
				m.found = append(m.found, span{m.at - int64(n), m.at})
				n = one.back[n]
			}
			one.matched = n
			open = open || n > 0
		}
	}
	return m.give(m.at - int64(m.longest()))
}

func (m *masker) open() bool { return m.longest() > 0 }

// longest is how much of the stream's end may be the start of a value.
func (m *masker) longest() (most int) {
	for i := range m.values {
		most = max(most, m.values[i].matched)
	}
	return most
}

// give gives back the stream up to an offset before which no value can begin any more.
func (m *masker) give(until int64) (text []byte) {
	slices.SortFunc(m.found, func(a, b span) int { return cmp.Compare(a.from, b.from) })
	done := 0
	for _, one := range m.found {
		if one.from > until {
			break
		}
		done++
		text = append(text, m.take(one.from)...)
		if one.from >= m.hidden {
			text = append(text, Shown...)
		}
		m.hidden = max(m.hidden, one.to)
		m.take(one.to)
	}
	m.found = slices.Delete(m.found, 0, done)
	return append(text, m.take(until)...)
}

// take moves out forward and returns what it passed.
func (m *masker) take(until int64) []byte {
	if until <= m.out {
		return nil
	}
	passed := m.held[:until-m.out]
	m.held, m.out = m.held[until-m.out:], until
	return passed
}

// pause gives back the text that waits when nothing follows for a while: a prompt that ends
// like the start of a value must not wait for the answer to it. ⚠ ONLY WHERE LITTLE OF A VALUE
// COULD BE SHOWN SO: a program that writes in blocks can stop in the middle of one. A longer
// start waits until the next text or the end tells what it is.
func (m *masker) pause() []byte {
	for i := range m.values {
		length, matched := len(m.values[i].text), m.values[i].matched
		if matched > min(max(7, length/4), length/2) {
			return nil
		}
	}
	return m.give(m.at)
}

// end gives back what is left: no more follows.
func (m *masker) end() []byte { return m.give(m.at) }

// Writer hides values on their way to another writer. ⚠ IT TAKES EVERYTHING AND NEVER FAILS:
// what the other says is not passed on.
type Writer struct {
	out   io.Writer
	pause time.Duration

	mu     sync.Mutex
	masker *masker
	last   time.Time
	timer  *time.Timer
	ended  bool
}

// Pause is how long a stream is quiet before the start of what may be a value is given on.
const Pause = 500 * time.Millisecond

// NewWriter hides the values. With pause 0 text can wait until End; otherwise for so long,
// where little of a value would be shown.
func NewWriter(out io.Writer, values []string, pause time.Duration) *Writer {
	return &Writer{out: out, pause: pause, masker: newMasker(values)}
}

func (w *Writer) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.pass(w.masker.write(p))
	if w.pause > 0 && len(w.masker.held) > 0 {
		w.last = time.Now()
		if w.timer == nil {
			w.timer = time.AfterFunc(w.pause, w.quiet)
		}
	}
	return len(p), nil
}

func (w *Writer) quiet() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.timer = nil
	if w.ended {
		return
	}
	if left := w.pause - time.Since(w.last); left > 0 {
		w.timer = time.AfterFunc(left, w.quiet)
		return
	}
	w.pass(w.masker.pause())
}

// End gives on what is left. Nothing is written after it.
func (w *Writer) End() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.ended = true
	if w.timer != nil {
		w.timer.Stop()
	}
	w.pass(w.masker.end())
}

func (w *Writer) pass(text []byte) {
	if len(text) > 0 {
		_, _ = w.out.Write(text)
	}
}
