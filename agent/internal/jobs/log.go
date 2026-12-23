package jobs

import (
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/mask"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// segmentSize is how much of a stream one file holds. A stream keeps its first file and
// its last two: the first line of a program's output and its last both matter, and what
// a job may write to the disk is bounded at three of these for each stream.
const segmentSize = 256 << 10

// logWriter writes one stream of a job into files named by where they start in it.
//
// ⚠ IT NEVER GIVES THE COMMAND AN ERROR. A full disk loses a part of the log; an error
// would end the command's output, and with it often the command.
type logWriter struct {
	root   *os.Root
	stream string

	file   *os.File
	start  int64   // where file starts in the stream
	at     int64   // how much of the stream has come
	starts []int64 // the files there are, oldest first
}

func (w *logWriter) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) > 0 {
		if w.file == nil || w.at-w.start >= segmentSize {
			w.next()
		}
		chunk := p
		if room := segmentSize - (w.at - w.start); int64(len(chunk)) > room {
			chunk = chunk[:room]
		}
		if w.file != nil {
			if n, err := w.file.Write(chunk); err != nil {
				// What follows goes to a file of its own: the gap between them is what was lost.
				w.close()
				if n == 0 && w.at == w.start {
					// Nothing came into this one. Kept, it would count as one of the last two and
					// cost a file that holds something.
					_ = w.root.Remove(segmentName(w.stream, w.start))
					w.starts = w.starts[:len(w.starts)-1]
				}
			}
		}
		w.at += int64(len(chunk))
		p = p[len(chunk):]
	}
	return n, nil
}

// next begins a file at w.at, and drops what is neither of the first nor needed for the
// newest segmentSize of the stream: pieces a full disk cut short take more than two files.
// Without a file the stream goes on and is counted as lost.
func (w *logWriter) next() {
	w.close()
	w.start = w.at
	file, err := w.root.OpenFile(segmentName(w.stream, w.at), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, fileMode)
	if err != nil {
		return
	}
	w.file = file
	w.starts = append(w.starts, w.at)
	for len(w.starts) > 3 && w.at-w.starts[2] >= segmentSize {
		_ = w.root.Remove(segmentName(w.stream, w.starts[1]))
		w.starts = append(w.starts[:1], w.starts[2:]...)
	}
}

func (w *logWriter) close() {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}
}

// logStream is where one stream of a job goes: through what hides its secrets, to its files.
type logStream struct {
	*mask.Writer
	log *logWriter
}

func newLogStream(root *os.Root, stream string, hide []string) *logStream {
	log := &logWriter{root: root, stream: stream}
	return &logStream{mask.NewWriter(log, hide, mask.Pause), log}
}

// printed ends a stream and is how much of it was to be written: what it was after the
// hiding, as the files have it.
func printed(stream io.Writer) int64 {
	if one, ok := stream.(*logStream); ok {
		one.End()
		stream = one.log
	}
	return stream.(*logWriter).at
}

func segmentName(stream string, start int64) string {
	return stream + "." + strconv.FormatInt(start, 10)
}

// logView is what there is of a stream at one moment.
type logView struct {
	root   *os.Root
	stream string
	starts []int64 // in order
	total  int64   // how much of the stream has come, as far as the files tell
}

func viewLog(root *os.Root, stream string) logView {
	view := logView{root: root, stream: stream}
	folder, err := root.Open(".")
	if err != nil {
		return view
	}
	defer folder.Close()
	names, _ := folder.Readdirnames(-1)
	for _, name := range names {
		offset, isPiece := strings.CutPrefix(name, stream+".")
		start, err := strconv.ParseInt(offset, 10, 64)
		if !isPiece || err != nil || start < 0 {
			continue
		}
		view.starts = append(view.starts, start)
	}
	sort.Slice(view.starts, func(i, j int) bool { return view.starts[i] < view.starts[j] })
	if last := len(view.starts) - 1; last >= 0 {
		view.total = view.starts[last]
		if info, err := root.Stat(segmentName(stream, view.starts[last])); err == nil {
			view.total += info.Size()
		}
	}
	return view
}

