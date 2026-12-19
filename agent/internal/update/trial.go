package update

import (
	"context"
	"os"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
)

// Gate 2 while the process runs.
//
// Startup judges a trial when a process starts. A build that starts, stays up and is never
// welcomed is not started again by anybody, so without this its host would stay offline until
// somebody restarts the service on that machine.
//
// ⚠ THE DEADLINE ALONE DOES NOT CONVICT THE BUILD. A server often goes away right after it sent
// an update, because a deploy is what sends them, and then no host on trial gets its handshake.
// If each of them went back, they would all report a failure that stops the version for the
// fleet. So the previous binary is asked first, with the probe of Gate 1, and only its handshake
// counts against this build:
//
//   - it connects: the server answers. This build is told to dial now and gets a whole try. It
//     may have been waiting out a backoff, which is half a minute after an outage and up to
//     fifteen minutes after a refusal, and a probe that happens to fall into that wait proves
//     nothing about it;
//   - it connects a second time, with no handshake here in between: the build is at fault;
//   - it does not connect: the trial goes on, and it is asked again in a minute or so.
//
// A handshake ends all of it at any moment.
//
// The time is the time this machine is awake. The wait is one timer, and the clock Go's timers
// run on stands still during sleep on Linux (CLOCK_MONOTONIC) and macOS (mach_absolute_time), so
// a laptop that slept through its trial gets the rest of it. On Windows that clock includes the
// sleep: the previous binary is asked right after waking, and this build still has its own try.
// Startup goes by the date on the marker everywhere.

const (
	// trialAskEvery and trialAskSpread are the wait before the previous binary is asked again,
	// 60 to 90 seconds. Each time is a verify dial, of which the server takes fifteen in ten
	// minutes from one host, and `doctor` on that host needs some.
	trialAskEvery  = 60 * time.Second
	trialAskSpread = 30 * time.Second
	// trialOwnTry is what this build gets after the previous one has connected: the rest of a
	// dial that was under way (ten seconds, net.DefaultDialTimeout), then a whole one and its
	// welcome.
	trialOwnTry = 30 * time.Second
)

// trialState is how the trial of this process stands. Its lock is what keeps a handshake and a
// rollback from both happening.
type trialState struct {
	mu sync.Mutex
	// welcomed and rolledBack are the two ends. One of them is ever set.
	welcomed, rolledBack bool
	// stop ends Watch, with the probe it may be waiting for.
	stop context.CancelFunc
	// dial has the agent dial now.
	dial func()
}

// SetReconnect wires what has the agent dial its server now instead of waiting out its backoff.
// The agent is built after Watch has begun, so unlike SetPanes this may come at any time.
func (e *Engine) SetReconnect(dial func()) {
	e.trial.mu.Lock()
	defer e.trial.mu.Unlock()
	e.trial.dial = dial
}

