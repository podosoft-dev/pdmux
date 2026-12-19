package update

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// A trial of five minutes, with the waits the agent really has: the specs run in a bubble
// (testing/synctest) whose clock jumps to the next timer, so an hour of it takes no time.

const trialTime = 300 * time.Second

var errNoServer = errors.New("verify failed: connection refused")

// trial is a host whose new binary (0.2.0) has started and has not been welcomed.
type trial struct {
	t        *testing.T
	engine   *Engine
	stateDir string
	exe      string
	start    time.Time
	stop     context.CancelFunc
	over     chan struct{}

	mu      sync.Mutex
	asked   []time.Duration
	asking  int
	most    int
	dials   []time.Duration
	exits   []int
	reports []protocol.UpdateStatus
	specs   []VerifySpec
	files   []string
}

// onTrial starts the watch of a new build. previous answers for the binary before it: n is how
// often it has been asked, this time included. nil runs the real file.
func onTrial(t *testing.T, previous func(ctx context.Context, n int) error, options ...func(*trial, *Options)) *trial {
	t.Helper()
	binDir := t.TempDir()
	h := &trial{
		t: t, stateDir: t.TempDir(), exe: filepath.Join(binDir, "pdmux-agent"),
		start: time.Now(), over: make(chan struct{}),
	}
	writeExecutable(t, h.exe, newBinary)
	writeExecutable(t, h.exe+".bak", oldBinary)
	if err := writePending(filepath.Join(h.stateDir, "update"), Pending{
		CommandID: testCommand, TargetVersion: "0.2.0", PreviousVersion: "0.1.0",
		ExePath: h.exe, BackupPath: h.exe + ".bak",
		DeadlineUnix: h.start.Add(trialTime).Unix(),
	}); err != nil {
		t.Fatal(err)
	}
	opts := Options{
		ExePath: h.exe, StateDir: h.stateDir, Version: "0.2.0",
		ServerURL: "ws://127.0.0.1:1" + protocol.AgentWSPath, Token: "agent-key", ConfigPath: "/etc/pdmux/agent.json",
		Env:  map[string]string{},
		Rand: func() float64 { return 0 },
		Exit: func(code int) { h.locked(func() { h.exits = append(h.exits, code) }) },
	}
	if previous != nil {
		opts.Verify = func(ctx context.Context, binary string, spec VerifySpec) error {
			n := 0
			h.locked(func() {
				h.asked, h.files, h.specs = append(h.asked, h.since()), append(h.files, binary), append(h.specs, spec)
				h.asking++
				h.most, n = max(h.most, h.asking), len(h.asked)
			})
			defer h.locked(func() { h.asking-- })
			return previous(ctx, n)
		}
	}
	for _, apply := range options {
		apply(h, &opts)
	}
	h.engine = New(opts)
	h.engine.SetReconnect(func() { h.locked(func() { h.dials = append(h.dials, h.since()) }) })
	startup := h.engine.Startup()
	if startup.Action != StartupProbation {
		t.Fatalf("startup = %+v, want a trial", startup)
	}
	ctx, stop := context.WithCancel(context.Background())
	h.stop = stop
	// A spec that fails must not leave the watch waiting: that is a deadlock to the bubble.
	t.Cleanup(stop)
	go func() { defer close(h.over); h.engine.Watch(ctx, startup) }()
	return h
}

func (h *trial) locked(do func()) { h.mu.Lock(); defer h.mu.Unlock(); do() }

func (h *trial) since() time.Duration { return time.Since(h.start) }

// at lets the time pass until d after the start, and what is due then happen. Between two calls
// the spec reads the record without the lock: Wait orders what the watch did before that, and
// taking the lock here orders the spec's reads before what the watch does next.
func (h *trial) at(d time.Duration) {
	h.locked(func() {})
	time.Sleep(d - h.since())
	synctest.Wait()
}

// welcome is a handshake of the new build.
func (h *trial) welcome() {
	h.engine.Connected(func(status protocol.UpdateStatus) {
		h.locked(func() { h.reports = append(h.reports, status) })
	})
}

// end stops the process and waits for the watch.
func (h *trial) end() { h.stop(); <-h.over }

func (h *trial) armed() bool { _, ok, _ := readPending(h.engine.Dir()); return ok }

// wantStays is a build that stays installed, with its process running.
func (h *trial) wantStays() {
	h.t.Helper()
	if got := readFile(h.t, h.exe); got != newBinary {
		h.t.Fatalf("installed = %q, want the new binary", got)
	}
	if len(h.exits) != 0 {
		h.t.Fatalf("the process ended (%v), want it to stay", h.exits)
	}
}

