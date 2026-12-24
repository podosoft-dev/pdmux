package agent

import (
	"context"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

func TestSessionDisplay(t *testing.T) {
	table := fakeProcTable{
		{PID: 10, PGID: 10, TPGID: 10, Comm: "bash"},
		{PID: 20, PGID: 20, TPGID: 30, Comm: "zsh"},
		{PID: 30, PPID: 20, PGID: 30, TPGID: 30, Comm: "nvim"},
	}
	t.Run("[TC-PDHOST-131] the session icon comes from the pane that supplied the activity", func(t *testing.T) {
		observer := activity.NewObserver(activity.Options{Snapshot: table.snapshot})
		panes := []activity.Pane{{Session: "$0", ID: "%0", PID: 10}, {Session: "$0", ID: "%1", PID: 20}}
		pass := observer.Begin()
		defer pass.End()
		judged, _, _, pid := judgeTmuxSession(context.Background(), observer, pass, "", "$0", panes)
		if judged == nil || judged.State != activity.StateProgram || pid != 20 {
			t.Fatal("wrong foreground pane")
		}
		shell, program := pass.DisplayNames(activity.Target{ShellPID: pid}, judged, 0)
		if shell == nil || *shell != "zsh" || program == nil || *program != "nvim" {
			t.Fatal("wrong pane labels")
		}
		watch := newTmuxServerWatch("", time.Now())
		session := tmuxRow("editor", "$0")
		session.Shell, session.ForegroundProgram = shell, program
		watch.read(&collect.SessionReading{}, []protocol.MuxSession{session}, 0, 0)
		stale, _ := watch.read(&collect.SessionReading{TmuxUnknown: true}, nil, 0, 0)
		if len(stale) != 1 || stale[0].Shell != nil || stale[0].ForegroundProgram != nil {
			t.Fatal("replayed a stale label")
		}
	})
	t.Run("[TC-PDHOST-131] native display follows the foreground reported by the engine", func(t *testing.T) {
		observer := activity.NewObserver(activity.Options{Snapshot: table.snapshot})
		rows := []protocol.MuxSession{nativeRow("editor", "native")}
		table[1].TPGID = 20
		infos := map[string]nativeSession.Info{"native": {ID: "native", PID: new(20), Activity: &nativeSession.Activity{ForegroundPgid: 30}}}
		annotateActivity(context.Background(), observer, &nativeSession.Client{}, rows, infos, time.Now())
		s := rows[0]
		if s.Shell == nil || *s.Shell != "zsh" || s.ForegroundProgram == nil || *s.ForegroundProgram != "nvim" || s.Activity == nil || s.Activity.State != activity.StateProgram {
			t.Fatal("missing native foreground")
		}
	})
}
