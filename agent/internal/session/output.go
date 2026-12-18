package session

import "strconv"

// The screen protocol has no application window title. Discard OSC 0/1/2 before
// VT parsing: the VT parser treats UTF-8 continuation byte 0x9c inside OSC text
// as ST, leaking the title's suffix into the screen and moving the cursor.
// Keep only a bounded command prefix; even an unterminated title uses no buffer.
//
// Notifications (OSC 9, 99 and 777) and copied text (OSC 52, clipboard.go) are
// taken out here for the same reason, and their payloads are kept, up to
// captureLimit bytes, for the engine to read (captured). Nothing a viewer draws comes from them: the emulator never
// handled them, so the screen is what it was, minus the suffix a Korean
// notification used to leak through the same 0x9c.
type windowTitleFilter struct {
	// copies makes it take out OSC 52 alone and pass every other byte on (CopyFilter).
	copies  bool
	state   byte
	utf8    int
	prefix  []byte
	command int
	// capture holds the payload of the sequence being read; over is set once it
	// outgrew its captureLimit, and the sequence is then ignored.
	capture []byte
	over    bool
	// captured is what filter completed, for the caller to take.
	captured []capturedOSC
}

// capturedOSC is one complete notification sequence: its command number and the
// bytes after the command's semicolon, without the terminator.
type capturedOSC struct {
	command int
	payload []byte
}

// maxCapturedOSC bounds one notification sequence. A notification's text is cut
// to a few hundred characters anyway; a larger sequence is not a notification
// worth keeping (kitty sends long text in chunks of at most 4096 bytes).
const maxCapturedOSC = 8 << 10

// noticeCommand is whether an OSC command is a notification this filter keeps.
func noticeCommand(command int) bool { return command == 9 || command == 99 || command == 777 }

// captureLimit is how many payload bytes of a command are kept, 0 for one that
// is not taken out.
func captureLimit(command int) int {
	switch {
	case noticeCommand(command):
		return maxCapturedOSC
	case command == clipboardCommand:
		return maxCapturedClipboard
	}
	return 0
}

// take returns and forgets the sequences completed so far.
func (f *windowTitleFilter) take() []capturedOSC {
	captured := f.captured
	f.captured = nil
	return captured
}

func (f *windowTitleFilter) complete() {
	if !f.over {
		f.captured = append(f.captured, capturedOSC{command: f.command, payload: append([]byte(nil), f.capture...)})
	}
	f.reset()
}

// reset forgets the sequence being read. A copy's buffer is let go, so one large
// copy does not cost the session that memory for as long as it lives.
func (f *windowTitleFilter) reset() {
	f.capture, f.over = f.capture[:0], false
	if cap(f.capture) > 2*maxCapturedOSC {
		f.capture = nil
	}
}

const (
	outputText byte = iota
	outputEscape
	outputOSCCommand
	outputOSCPass
	outputOSCDrop
	outputOSCPassEscape
	outputOSCDropEscape
	outputOSCCapture
	outputOSCCaptureEscape
)

func (f *windowTitleFilter) filter(input []byte) []byte {
	output := make([]byte, 0, len(input))
	for _, b := range input {
		continuation := f.utf8 > 0 && b&0xc0 == 0x80
		if continuation {
			f.utf8--
		} else {
			f.utf8 = 0
			switch {
			case b >= 0xc2 && b <= 0xdf:
				f.utf8 = 1
			case b >= 0xe0 && b <= 0xef:
				f.utf8 = 2
			case b >= 0xf0 && b <= 0xf4:
				f.utf8 = 3
			}
		}
		terminator := !continuation && (b == '\a' || b == 0x9c || b == 0x18 || b == 0x1a)
		switch f.state {
		case outputText:
			if b == 0x1b {
				f.state = outputEscape
			} else if b == 0x9d && !continuation {
				f.prefix, f.command, f.state = []byte{b}, 1, outputOSCCommand
			} else {
				output = append(output, b)
			}
		case outputEscape:
			if b == ']' {
				f.prefix, f.command, f.state = []byte{0x1b, b}, 2, outputOSCCommand
			} else if b == 0x1b {
				// Consecutive ESC bytes restart the same escape introducer.
				if f.copies {
					output = append(output, b)
				}
			} else {
				output = append(output, 0x1b, b)
				f.state = outputText
			}
		case outputOSCCommand:
			f.prefix = append(f.prefix, b)
			if b == ';' {
				command, err := strconv.Atoi(string(f.prefix[f.command : len(f.prefix)-1]))
				f.state = outputOSCDrop
				if err == nil && captureLimit(command) > 0 && (!f.copies || command == clipboardCommand) {
					f.command = command
					f.reset()
					f.state = outputOSCCapture
				} else if f.copies || err != nil || command < 0 || command > 2 {
					output = append(output, f.prefix...)
					f.state = outputOSCPass
				}
			} else if terminator || b < '0' || b > '9' || len(f.prefix) >= 18 {
				output = append(output, f.prefix...)
				f.state = outputOSCPass
				if terminator {
					f.state = outputText
				}
			}
		case outputOSCPass:
			output = append(output, b)
			if terminator {
				f.state = outputText
			} else if b == 0x1b {
				f.state = outputOSCPassEscape
			}
		case outputOSCDrop:
			if terminator {
				f.state = outputText
			} else if b == 0x1b {
				f.state = outputOSCDropEscape
			}
		case outputOSCPassEscape:
			output = append(output, b)
			f.state = outputOSCPass
			if b == '\\' || terminator {
				f.state = outputText
			}
		case outputOSCCapture:
			switch {
			case !continuation && (b == '\a' || b == 0x9c):
				f.complete()
				f.state = outputText
			case terminator:
				// CAN and SUB cancel the sequence.
				f.reset()
				f.state = outputText
			case b == 0x1b:
				f.state = outputOSCCaptureEscape
			case f.over:
			case len(f.capture) >= captureLimit(f.command):
				f.reset()
				f.over = true
			default:
				f.capture = append(f.capture, b)
			}
		case outputOSCCaptureEscape:
			f.state = outputOSCDrop
			switch {
			case b == '\\':
				f.complete()
				f.state = outputText
			case b == ']':
				f.reset()
				f.prefix, f.command, f.state = []byte{0x1b, b}, 2, outputOSCCommand
			case b == 0x1b:
				// ESC ESC: the second one may still start ST.
				f.state = outputOSCCaptureEscape
			default:
				// Any other escape cancels the sequence and starts its own.
				f.reset()
				output = append(output, 0x1b, b)
				f.state = outputText
			}
		case outputOSCDropEscape:
			f.state = outputOSCDrop
			if b == ']' {
				f.prefix, f.command, f.state = []byte{0x1b, b}, 2, outputOSCCommand
			} else if b == '\\' || terminator {
				f.state = outputText
			} else if b != 0x1b {
				// An escape other than ST cancels the string and starts a new command.
				output = append(output, 0x1b, b)
				f.state = outputText
			}
		}
	}
	return output
}