// wantCommitted is wantStays after the handshake: the marker is gone and `done` was told once.
func (h *trial) wantCommitted() {
	h.t.Helper()
	h.wantStays()
	if h.armed() {
		h.t.Fatal("the marker is still there after a handshake")
	}
	if len(h.reports) != 1 || h.reports[0].Phase != protocol.PhaseDone {
		h.t.Fatalf("reported %+v, want one `done`", h.reports)
	}
}

// wantRolledBack is the previous binary in place, one clean exit, and the report for it to send.
func (h *trial) wantRolledBack() {
	h.t.Helper()
	if got := readFile(h.t, h.exe); got != oldBinary {
		h.t.Fatalf("installed = %q, want the previous binary", got)
	}
	if len(h.exits) != 1 || h.exits[0] != 0 {
		h.t.Fatalf("exits = %v, want one 0", h.exits)
	}
	if h.armed() {
		h.t.Fatal("the marker is still there: the restored binary would find it")
	}
	status := h.nextReport("0.1.0")
	if status.Phase != protocol.PhaseRolledBack || status.Code == nil || *status.Code != CodeProbationExpired {
		h.t.Fatalf("the restored binary reports %+v, want rolledBack %s", status, CodeProbationExpired)
	}
	if status.CurrentVersion != "0.1.0" || *status.TargetVersion != "0.2.0" || status.CommandID != testCommand {
		h.t.Fatalf("the restored binary reports %+v", status)
	}
}

// nextReport is the one report that version sends when it connects after a restart.
func (h *trial) nextReport(version string) protocol.UpdateStatus {
	h.t.Helper()
	next := New(Options{ExePath: h.exe, StateDir: h.stateDir, Version: version, Env: map[string]string{}})
	if outcome := next.Startup(); outcome.Action != StartupNormal {
		h.t.Fatalf("%s starts with %+v, want a normal start", version, outcome)
	}
	var reports []protocol.UpdateStatus
	next.Connected(func(status protocol.UpdateStatus) { reports = append(reports, status) })
	if len(reports) != 1 {
		h.t.Fatalf("%s reports %+v, want one", version, reports)
	}
	return reports[0]
}

