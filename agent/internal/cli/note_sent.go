package cli

import (
	"fmt"
	"io"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// What a session is told about the notes it left: how the receiver was (`send`, `reply`) and
// what became of each (`sent`, `wait --read`).
//
// ⚠ WHAT A SERVER DOES NOT SAY IS SAID TO BE UNKNOWN. A server before 0.27.0 takes a note and
// says nothing of the session it went to; a line that then read "it will hear of it" would be
// this command's guess.

// What became of a note, as the server says it (`localNoteFateSchema`): an open set.
const (
	fateWaiting  = "waiting"
	fateRead     = "read"
	fateMarked   = "marked"
	fateEnded    = "ended"
	fateExpired  = "expired"
	fateReplaced = "replaced"
)

const (
	// codeNoteUnknown is the server's own for a note that is not this session's.
	codeNoteUnknown = "NOTE_NOT_FOUND"
	// codeAnswerInvalid is an "ok" without what was asked for.
	codeAnswerInvalid = "LOCAL_ANSWER_INVALID"
)

// replyAnswer is the server's answer to a reply. One that does not know replies sees a target
// that names nobody, and a command that never named one cannot use its words.
func replyAnswer(answer local.Response) local.Response {
	if answer.Code == "NOTE_TARGET_INVALID" {
		answer.Message = "This server is too old to send a reply by a note's id: update the pdmux server. Until then, find the session with `note who` and use `note send`."
	}
	return answer
}

// sentAnswer is the server's answer to `noteSent`, fit to print.
func sentAnswer(answer local.Response) local.Response {
	switch {
	case answer.Code == "LOCAL_OP_UNSUPPORTED":
		answer.Message = "This server is too old to say what became of a note: update the pdmux server."
	case answer.Code == local.CodeOK && answer.NoteSent == nil:
		answer.Code, answer.Message = codeAnswerInvalid, "The answer names no list of notes."
	case answer.NoteSent != nil:
		for i := range answer.NoteSent.Notes {
			note := &answer.NoteSent.Notes[i]
			note.ToName, note.ToHost, note.Fate = noteSafe(note.ToName, false), noteSafe(note.ToHost, false), noteSafe(note.Fate, false)
			if note.WakeFailed != nil {
				note.WakeFailed.Code = noteSafe(note.WakeFailed.Code, false)
			}
		}
	}
	return answer
}

// wakeLimits is when pdmux asks a session that it wakes for notes to read them.
//
// ⚠ A LIMIT, NOT A PROMISE. More can stand in the way than a line can name: a run that holds
// the session, subagents at work, a menu or a half-typed text, three wakes with no person in
// between (docs/SESSION-NOTES.md §9).
const wakeLimits = "nobody has typed there for 2 minutes, unless something stands in the way, and at most once in 10 minutes."

// receiverLine says how the session a note went to was, and what that means for when it is read.
func receiverLine(receiver *protocol.LocalNoteReceiver) string {
	if receiver == nil {
		return "The server did not say how that session is, or whether it hears of notes (a server before 0.27.0 does not)."
	}
	who := fmt.Sprintf("%q on %q", receiver.Name, receiver.HostLabel)
	state := ""
	if receiver.State != nil {
		state = *receiver.State
	}
	if !receiver.Connected {
		return who + ": its host is not connected now. The note waits for it up to 24 hours, and goes if the session ends first."
	}
	wakes := receiver.Wakes != nil && *receiver.Wakes
	if !receiver.Told {
		is := map[string]string{"idle": "is idle", "busy": "is working", "waiting": "waits for a person's answer", "draft": "has somebody typing in it"}[state]
		if is != "" {
			who += " " + is + ", and"
		} else {
			who += ":"
		}
		who += " nothing there tells it that a note waits."
		switch {
		case wakes && state == "idle":
			return who + " pdmux asks it to read its notes once " + wakeLimits
		case wakes && is != "":
			return who + " Once it is idle, pdmux asks it to read its notes when " + wakeLimits
		}
		return who + " It reads this only if it looks (`note list`, `note wait`) or somebody tells it to."
	}
	switch state {
	case "idle":
		who += " is idle: it hears of this note when somebody next types there, or at once if it runs `note wait`."
		if wakes {
			who += " Without that, pdmux asks it to read its notes once " + wakeLimits
		}
		return who
	case "busy":
		return who + " is working: it hears of this note after one of its next tool calls, or at its next prompt."
	case "waiting":
		return who + " waits for a person's answer: it hears of this note once somebody has answered."
	case "draft":
		return who + " has somebody typing in it: it hears of this note when they send that."
	}
	return who + " hears of this note at its next prompt or after one of its next tool calls."
}

// sentLine is one sent note: to whom, when, and what became of it.
func sentLine(note protocol.LocalNoteFate) string {
	at := ""
	if note.At != nil {
		at = " at " + *note.At
	}
	became := map[string]string{
		fateWaiting:  "waiting, not read yet",
		fateRead:     "read" + at,
		fateMarked:   "marked read by a person" + at + "; the session did not read it",
		fateEnded:    "not read: that session ended" + at,
		fateExpired:  "not read: its 24 hours ran out" + at,
		fateReplaced: "not read: newer notes took its place" + at,
	}[note.Fate]
	if became == "" {
		became = fmt.Sprintf("%q%s, a word this agent does not know", note.Fate, at)
	}
	return fmt.Sprintf("%s  to %q on %q, left %s: %s%s", note.ID, note.ToName, note.ToHost, note.CreatedAt, became, wakeFailedLine(note))
}

// wakeFailedLine says that pdmux could not wake the session of a note that waits, "" when it
// could, did not try, or the server does not say.
func wakeFailedLine(note protocol.LocalNoteFate) string {
	if note.Fate != fateWaiting || note.WakeFailed == nil {
		return ""
	}
	line := fmt.Sprintf(". pdmux tried to wake that session at %s and could not (%s)", note.WakeFailed.At, note.WakeFailed.Code)
	if note.WakeFailed.Typed {
		line += "; the sentence that asks it to read its notes may stand in its input box, not submitted"
	}
	return line
}

// printSent writes what became of the notes this session left; asked are the ids it named, and
// one the server left out is said to be unknown, never passed over.
func printSent(out io.Writer, sent protocol.LocalNoteSentResult, asked []string) {
	if len(asked) == 0 && len(sent.Notes) == 0 {
		fmt.Fprintln(out, "pdmux: this session has left no note that is still kept.")
		return
	}
	found := map[string]bool{}
	for _, note := range sent.Notes {
		found[note.ID] = true
		fmt.Fprintln(out, sentLine(note))
	}
	for _, id := range asked {
		if id = strings.ToLower(id); !found[id] {
			fmt.Fprintf(out, "%s  not known: this session left no such note, or it is no longer kept\n", id)
		}
	}
	if sent.More > 0 {
		fmt.Fprintf(out, "and %d older; name one by its id to see it.\n", sent.More)
	}
}
