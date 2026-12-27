//go:build unix

package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

type launchLab struct {
	*serviceLab
	label, path, loaded, domain string
	// spawn is the class launchctl prints for the job, "" for none.
	spawn        string
	pid          int
	file         launchdDefinition
	writes       int
	fail, ignore bool
}

func launchFixture(t *testing.T, label string, system bool) *launchLab {
	l := &launchLab{serviceLab: newServiceLab(t, userAgent, 501), label: label, pid: 4242, domain: "gui/501"}
	root := l.roots.UserLaunchd
	if system {
		root = l.roots.SystemLaunchd
		l.domain = "system"
	}
	l.path = filepath.Join(root, label+".plist")
	l.loaded = l.path
	l.file = launchdDefinition{Label: label, ProcessType: "Background", ProgramArguments: []string{"/agent", "run"}}
	if strings.HasPrefix(label, "dev.pdmux.link") {
		l.file.ProgramArguments = append(l.file.ProgramArguments, "--config", "/link.json")
	}
	writeFileAt(t, l.path, "fixture", 0644)
	return l
}

func (l *launchLab) wire(s *ServiceRepair) {
	s.host.goos = "darwin"
	s.launchLabel = l.label
	s.host.run = func(_ context.Context, env, args []string) (string, error) {
		if !slices.Equal(env, []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL=C"}) {
			l.t.Fatal("unexpected environment")
		}
		switch {
		case len(args) == 3 && args[0] == "/bin/launchctl" && args[1] == "print":
			if args[2] != l.domain+"/"+l.label {
				return "", os.ErrNotExist
			}
			said := fmt.Sprintf("\tpath = %s\n\tprogram = /agent\n\tpid = %d\n", l.loaded, l.pid)
			if l.spawn != "" {
				said += "\tspawn type = " + l.spawn + "\n"
			}
			return said, nil
		case slices.Equal(args, []string{"/usr/bin/plutil", "-convert", "json", "-o", "-", l.path}):
			data, err := json.Marshal(l.file)
			return string(data), err
		default:
			want := []string{"/usr/bin/plutil", "-replace", "ProcessType", "-string", "Standard", l.path}
			if l.domain == "system" && s.uid != 0 {
				want = append([]string{"/usr/bin/sudo", "-n"}, want...)
			}
			if !slices.Equal(args, want) {
				l.t.Fatalf("unexpected command: %v", args)
			}
			l.writes++
			if l.fail {
				return "", errors.New("private error")
			}
			if !l.ignore {
				l.file.ProcessType = "Standard"
			}
			return "", nil
		}
	}
}

func TestNativeLaunchdRepair(t *testing.T) {
	t.Run("[TC-PDAGENT-629] repair each installed job once on startup", func(t *testing.T) {
		for _, label := range []string{"dev.pdmux.agent", "dev.pdmux.agent.work", "dev.pdmux.link", "dev.pdmux.link.work"} {
			l := launchFixture(t, label, false)
			s := l.agent(AgentVersion)
			l.wire(s)
			s.Run(t.Context())
			s.Run(t.Context())
			if l.writes != 1 || l.file.ProcessType != "Standard" {
				t.Fatalf("%s: %d writes, %s", label, l.writes, l.file.ProcessType)
			}
		}
	})
	t.Run("[TC-PDAGENT-630] refuse a failed or ineffective repair before swapping, never at rollback", func(t *testing.T) {
		for _, mode := range []string{"denied", "unchanged", "disabled", "success"} {
			l := launchFixture(t, LaunchdLabel, false)
			l.fail, l.ignore = mode == "denied", mode == "unchanged"
			cfg := map[string]any{"serviceRepair": mode != "disabled"}
			code, why := l.tryUpdate("", cfg, l.wire)
			wantWrites := 1
			if mode == "disabled" {
				wantWrites = 0
			}
			if (code == 0) != (mode == "success") || strings.Contains(why, "private") || l.writes != wantWrites {
				t.Fatalf("%s: %d %s, writes %d", mode, code, why, l.writes)
			}
			s := l.agent(AgentVersion)
			l.wire(s)
			if s.KeepSessions(t.Context()) != "" {
				t.Fatal("blocked rollback")
			}
		}
	})
	t.Run("[TC-PDAGENT-631] leave other jobs and unsafe files alone", func(t *testing.T) {
		for _, mode := range []string{"shell", "foreign", "path", "label", "command", "symlink", "other OS"} {
			l := launchFixture(t, LaunchdLabel, false)
			s := l.agent(AgentVersion)
			l.wire(s)
			switch mode {
			case "shell":
				l.pid++
			case "foreign":
				s.launchLabel = "some.job"
			case "path":
				l.loaded += "-other"
			case "label":
				l.file.Label += ".else"
			case "command":
				l.file.ProgramArguments[1] = "doctor"
			case "symlink":
				if err := os.Rename(l.path, l.path+".real"); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(l.path+".real", l.path); err != nil {
					t.Fatal(err)
				}
			case "other OS":
				s.host.goos = "windows"
			}
			why := s.repairLaunchd(t.Context())
			if (why == "") != (mode == "shell" || mode == "foreign" || mode == "other OS") || l.writes != 0 {
				t.Fatalf("%s: %s (%d writes)", mode, why, l.writes)
			}
		}
	})
	t.Run("[TC-PDAGENT-632] restrict system repairs to the matching job and one key", func(t *testing.T) {
		for _, uid := range []int{0, 501} {
			l := launchFixture(t, "dev.pdmux.agent.build", true)
			s := l.agent(AgentVersion)
			s.uid = uid
			l.wire(s)
			if why := s.repairLaunchd(t.Context()); why != "" || l.writes != 1 {
				t.Fatalf("%s: %d writes", why, l.writes)
			}
		}
	})
}

// Use the platform plist editor on an isolated installer file. Only job
// discovery is substituted. This never registers a launchd service.
func TestNativeLaunchdPlist(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("requires macOS plutil")
	}
	t.Run("[TC-PDAGENT-629] the real plist editor preserves other settings", func(t *testing.T) {
		l := launchFixture(t, LaunchdLabel, false)
		in := systemInstall()
		in.Home, in.GOOS, in.User = l.home, "darwin", true
		text := RenderPlist(in, "/agent", "/tmp/agent.log")
		before := strings.Replace(text, "<string>Standard</string>", "<string>Background</string>", 1)
		if before == text {
			t.Fatal("missing Standard")
		}
		if err := os.WriteFile(l.path, []byte(before), 0644); err != nil {
			t.Fatal(err)
		}
		s := l.agent(AgentVersion)
		l.wire(s)
		fake := s.host.run
		edits := 0
		s.host.run = func(ctx context.Context, env, args []string) (string, error) {
			if args[0] == "/bin/launchctl" {
				return fake(ctx, env, args)
			}
			if args[0] != "/usr/bin/plutil" || args[len(args)-1] != l.path {
				t.Fatalf("unexpected command %v", args)
			}
			if args[1] == "-replace" {
				edits++
			}
			return runServiceCommand(ctx, env, args)
		}
		dump := func() string {
			data, err := runServiceCommand(t.Context(), nil, []string{"/usr/bin/plutil", "-convert", "xml1", "-o", "-", l.path})
			if err != nil {
				t.Fatal(err)
			}
			return data
		}
		want := strings.Replace(dump(), "<string>Background</string>", "<string>Standard</string>", 1)
		for range 2 {
			if why := s.repairLaunchd(t.Context()); why != "" {
				t.Fatal(why)
			}
		}
		if edits != 1 || dump() != want {
			t.Fatal("unexpected plist change")
		}
	})
}