func TestTrialWhileRunning(t *testing.T) {
	bubble := func(name string, spec func(t *testing.T)) {
		t.Helper()
		t.Run("[TC-PDAGENT-538] "+name, func(t *testing.T) { synctest.Test(t, spec) })
	}

	bubble("goes back by itself when only the previous binary can connect", func(t *testing.T) {
		h := onTrial(t, func(context.Context, int) error { return nil })
		h.at(trialTime - time.Second)
		if len(h.asked) != 0 {
			t.Fatalf("asked the previous binary at %v, before the trial was over", h.asked)
		}
		h.at(time.Hour)
		<-h.over

		h.wantRolledBack()
		// Once it has connected, this build is told to dial now and gets a whole try.
		if want := []time.Duration{trialTime, trialTime + trialOwnTry}; fmt.Sprint(h.asked) != fmt.Sprint(want) {
			t.Fatalf("asked at %v, want %v", h.asked, want)
		}
		if want := []time.Duration{trialTime}; fmt.Sprint(h.dials) != fmt.Sprint(want) {
			t.Fatalf("told to dial at %v, want %v", h.dials, want)
		}
		spec := h.specs[0]
		if h.files[0] != h.exe+".bak" || !strings.Contains(spec.URL, VerifyModeParam+"="+VerifyMode) ||
			spec.Token != "agent-key" || spec.ConfigPath != "/etc/pdmux/agent.json" {
			t.Fatalf("asked %s with %+v, want the probe of Gate 1 on the previous binary", h.files[0], spec)
		}
	})

	for _, random := range []float64{0, 0.999} {
		bubble(fmt.Sprintf("stays through a server that is down, and commits when it is back (spread %v)", random), func(t *testing.T) {
			var down atomic.Bool
			down.Store(true)
			h := onTrial(t, func(context.Context, int) error {
				if down.Load() {
					return errNoServer
				}
				return nil
			}, func(_ *trial, o *Options) { o.Rand = func() float64 { return random } })

			h.at(time.Hour)
			h.wantStays()
			if !h.armed() {
				t.Fatal("the trial ended while nobody could connect")
			}
			if len(h.asked) < 30 {
				t.Fatalf("asked %d times in 55 minutes, want it to go on asking", len(h.asked))
			}
			for i := 1; i < len(h.asked); i++ {
				// A host has fifteen of these dials in ten minutes.
				if gap := h.asked[i] - h.asked[i-1]; gap < time.Minute || gap > 90*time.Second {
					t.Fatalf("asked again after %v, want 60 to 90 seconds", gap)
				}
			}

			down.Store(false)
			// The server is back and the new build has not dialled yet: it waits out its backoff.
			for len(h.dials) == 0 && h.since() < 2*time.Hour {
				h.at(h.since() + time.Second)
			}
			h.wantStays()
			h.at(h.since() + 2*time.Second)
			h.welcome()
			<-h.over
			asked := len(h.asked)
			h.at(3 * time.Hour)
			h.wantCommitted()
			if len(h.asked) != asked {
				t.Fatal("the previous binary was asked again after the handshake")
			}
		})
	}

	bubble("needs the server to answer before and after its own last try", func(t *testing.T) {
		// A server that is being replaced answers, is gone, and answers again.
		h := onTrial(t, func(_ context.Context, n int) error {
			if n == 2 {
				return errNoServer
			}
			return nil
		})
		h.at(trialTime + trialOwnTry + time.Second)
		h.wantStays()
		h.at(time.Hour)
		h.wantRolledBack()
		if len(h.asked) != 4 {
			t.Fatalf("asked %d times, want 4: yes, no, and then twice yes", len(h.asked))
		}
	})

	bubble("a handshake while the previous binary is asked wins", func(t *testing.T) {
		cut := false
		h := onTrial(t, func(ctx context.Context, _ int) error {
			select {
			case <-ctx.Done():
				cut = true
				return ctx.Err()
			case <-time.After(5 * time.Second):
				return nil
			}
		})
		h.at(trialTime + 2*time.Second)
		h.welcome()
		<-h.over
		if h.since() != trialTime+2*time.Second || !cut {
			t.Fatalf("the probe went on until %v (cut %v), want it ended by the handshake", h.since(), cut)
		}
		h.at(time.Hour)
		h.wantCommitted()
	})

	bubble("a handshake at the deadline wins", func(t *testing.T) {
		h := onTrial(t, func(context.Context, int) error { return nil })
		time.Sleep(trialTime)
		h.welcome()
		h.at(time.Hour)
		h.wantCommitted()
	})

	bubble("a handshake just before the swap back wins", func(t *testing.T) {
		h := onTrial(t, func(context.Context, int) error { return nil }, func(h *trial, o *Options) {
			// The last thing that is asked before the decision.
			o.KeepSessions = func(context.Context) string { h.welcome(); return "" }
		})
		h.at(time.Hour)
		h.wantCommitted()
	})

	bubble("a handshake after the swap back leaves the report to the previous binary", func(t *testing.T) {
		h := onTrial(t, func(context.Context, int) error { return nil }, func(h *trial, o *Options) {
			exit := o.Exit
			o.Exit = func(code int) { h.welcome(); exit(code) }
		})
		h.at(time.Hour)
		if len(h.reports) != 0 {
			t.Fatalf("the build that was taken back reported %+v", h.reports)
		}
		h.wantRolledBack()
	})

	bubble("a probe that hangs is ended, and there is one at a time", func(t *testing.T) {
		var took []time.Duration
		h := onTrial(t, func(ctx context.Context, _ int) error {
			begin := time.Now()
			<-ctx.Done()
			took = append(took, time.Since(begin))
			return ctx.Err()
		})
		h.at(time.Hour)
		h.end()
		h.wantStays()
		if h.most != 1 {
			t.Fatalf("%d probes at once", h.most)
		}
		if len(took) < 20 {
			t.Fatalf("%d probes in 55 minutes, want it to go on asking", len(took))
		}
		for _, one := range took[:len(took)-1] {
			if one != DefaultVerifyTimeout {
				t.Fatalf("a probe took %v, want its limit of %v", one, DefaultVerifyTimeout)
			}
		}
	})

	bubble("does not go back while that would end sessions", func(t *testing.T) {
		var open atomic.Bool
		open.Store(true)
		h := onTrial(t, func(context.Context, int) error { return nil }, func(_ *trial, o *Options) {
			o.KeepSessions = func(context.Context) string {
				if open.Load() {
					return "This update would end the sessions that are open on this host"
				}
				return ""
			}
		})
		h.at(time.Hour)
		h.wantStays()
		if !h.armed() {
			t.Fatal("the trial ended, want it to go on")
		}
		for i := 2; i < len(h.asked); i++ {
			if gap := h.asked[i] - h.asked[i-1]; gap < time.Minute {
				t.Fatalf("asked again after %v", gap)
			}
		}
		if len(h.dials) < len(h.asked)-1 {
			t.Fatalf("told to dial %d times for %d answers: this build goes on trying", len(h.dials), len(h.asked))
		}
		open.Store(false)
		h.at(time.Hour + 3*time.Minute)
		h.wantRolledBack()
	})

	bubble("leaves the binary alone while another process replaces it", func(t *testing.T) {
		h := onTrial(t, func(context.Context, int) error { return nil })
		release, _, err := acquireLock(h.engine.Dir(), "another-command", os.Getpid(), time.Now())
		if err != nil {
			t.Fatal(err)
		}
		h.at(time.Hour)
		h.wantStays()
		release()
		h.at(time.Hour + 3*time.Minute)
		h.wantRolledBack()
		if _, err := os.Stat(filepath.Join(h.engine.Dir(), lockFile)); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("the lock was left behind")
		}
	})

	// Two agents of one host can share the state folder and the executable.
	for name, change := range map[string]func(dir string) error{
		"ended the trial": clearPending,
		"began the trial of another version": func(dir string) error {
			return writePending(dir, Pending{CommandID: "another-command", TargetVersion: "0.3.0", ExePath: "/elsewhere"})
		},
	} {
		for when, at := range map[string]time.Duration{"before the deadline": time.Minute, "after the first question": trialTime + time.Second} {
			bubble(fmt.Sprintf("leaves everything alone when another agent %s %s", name, when), func(t *testing.T) {
				h := onTrial(t, func(context.Context, int) error { return nil })
				h.at(at)
				asked := len(h.asked)
				if err := change(h.engine.Dir()); err != nil {
					t.Fatal(err)
				}
				left, _, _ := readPending(h.engine.Dir())
				h.at(time.Hour)
				<-h.over
				h.wantStays()
				if len(h.asked) != asked {
					t.Fatal("the previous binary was asked for a trial that is not this build's")
				}
				if now, _, _ := readPending(h.engine.Dir()); now != left {
					t.Fatalf("the marker is %+v, want it untouched", now)
				}
				if _, err := os.Stat(filepath.Join(h.engine.Dir(), reportFile)); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("a report was left for a trial that is not this build's")
				}
			})
		}
	}

	// The same just before the decision: the marker is read once more under the lock.
	bubble("does not go back when another agent ended the trial meanwhile", func(t *testing.T) {
		h := onTrial(t, func(context.Context, int) error { return nil }, func(h *trial, o *Options) {
			o.KeepSessions = func(context.Context) string { _ = clearPending(h.engine.Dir()); return "" }
		})
		h.at(time.Hour)
		<-h.over
		h.wantStays()
		if _, err := os.Stat(filepath.Join(h.engine.Dir(), reportFile)); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("a report was left")
		}
	})

	bubble("a process that is told to stop does not go back", func(t *testing.T) {
		h := onTrial(t, func(context.Context, int) error { return nil }, func(h *trial, o *Options) {
			o.KeepSessions = func(context.Context) string { h.stop(); return "" }
		})
		h.at(time.Hour)
		<-h.over
		h.wantStays()
		if !h.armed() {
			t.Fatal("the marker is gone: the next start must judge the trial")
		}
	})

	if runtime.GOOS != "windows" {
		for name, spoil := range map[string]func(backup string) error{
			"is missing":         os.Remove,
			"may not be run":     func(backup string) error { return os.Chmod(backup, 0o644) },
			"is not a program":   func(backup string) error { return os.WriteFile(backup, []byte("\x00\x01\x02"), 0o755) },
			"has no interpreter": func(backup string) error { return os.WriteFile(backup, []byte("#!/no/such/shell\n"), 0o755) },
		} {
			bubble("stays when the previous binary "+name, func(t *testing.T) {
				// The real probe, on the real file.
				h := onTrial(t, nil)
				if err := spoil(h.exe + ".bak"); err != nil {
					t.Fatal(err)
				}
				h.at(time.Hour)
				<-h.over
				h.wantStays()
				// As Startup's rollback does: no marker, so that no later start ends either, and a report.
				if h.armed() {
					t.Fatal("the marker is still there: the next start would end the process")
				}
				status := h.nextReport("0.2.0")
				if status.Phase != protocol.PhaseFailed || status.Code == nil || *status.Code != CodeRollbackFailed {
					t.Fatalf("reported %+v, want failed %s", status, CodeRollbackFailed)
				}
			})
		}
	}
}

