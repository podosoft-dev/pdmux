package session_test

import (
	"testing"

	"golang.org/x/sys/windows"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func TestNativeShellsEndWithTheirTest(t *testing.T) {
	t.Run("[TC-PDTERM-262] no shell outlives a test that only closed its engine", func(t *testing.T) {
		// Handles opened while the shells run: a number alone could name a later process.
		var started []windows.Handle
		t.Run("two shells", func(t *testing.T) {
			engine := session.NewEngine(shells(t))
			defer engine.Close()
			defer prompted(t, engine)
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
