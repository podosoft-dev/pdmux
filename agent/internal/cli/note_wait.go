package cli

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// `pdmux-agent note wait`: a command that ends when a note is here (docs/SESSION-NOTES.md).
// A coding CLI that runs it in the background is woken by its end, with nobody typing: it is
// how a session hears an answer while it is idle. The session chooses to wait, each time.
//
// ⚠ IT SAYS THAT A NOTE IS HERE, NEVER WHAT IT SAYS. What it prints reaches a model as the
// result of a command that model ran, which it trusts more than a note's own frame.

const (
	noteWaitDefault = 30 * time.Minute
	noteWaitMax     = 24 * time.Hour
	// noteWaitEvery is the time between two questions: 3 of the 6 a minute the server
	// answers one session, so the hook, which spends the same ones, still has some.
	noteWaitEvery = 20 * time.Second
	// noteWaitOver is the time after LOCAL_RATE_LIMITED: the server counts by the minute.
	noteWaitOver = time.Minute
	// noteWaitUnheard is how long it goes on with no answer at all from the start, and how old
	// the last answer may be when the time is up for "no note came" to be known.
	noteWaitUnheard = 2 * time.Minute
	// noteWaitStrays is how many times in a row an agent that has just started may not find
	// the session it found before: its tmux or its session engine has not answered yet.
	noteWaitStrays = 3
	// noteWaitRare is the longest time between two questions that are refused, for the
	// process beside a CLI, which goes on for as long as the CLI does.
	noteWaitRare = 5 * time.Minute
)

// Exit codes of `note wait`, beside those it shares with `claim`.
const (
	noteExitTimeout = 5
	noteExitUnread  = 6
	// What a shell gives a program that SIGINT ended.
	noteExitStopped = 130
)

// waitClock is the time `note wait` goes by; a test replaces it.
type waitClock interface {
	Now() time.Time
	// Sleep waits d; false when ctx ended first.
	Sleep(ctx context.Context, d time.Duration) bool
}

type wallClock struct{}

func (wallClock) Now() time.Time { return time.Now() }

