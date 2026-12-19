//go:build !windows

package cli

import (
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

func TestNativeShellSessionID(t *testing.T) {
	t.Run("[TC-PDAUTO-020] a native shell knows its session, never an inherited one", func(t *testing.T) {
		// An agent started from inside a session inherits that session's ID; its
		// own shells must not report as that session.
		t.Setenv(sys.EnvSessionID, "00000000-0000-4000-8000-000000000000")
		engine := session.NewEngineWithSpawn(nativeShell)
		defer engine.Close()
		view, info, err := engine.Open(session.Request{Action: "create", Name: "env", Cols: 100, Rows: 20})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		if err := view.Apply(session.Request{Action: "input", Data: "echo \"SID=[$" + sys.EnvSessionID + "]\"\r"}); err != nil {
			t.Fatal(err)
		}
		want := "SID=[" + info.ID + "]"
		deadline := time.Now().Add(5 * time.Second)
		for {
			_, lines, _, err := engine.Tail(info.ID)
			screen := strings.Join(lines, "\n")
			if err == nil && strings.Contains(screen, want) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("shell did not see %s:\n%s", want, screen)
			}
			time.Sleep(20 * time.Millisecond)
		}
	})
}
