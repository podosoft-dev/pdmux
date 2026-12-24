package session_test

import (
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func TestNativeShellIcon(t *testing.T) {
	t.Run("[TC-PDHOST-132] the Windows process snapshot identifies a running ConPTY shell", func(t *testing.T) {
		engine := session.NewEngine(shells(t))
		defer engine.Close()
		view, info, err := engine.Open(session.Request{Action: "create", Name: "display", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		observer := activity.NewObserver(activity.Options{})
		target := activity.Target{ShellPID: *info.PID}
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
			pass := observer.Begin()
			shell, _ := pass.DisplayNames(target, nil, info.CreatedAt)
			pass.End()
			if shell != nil && (*shell == "cmd" || *shell == "powershell" || *shell == "pwsh") {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatal("could not identify the native shell")
	})
}