func (wallClock) Sleep(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// noteWaiter is one `note wait`: for a note to this session, or, with read, until that
// note of this session's was read.
type noteWaiter struct {
	deps    Deps
	ask     LocalAsk
	path    string
	session string
	read    string
	timeout time.Duration
	clock   waitClock
	// seen is true once the server knew the note read names.
	seen bool
	// judge, when set, reads an answer in settle's place (hook_wait.go): whether the wait is
	// over and with which code, and how long until the next question, 0 for the usual time.
	judge func(local.Response) (code int, over bool, pause time.Duration)
}

// question is what it asks, over and over. The server answers both from the session's count
// budget, never from the one that `claim check` and `lease can` share.
func (w *noteWaiter) question() local.Request {
	if w.read != "" {
		return local.Request{Op: "noteSent", Session: w.session, NoteSent: &protocol.LocalNoteSent{IDs: &[]string{w.read}}}
	}
	unreadOnly, none := true, 0
	return local.Request{Op: "noteList", Session: w.session, NoteList: &protocol.LocalNoteList{UnreadOnly: &unreadOnly, Limit: &none}}
}

// What an answer to question is worth.
type waitAnswer int

const (
	waitKnown   waitAnswer = iota // It says whether the wait is over.
	waitAgain                     // Nothing answered, or not now: ask again soon.
	waitLonger                    // Asked too often.
	waitRefused                   // It will not be answered.
)

// worth reads an answer. ⚠ AN AGENT THAT RESTARTS, A SERVER THAT IS AWAY AND A HOST THAT IS
// SLOW ARE NOT REFUSALS: the wait goes on through them. heard is whether it was ever
// answered, after which a "no" that only a start-up explains is not one yet (strays counts it).
func worth(response local.Response, err error, heard bool, strays int) waitAnswer {
	if err != nil {
		return waitAgain
	}
	switch response.Code {
	case local.CodeOK:
		return waitKnown
	case codeRateLimited:
		return waitLonger
	case local.CodeNotConnected, local.CodeBusy, local.CodeTimeout, local.CodeRequestTimeout, "LOCAL_FAILED":
		return waitAgain
	case local.CodeServerUnsupported:
		// Also what a server that answered before says by being slow.
		if heard {
			return waitAgain
		}
	case local.CodeNotInSession:
		if heard && strays < noteWaitStrays {
			return waitAgain
		}
	}
	return waitRefused
}

func (w *noteWaiter) run(ctx context.Context) int {
	start := w.clock.Now()
	deadline := start.Add(w.timeout)
	var answered time.Time // the last answer that says whether the wait is over
	heard := start         // the last sign that an agent and its server are there
	retry, strays, why := time.Second, 0, ""
	refused := noteWaitEvery
	for {
		response, err := w.ask(ctx, w.path, w.question())
		if ctx.Err() != nil {
			return noteExitStopped
		}
		pause := noteWaitEvery
		kind := worth(response, err, !answered.IsZero(), strays)
		switch kind {
		case waitKnown:
			code, over, longer := 0, false, time.Duration(0)
			if w.judge != nil {
				code, over, longer = w.judge(response)
			} else {
				code, over = w.settle(response)
			}
			if over {
				return code
			}
			if longer > 0 {
				pause = longer
			}
			answered, heard = w.clock.Now(), w.clock.Now()
			retry, strays, why = time.Second, 0, ""
			refused = noteWaitEvery
		case waitLonger:
			heard, pause, why = w.clock.Now(), noteWaitOver, response.Code
		case waitAgain:
			why = fmt.Sprintf("no agent answered at %s; run this inside a session of a running agent, as the agent's user", unanswered(w.path, err))
			if err == nil {
				why = response.Code + ": " + strings.TrimSuffix(response.Message, ".")
				if response.Code == local.CodeNotInSession {
					strays++
				}
			}
			pause, retry = retry, min(2*retry, noteWaitEvery)
		case waitRefused:
			// ⚠ NO REFUSAL IS THE LAST WORD BESIDE A CLI: nothing starts another waiter there
			// until somebody types, and a server or an agent that starts refuses at first.
			if w.judge == nil {
				return w.refuse(response)
			}
			pause, refused, why = refused, min(2*refused, noteWaitRare), response.Code
		}
		now := w.clock.Now()
		// Nobody reads what a process beside a CLI says, and no other would take its place.
		if w.judge == nil && answered.IsZero() && now.Sub(heard) >= noteWaitUnheard {
			w.say("not one answer in %s: %s.", spokenTime(now.Sub(start).Truncate(time.Second)), why)
			return claimExitUnreachable
		}
		left := deadline.Sub(now)
		if left <= 0 {
			return w.timedOut(!answered.IsZero() && now.Sub(answered) < noteWaitUnheard, why)
		}
		if !w.clock.Sleep(ctx, min(pause, left)) {
			return noteExitStopped
		}
	}
}

func (w *noteWaiter) say(format string, args ...any) {
	fmt.Fprintf(w.deps.Stderr, "pdmux-agent note wait: "+format+"\n", args...)
}

func (w *noteWaiter) refuse(response local.Response) int {
	if w.read != "" {
		response = sentAnswer(response)
	}
	fmt.Fprintf(w.deps.Stderr, "pdmux-agent note wait: %s: %s\n", response.Code, response.Message)
	return claimExit(response)
}

// timedOut says that the time passed. known is whether that also means nothing came: with the
// last questions unanswered it does not.
func (w *noteWaiter) timedOut(known bool, why string) int {
	switch after := spokenTime(w.timeout); {
	case !known:
		w.say("%s passed and the last questions got no answer (%s), so it is not known whether %s.", after, why, w.awaited())
		return claimExitUnreachable
	case w.read != "":
		w.say("note %s was not read in %s. It still waits there.", w.read, after)
	default:
		w.say("no note came in %s.", after)
	}
	return noteExitTimeout
}

func (w *noteWaiter) awaited() string {
	if w.read != "" {
		return "the note was read"
	}
	return "a note is here"
}

// settle reads an "ok" answer: whether the wait is over, and with which exit code.
func (w *noteWaiter) settle(response local.Response) (code int, over bool) {
	if w.read == "" {
		if response.NoteList == nil {
			return w.refuse(local.Refuse(codeAnswerInvalid, "The answer has no count of notes.")), true
		}
		if response.NoteList.Unread == 0 {
			return 0, false
		}
		fmt.Fprintln(w.deps.Stdout, waitingLine(response.NoteList.Unread, ownCommand(w.deps)))
		return claimExitOK, true
	}
	response = sentAnswer(response)
	if response.Code != local.CodeOK {
		return w.refuse(response), true
	}
	for _, note := range response.NoteSent.Notes {
		if note.ID != w.read {
			continue
		}
		if note.Fate == fateWaiting {
			w.seen = true
			return 0, false
		}
		fmt.Fprintln(w.deps.Stdout, sentLine(note))
		if note.Fate == fateRead {
			return claimExitOK, true
		}
		return noteExitUnread, true
	}
	if w.seen {
		fmt.Fprintf(w.deps.Stdout, "%s  no longer kept: its session ended or its time ran out, and it was not read as far as this command saw\n", w.read)
		return noteExitUnread, true
	}
	return w.refuse(local.Refuse(codeNoteUnknown, "This session left no note with that id, or it is no longer kept.")), true
}

// spokenTime is a whole number of seconds as a person says it.
func spokenTime(d time.Duration) string {
	count, unit := int(d/time.Second), "second"
	switch {
	case count%3600 == 0:
		count, unit = count/3600, "hour"
	case count%60 == 0:
		count, unit = count/60, "minute"
	}
	return fmt.Sprintf("%d %s%s", count, unit, pick(count == 1, "", "s"))
}
