//go:build unix

package cli

import (
	"context"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestDoctorLocalNetwork(t *testing.T) {
	// The whole report, for the config the job's agent reads.
	report := func(t *testing.T, goos string, system bool) string {
		t.Helper()
		l := launchFixture(t, LaunchdLabel, system)
		folder := l.roots.UserConfig
		if system {
			folder = l.roots.SystemConfig
		}
		config := filepath.Join(folder, "agent.json")
		writeFileAt(t, config, `{"server":"https://pdmux.example.com","token":"`+commandToken+`"}`, 0o600)
		s := l.agent(AgentVersion)
		l.wire(s)
		s.host.goos = goos
		var out strings.Builder
		code := Main(context.Background(), []string{"doctor", "--config", config}, Deps{
			Stdout: &out, Stderr: &out, Env: map[string]string{}, Home: t.TempDir(), GOOS: goos, Service: &s.host,
			Which: func(string) bool { return true },
			Probe: func(context.Context, string, string) ProbeResult { return ProbeResult{OK: true} },
		})
		if code != exitOK {
			t.Fatalf("exit %d:\n%s", code, &out)
		}
		return out.String()
	}
	line := regexp.MustCompile(`(?m)^(\S+) +local network +(.*)$`)

	t.Run("[TC-PDAGENT-641] says where the permission of an agent of one account is, and that this report can pass without it", func(t *testing.T) {
		said := line.FindStringSubmatch(report(t, "darwin", false))
		if said == nil || said[1] != "PASS" {
			t.Fatalf("says %q", said)
		}
		for _, part := range []string{"every program in its sessions", "No route to host", "System Settings > Privacy & Security > Local Network", "starts with pdmux-agent", "from Terminal or over ssh are always allowed"} {
			if !strings.Contains(said[2], part) {
				t.Errorf("does not say %q: %s", part, said[2])
			}
		}
	})

	t.Run("[TC-PDAGENT-641] says nothing where no permission is needed", func(t *testing.T) {
		if text := report(t, "darwin", true); line.MatchString(text) {
			t.Errorf("a system service:\n%s", text)
		}
		if text := report(t, "linux", false); line.MatchString(text) {
			t.Errorf("Linux:\n%s", text)
		}
		own := Instance{User: true, Platform: PlatformLaunchd, UnitPath: "/agent.plist", ConfigPath: "/agent.json"}
		for name, test := range map[string]struct {
			installed []Instance
			config    string
		}{
			"none installed":    {config: "/agent.json"},
			"another config's":  {[]Instance{own}, "/other.json"},
			"no config file":    {[]Instance{{User: true, Platform: PlatformLaunchd, UnitPath: "/agent.plist"}}, ""},
			"nothing starts it": {[]Instance{{User: true, Platform: PlatformLaunchd, ConfigPath: "/agent.json"}}, "/agent.json"},
		} {
			if check, ok := doctorLocalNetwork("darwin", test.installed, test.config); ok {
				t.Errorf("%s: %+v", name, check)
			}
		}
		if _, ok := doctorLocalNetwork("darwin", []Instance{own}, "/agent.json"); !ok {
			t.Error("the same agent with everything says nothing")
		}
	})
}