// read gives the stream from offset on, at most n bytes, and where in the stream what it
// gives starts: past offset when a part of it is gone, and then only what follows the
// gap. Pieces from both sides of a gap must never read as one text.
func (v logView) read(offset int64, n int) (data []byte, at int64) {
	at, end := offset, offset+int64(n)
	for _, start := range v.starts {
		if start >= end {
			break
		}
		next := at + int64(len(data)) // where the piece wanted now begins
		from := max(next, start)
		piece := v.piece(start, from-start, end-from)
		if len(piece) == 0 {
			continue
		}
		if from > next {
			data, at = nil, from
		}
		data = append(data, piece...)
	}
	return data, at
}

// outputStart is how much of a long stream's start is sent, and outputMark what is set aside
// for a line that says how much is not. The rest of what a frame may carry is the end's: an
// AI CLI says how it was set up on its first line, some thousand characters, and everything
// it did on its last, the answer included.
const (
	outputStart = 16_000
	outputMark  = 64
)

// ends is the stream as a frame can carry it: the whole of it, or its start and its end with
// a line that says how much is missing between them. printed is how long the stream was, 0
// where nobody said; what the files lack at its end, as a full disk leaves them, is said in
// the same way. It returns how much is missing in all.
//
// ⚠ COUNTED AS THE CONTRACT COUNTS, in UTF-16 units and not in bytes: a result in Korean has
// three bytes to each.
func (v logView) ends(printed int64) (text string, missing int64) {
	mark := func(n int64) string {
		missing += n
		return sys.CutMark(n)
	}
	room, lost := protocol.ExecOutputMax, printed-v.total
	last := ""
	if lost > 0 {
		room -= outputMark
		last = mark(lost)
	}
	// No unit is more than three bytes.
	start := v.unbroken(3 * room)
	if int64(len(start)) == v.total && len(firstUnits(start, room)) == len(start) {
		return string(start) + last, missing
	}
	start = wholeEnd(firstUnits(start, outputStart))
	room -= outputStart + outputMark
	end, at := v.read(max(v.total-int64(3*room), 0), 3*room)
	skip := len(end) - len(lastUnits(end, room))
	skip += wholeStart(end[skip:])
	text = string(start) + mark(at+int64(skip)-int64(len(start))) + string(end[skip:]) + last
	return text, missing
}

// unbroken is up to n bytes from the start of the stream, to the first gap.
func (v logView) unbroken(n int) (data []byte) {
	for _, start := range v.starts {
		if start != int64(len(data)) || len(data) >= n {
			break
		}
		data = append(data, v.piece(start, 0, int64(n-len(data)))...)
	}
	return data
}

// unitsOf is how many UTF-16 units a character is.
func unitsOf(r rune) int {
	if r > 0xFFFF {
		return 2
	}
	return 1
}

// firstUnits is as much of the start of data as n units hold, lastUnits of its end.
func firstUnits(data []byte, n int) []byte {
	at := 0
	for at < len(data) {
		r, size := utf8.DecodeRune(data[at:])
		if n -= unitsOf(r); n < 0 {
			break
		}
		at += size
	}
	return data[:at]
}

func lastUnits(data []byte, n int) []byte {
	at := len(data)
	for at > 0 {
		r, size := utf8.DecodeLastRune(data[:at])
		if n -= unitsOf(r); n < 0 {
			break
		}
		at -= size
	}
	return data[at:]
}

// piece reads up to n bytes of one file; none when it was dropped meanwhile.
func (v logView) piece(start, skip, n int64) []byte {
	file, err := v.root.Open(segmentName(v.stream, start))
	if err != nil {
		return nil
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || skip >= info.Size() {
		return nil
	}
	data := make([]byte, min(n, info.Size()-skip))
	got, _ := file.ReadAt(data, skip)
	return data[:got]
}

// wholeEnd drops the pieces of a character data ends inside of: the rest of it comes with
// the next read.
func wholeEnd(data []byte) []byte {
	for i := 1; i < utf8.UTFMax && i <= len(data); i++ {
		if last := data[len(data)-i:]; utf8.RuneStart(last[0]) {
			if !utf8.FullRune(last) {
				return data[:len(data)-i]
			}
			break
		}
	}
	return data
}

// wholeStart says how many bytes at the start belong to a character that began before it.
func wholeStart(data []byte) int {
	skip := 0
	for skip < len(data) && skip < utf8.UTFMax-1 && !utf8.RuneStart(data[skip]) {
		skip++
	}
	return skip
}
