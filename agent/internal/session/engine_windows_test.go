package session_test

import (
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func TestNativeShellsEndWithTheirTest(t *testing.T) {
	t.Run("[TC-PDTERM-262][TC-PDTERM-265] shells closed while they start end within seconds", func(t *testing.T) {
		// Handles opened while the shells run: a number alone could name a later process.
		var started []windows.Handle
		var closed time.Time
		t.Run("two shells", func(t *testing.T) {
			engine := session.NewEngine(shells(t))
			// No output is waited for: a shell that is still starting can miss its
			// console closing, and shells fails the test when it has to kill one.
			defer func() { closed = time.Now(); engine.Close() }()
			for _, name := range []string{"one", "two"} {
				view, info, err := engine.Open(session.Request{Action: "create", Name: name, Cols: 80, Rows: 24})
				if err != nil {
					t.Fatal(err)
				}
				defer view.Close()
				shell, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(*info.PID))
				if err != nil {
					t.Fatal(err)
				}
				started = append(started, shell)
			}
		})
		if took := time.Since(closed); took > 10*time.Second {
			t.Errorf("the shells took %v to end", took)
		}
		if len(started) != 2 {
			t.Fatalf("started %d shells", len(started))
		}
		for i, shell := range started {
			if state, err := windows.WaitForSingleObject(shell, 0); state != windows.WAIT_OBJECT_0 {
				t.Errorf("shell %d still runs: %d %v", i, state, err)
			}
			_ = windows.CloseHandle(shell)
		}
	})
}