// The two ends of a trial at the same moment, on the real clock: one of them happens, whole.
func TestTrialEndsOnce(t *testing.T) {
	t.Run("[TC-PDAGENT-538] a handshake and the swap back never both happen", func(t *testing.T) {
		committed := 0
		for round := range 300 {
			dir, state := t.TempDir(), t.TempDir()
			exe := filepath.Join(dir, "pdmux-agent")
			writeExecutable(t, exe, newBinary)
			writeExecutable(t, exe+".bak", oldBinary)
			engine := New(Options{ExePath: exe, StateDir: state, Version: "0.2.0", Env: map[string]string{}, Exit: func(int) {}})
			pending := Pending{CommandID: testCommand, TargetVersion: "0.2.0", PreviousVersion: "0.1.0", ExePath: exe, BackupPath: exe + ".bak"}
			if err := writePending(engine.Dir(), pending); err != nil {
				t.Fatal(err)
			}
			var both sync.WaitGroup
			var reports []protocol.UpdateStatus
			begin := make(chan struct{})
			both.Go(func() {
				<-begin
				engine.Connected(func(status protocol.UpdateStatus) { reports = append(reports, status) })
			})
			both.Go(func() {
				<-begin
				if round%2 == 0 {
					runtime.Gosched()
				}
				engine.giveUp(context.Background(), pending, nil)
			})
			close(begin)
			both.Wait()

			_, err := os.Stat(filepath.Join(engine.Dir(), reportFile))
			left := err == nil
			switch installed := readFile(t, exe); {
			case installed == newBinary && len(reports) == 1 && reports[0].Phase == protocol.PhaseDone && !left:
				committed++
			case installed == oldBinary && len(reports) == 0 && left:
			default:
				t.Fatalf("round %d: installed %q, reported %+v, a report left %v", round, installed, reports, left)
			}
		}
		t.Logf("%d handshakes first, %d swaps back first", committed, 300-committed)
	})
}