// Watch keeps the deadline of the trial that startup found, if it found one. It returns when the
// trial is over: at a handshake, when the previous binary is back in place and this process has
// been told to end, when there is no binary to go back to, or with ctx. It is for a goroutine of
// its own, started before anything that a broken build could get stuck in.
func (e *Engine) Watch(ctx context.Context, startup StartupOutcome) {
	if startup.Action != StartupProbation {
		return
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	e.trial.mu.Lock()
	e.trial.stop = stop
	e.trial.mu.Unlock()
	// Whether the previous binary connected the last time it was asked.
	answers := false
	for wait := startup.Deadline.Sub(e.opt.Now()); pause(ctx, wait); {
		wait = trialAskEvery + time.Duration(e.opt.Rand()*float64(trialAskSpread))
		pending, ok := e.ownMarker()
		if !ok {
			return
		}
		err := e.askPrevious(ctx, pending.BackupPath)
		switch {
		case ctx.Err() != nil:
			return
		case neverRuns(err):
			e.giveUp(ctx, pending, err)
			return
		case err != nil:
			answers = false
			e.opt.Logger.Warn("No connection yet, and the previous binary fails its check too: the trial goes on",
				log.F("version", pending.TargetVersion), log.F("previous", err), log.F("nextMs", wait.Milliseconds()))
		case !answers:
			answers, wait = true, trialOwnTry
			e.opt.Logger.Warn("The previous binary connects and this one has not: one more try",
				log.F("version", pending.TargetVersion), log.F("forMs", wait.Milliseconds()))
			e.dialNow()
		default:
			if e.giveUp(ctx, pending, nil) {
				return
			}
			// Not possible now. This build goes on trying meanwhile.
			e.dialNow()
		}
	}
}

// endTrialWelcomed takes note of a handshake. From here on nothing is rolled back; it is false
// when that has already happened.
func (e *Engine) endTrialWelcomed() bool {
	e.trial.mu.Lock()
	defer e.trial.mu.Unlock()
	if e.trial.rolledBack {
		return false
	}
	e.trial.welcomed = true
	if e.trial.stop != nil {
		e.trial.stop()
	}
	return true
}

// giveUp ends the trial without a handshake: the previous binary goes back in place and this
// process ends. With unusable, the reason why that binary cannot be started, the process stays
// and the trial ends as one without a backup does. It is false when the trial has to go on.
func (e *Engine) giveUp(ctx context.Context, pending Pending, unusable error) bool {
	if unusable == nil && e.opt.KeepSessions != nil {
		if why := e.opt.KeepSessions(ctx); why != "" && ctx.Err() == nil {
			e.opt.Logger.Warn("Not going back to the previous binary: the restart would end what runs on this host",
				log.F("version", pending.TargetVersion), log.F("reason", why))
			return false
		}
	}
	over, exit := e.decide(ctx, pending.CommandID, unusable)
	if exit {
		// As after an update: what outlives that exit outlives this one.
		e.restart()
	}
	return over
}

// decide is the moment in which the trial ends one way or the other, under its lock.
func (e *Engine) decide(ctx context.Context, commandID string, unusable error) (over, exit bool) {
	e.trial.mu.Lock()
	defer e.trial.mu.Unlock()
	// A process that was told to stop leaves the trial to the next start.
	if e.trial.welcomed || ctx.Err() != nil {
		return true, false
	}
	// Another agent of this host may be replacing the same executable (lock.go). A lock that
	// cannot be taken for any other reason is no reason to stay on a build that cannot connect.
	release, holder, err := acquireLock(e.dir, commandID, os.Getpid(), e.opt.Now())
	if holder != "" {
		e.opt.Logger.Warn("Not going back to the previous binary: another update is running", log.F("update", holder))
		return false, false
	}
	if err == nil {
		defer release()
	}
	pending, ok := e.ownMarker()
	if !ok {
		return true, false
	}
	if unusable != nil {
		e.cannotRollBack(pending, notConnected(pending), unusable)
		return true, false
	}
	e.trial.rolledBack = e.rollback(pending, CodeProbationExpired, notConnected(pending)).Exit
	return true, e.trial.rolledBack
}

// ownMarker is the marker of this build's trial. There is none once another process of this
// host has ended the trial, or has begun one of another version.
func (e *Engine) ownMarker() (Pending, bool) {
	pending, ok, err := readPending(e.dir)
	return pending, ok && err == nil && pending.TargetVersion == e.opt.Version
}

func (e *Engine) askPrevious(ctx context.Context, backup string) error {
	ctx, cancel := context.WithTimeout(ctx, e.opt.VerifyTimeout)
	defer cancel()
	return e.probe(ctx, backup, "the previous binary")
}

func (e *Engine) dialNow() {
	e.trial.mu.Lock()
	dial := e.trial.dial
	e.trial.mu.Unlock()
	if dial != nil {
		dial()
	}
}

// pause waits for d and is false when ctx ended first.
func pause(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
	return ctx.Err() == nil
}
