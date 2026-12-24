package update

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// A build on trial whose service gives it a config it refuses never reaches Startup.
func TestRefusedOnTrial(t *testing.T) {
	const why = "config file /gone.json cannot be read"
	// onTrial is the first start of the new build after a whole update.
	onTrial := func(t *testing.T) (*harness, func() *Engine) {
		t.Helper()
		h := newHarness(t)
		h.run()
		return h, func() *Engine {
			fresh := newRestarted(t, h, "0.2.0")
			fresh.opt.Ability = func() protocol.AgentUpdateAbility { return protocol.AgentUpdateAbility{CanRestart: true} }
			return fresh
		}
	}
	reported := func(t *testing.T, h *harness) protocol.UpdateStatus {
		t.Helper()
		var all []protocol.UpdateStatus
		newRestarted(t, h, "0.1.0").Connected(func(status protocol.UpdateStatus) { all = append(all, status) })
		if len(all) != 1 || all[0].Code == nil {
			t.Fatalf("reported %+v, want one status with a code", all)
		}
		return all[0]
	}

	t.Run("[TC-PDAGENT-622] refused starts are attempts, and the old binary comes back after the usual number", func(t *testing.T) {
		h, fresh := onTrial(t)
		for start := 1; start <= DefaultMaxAttempts; start++ {
			if fresh().Refused(why) || readFile(t, h.exe) != newBinary {
				t.Fatalf("start %d went back already", start)
			}
		}
		if !fresh().Refused(why) || readFile(t, h.exe) != oldBinary {
			t.Fatal("the old binary is not back")
		}
		status := reported(t, h)
		if status.Phase != protocol.PhaseRolledBack || *status.Code != CodeProbationAttempts || !strings.Contains(status.Message, why) {
			t.Fatalf("reported %+v", status)
		}
	})

	t.Run("[TC-PDAGENT-622] refused starts and starts that do not connect count together", func(t *testing.T) {
		h, fresh := onTrial(t)
		if fresh().Refused(why) || fresh().Startup().Exit || fresh().Refused(why) {
			t.Fatal("went back too early")
		}
		if !fresh().Startup().Exit || readFile(t, h.exe) != oldBinary {
			t.Fatal("the old binary is not back")
		}
	})

	t.Run("[TC-PDAGENT-622] a refused start after the deadline goes back at once", func(t *testing.T) {
		h, fresh := onTrial(t)
		late := fresh()
		late.opt.Now = func() time.Time { return h.now.Add(301 * time.Second) }
		if !late.Refused(why) || readFile(t, h.exe) != oldBinary {
			t.Fatal("the old binary is not back")
		}
		if status := reported(t, h); *status.Code != CodeProbationExpired || !strings.Contains(status.Message, why) {
			t.Fatalf("reported %+v", status)
		}
	})

	t.Run("[TC-PDAGENT-622] without a binary to go back to the trial ends, and the start is refused", func(t *testing.T) {
		h, fresh := onTrial(t)
		if err := os.Remove(h.exe + ".bak"); err != nil {
			t.Fatal(err)
		}
		for range 2 * DefaultMaxAttempts {
			if fresh().Refused(why) {
				t.Fatal("says that the old binary is back")
			}
		}
		if status := reported(t, h); *status.Code != CodeRollbackFailed {
			t.Fatalf("reported %+v", status)
		}
	})

	t.Run("[TC-PDAGENT-622] only a start of the build on trial by its service counts", func(t *testing.T) {
		for name, change := range map[string]func(*testing.T, *Engine){
			"no trial":        func(t *testing.T, e *Engine) { _ = clearPending(e.dir) },
			"another version": func(_ *testing.T, e *Engine) { e.opt.Version = "0.3.0" },
			"another file": func(t *testing.T, e *Engine) {
				e.opt.ExePath += "-second"
				writeExecutable(t, e.opt.ExePath, newBinary)
			},
			"typed in a shell": func(_ *testing.T, e *Engine) {
				e.opt.Ability = func() protocol.AgentUpdateAbility { return protocol.AgentUpdateAbility{} }
			},
		} {
			h, fresh := onTrial(t)
			for range 2 * DefaultMaxAttempts {
				engine := fresh()
				change(t, engine)
				if engine.Refused(why) {
					t.Fatalf("%s: went back", name)
				}
			}
			if got := readFile(t, h.exe); got != newBinary {
				t.Fatalf("%s: installed %q", name, got)
			}
			if pending, ok, _ := readPending(fresh().Dir()); ok != (name != "no trial") || pending.Attempts != 0 {
				t.Fatalf("%s: marker %+v, there: %v", name, pending, ok)
			}
		}
	})
}
