package agent

import (
	"context"
	"errors"

	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// ⚠ NO ANSWER IS NOT SESSION_NOT_FOUND. That code says that the session is gone and that
// nothing was typed, so its caller may send the same text again. A tmux that the dispatch's
// deadline stopped in the middle of a look was read as one that knows no such session, and a
// text that had gone in came back with that code (2026-12-20).

// timeout is the refusal for a dispatch whose time ended while what was asked about the session.
func timeout(what string) error {
	return refuse("DISPATCH_TIMEOUT", "The time ended while %s was asked about the session", what)
}

// outOfTime says that err is the end of the dispatch's own time, which comes while it waits or
// while tmux or the session engine is asked: both mean the same to the caller.
func outOfTime(err error) bool {
	var refusal dispatchError
	return errors.As(err, &refusal) && refusal.code == "DISPATCH_TIMEOUT"
}

// unanswered is the refusal for a tmux that gave no answer: one that was stopped, or never
// started, before it could, and one that failed by itself. nil for one that did what it was asked,
// or that said that there is no such session (sys.TmuxSaysNone).
func unanswered(ctx context.Context, result sys.Result) error {
	switch {
	case result.Code == 0 || sys.TmuxSaysNone(result):
		return nil
	case ctx.Err() != nil:
		return timeout("tmux")
	case result.Code > 0:
		return refuse("DISPATCH_FAILED", "tmux failed and did not say whether the session is there")
	}
	return refuse("DISPATCH_FAILED", "tmux did not answer")
}

// request asks the engine that runs the session, and tells an engine that answers from one that
// did not.
func (n nativeDispatch) request(ctx context.Context, request nativeSession.Request) (nativeSession.Reply, error) {
	reply, err := n.client.Request(ctx, request)
	return reply, unheard(ctx, err)
}

// unheard is unanswered for an error of the session engines.
func unheard(ctx context.Context, err error) error {
	unknown := errors.Is(err, nativeSession.ErrOwnerUnknown)
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil && (unknown || err.Error() == "SESSION_ENGINE_NOT_RUNNING"):
		return timeout("the session engine")
	case unknown:
		return refuse("DISPATCH_FAILED", "A session engine that may run the session did not answer")
	}
	return err
}

// lookAgain waits a moment, then looks.
func (d dispatcher) lookAgain(ctx context.Context, target dispatchTarget) (dispatchLook, error) {
	if err := d.wait(ctx, d.pollEvery); err != nil {
		return dispatchLook{}, err
	}
	return target.look(ctx)
}
