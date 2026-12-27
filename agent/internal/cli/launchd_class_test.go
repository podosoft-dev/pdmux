//go:build unix

package cli

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestLaunchdClass(t *testing.T) {
	t.Run("[TC-PDAGENT-638] an agent that macOS runs in its slow class says so, and what ends that", func(t *testing.T) {
		for name, test := range map[string]struct {
			system    bool
			spawn     string
			set       func(l *launchLab, s *ServiceRepair)
			code, say string
		}{
			"corrected now":          {spawn: "background (5)", code: "service.slow_restart", say: byRestart},
			"corrected before":       {spawn: "background (5)", set: func(l *launchLab, _ *ServiceRepair) { l.file.ProcessType = "Standard" }, code: "service.slow_restart", say: byRestart},
			"never had one":          {spawn: "background (5)", set: func(l *launchLab, _ *ServiceRepair) { l.file.ProcessType = "" }, code: "service.slow_restart", say: byRestart},
			"a system service":       {spawn: "background (5)", system: true, code: "service.slow_restart", say: byRestart},
			"not correctable":        {spawn: "background (5)", set: func(l *launchLab, _ *ServiceRepair) { l.fail = true }, code: "service.slow_not_fixed", say: notCorrected},
			"read again since":       {spawn: "daemon (3)", set: func(l *launchLab, _ *ServiceRepair) { l.file.ProcessType = "Standard" }},
			"launchctl does not say": {},
			"switched off":           {spawn: "background (5)", set: func(_ *launchLab, s *ServiceRepair) { s.Off = true }},
			"started in a terminal":  {spawn: "background (5)", set: func(l *launchLab, _ *ServiceRepair) { l.pid++ }},
		} {
			t.Run(name, func(t *testing.T) {
				l := launchFixture(t, LaunchdLabel, test.system)
				l.spawn = test.spawn
				s := l.agent(AgentVersion)
				l.wire(s)
				if test.set != nil {
					test.set(l, s)
				}
				s.Run(t.Context())
				notices := s.Notices()
				if test.code == "" {
					if notices != nil {
						t.Fatalf("says %+v", notices)
					}
					return
				}
				if len(notices) != 1 || notices[0].Level != protocol.DiagnosticWarn || notices[0].Code != test.code || !strings.HasPrefix(notices[0].Message, slowedDown) || !strings.HasSuffix(notices[0].Message, test.say) {
					t.Fatalf("says %+v", notices)
				}
			})
		}
	})

	t.Run("[TC-PDAGENT-639] the slow class keeps no update back, and no command stops or starts the job", func(t *testing.T) {
		l := launchFixture(t, LaunchdLabel, false)
		l.spawn = "background (5)"
		// wire ends the test at any command but print, and plutil on the job's own file.
		if code, why := l.tryUpdate("", map[string]any{}, l.wire); code != 0 || l.writes != 1 {
			t.Fatalf("%d %s, %d writes", code, why, l.writes)
		}
	})

	t.Run("[TC-PDAGENT-640] doctor says whether macOS slows the agent down, and what to do", func(t *testing.T) {
		for name, test := range map[string]struct {
			system, off bool
			spawn       string
			set         func(l *launchLab)
			warn        bool
			want, never string
		}{
			"corrected":          {spawn: "background (5)", set: func(l *launchLab) { l.file.ProcessType = "Standard" }, warn: true, want: notReadAgain + byRestart, never: "plutil"},
			"a system service":   {spawn: "background (5)", system: true, set: func(l *launchLab) { l.file.ProcessType = "Standard" }, warn: true, want: notReadAgain + byRestart, never: "plutil"},
			"the file asks":      {spawn: "background (5)", warn: true, want: byRestart + " Before that, run: plutil -replace ProcessType -string Standard '", never: "sudo"},
			"a system file":      {spawn: "background (5)", system: true, warn: true, want: byRestart + " Before that, run: sudo plutil -replace ProcessType -string Standard '"},
			"switched off":       {spawn: "background (5)", off: true, want: "plutil -replace"},
			"an unread file":     {spawn: "background (5)", set: func(l *launchLab) { l.file.Label += ".else" }, warn: true, want: "cannot be read: ", never: "plutil"},
			"not slowed down":    {spawn: "daemon (3)", want: LaunchdLabel + ": macOS does not run it as a background job (its launchd type is daemon)"},
			"no class is said":   {want: "is not known"},
			"launchd has it not": {spawn: "background (5)", set: func(l *launchLab) { l.domain = "gui/none" }, want: "is not known"},
		} {
			t.Run(name, func(t *testing.T) {
				l := launchFixture(t, LaunchdLabel, test.system)
				if !test.system {
					l.domain = fmt.Sprintf("gui/%d", os.Getuid())
				}
				l.spawn = test.spawn
				if test.set != nil {
					test.set(l)
				}
				check, ok := l.doctorLine(test.off)
				if !ok || !check.OK || check.Warn != test.warn || !strings.Contains(check.Detail, test.want) || test.never != "" && strings.Contains(check.Detail, test.never) || l.writes != 0 {
					t.Fatalf("%v %+v, %d writes", ok, check, l.writes)
				}
			})
		}
		// Another config's agent, or none that launchd starts.
		l := launchFixture(t, LaunchdLabel, false)
		if err := os.Remove(l.path); err != nil {
			t.Fatal(err)
		}
		if check, ok := l.doctorLine(false); ok {
			t.Fatalf("says %+v of no service", check)
		}
	})
}

// doctorLine is doctor's line for the config that the job's agent reads.
func (l *launchLab) doctorLine(off bool) (Check, bool) {
	l.t.Helper()
	folder := l.roots.UserConfig
	if l.domain == "system" {
		folder = l.roots.SystemConfig
	}
	config := filepath.Join(folder, "agent.json")
	writeFileAt(l.t, config, "{}", 0o600)
	s := l.agent(AgentVersion)
	l.wire(s)
	return s.host.doctorService(l.t.Context(), ScanInstances(InstancesInput{Roots: l.roots}), config, off)
}