func TestVerifyProcess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell scripts")
	}
	t.Run("[TC-PDAGENT-538] a probe is ended with what it started", func(t *testing.T) {
		dir := t.TempDir()
		binary, pidFile := filepath.Join(dir, "agent"), filepath.Join(dir, "pid")
		// The child holds the output, so waiting for that alone would take its whole minute.
		writeExecutable(t, binary, "#!/bin/sh\nsleep 60 &\necho $! > "+pidFile+"\nwait\n")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		answered := make(chan error, 1)
		go func() { answered <- execVerify(ctx, binary, VerifySpec{Name: "the previous binary", URL: "ws://x"}) }()
		child := 0
		for deadline := time.Now().Add(10 * time.Second); child == 0 && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			text, _ := os.ReadFile(pidFile)
			child, _ = strconv.Atoi(strings.TrimSpace(string(text)))
		}
		if child == 0 {
			t.Fatal("the probe did not start")
		}
		cancel()
		select {
		case err := <-answered:
			if err == nil {
				t.Fatal("a probe that was ended counts as a connection")
			}
		case <-time.After(10 * time.Second):
			t.Fatal("the probe did not end")
		}
		for deadline := time.Now().Add(10 * time.Second); processAlive(child); time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("what the probe started (%d) still runs", child)
			}
		}
	})

	t.Run("[TC-PDAGENT-538] a probe that connected counts, also when something it started holds its output", func(t *testing.T) {
		dir := t.TempDir()
		binary, pidFile := filepath.Join(dir, "agent"), filepath.Join(dir, "pid")
		writeExecutable(t, binary, "#!/bin/sh\nsleep 60 &\necho $! > "+pidFile+"\nexit 0\n")
		t.Cleanup(func() {
			text, _ := os.ReadFile(pidFile)
			if child, err := strconv.Atoi(strings.TrimSpace(string(text))); err == nil {
				if process, err := os.FindProcess(child); err == nil {
					_ = process.Kill()
				}
			}
		})
		begin := time.Now()
		if err := execVerify(context.Background(), binary, VerifySpec{Name: "the previous binary", URL: "ws://x"}); err != nil {
			t.Fatalf("error = %v, want a connection", err)
		}
		// It takes one second; without a limit, the child's minute.
		if took := time.Since(begin); took > 20*time.Second {
			t.Fatalf("waited %v for a process that is not the probe", took)
		}
	})

	t.Run("names the binary that failed", func(t *testing.T) {
		binary := filepath.Join(t.TempDir(), "agent")
		writeExecutable(t, binary, "#!/bin/sh\necho 'verify failed: no welcome' >&2\nexit 1\n")
		err := execVerify(context.Background(), binary, VerifySpec{Name: "the new binary", URL: "ws://x"})
		// The server and the host page read this sentence.
		if want := "the new binary failed its connection check (exit 1): verify failed: no welcome"; err == nil || err.Error() != want {
			t.Fatalf("error = %v, want %q", err, want)
		}
	})
}
