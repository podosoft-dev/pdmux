package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func mustPlan(t *testing.T, in LinkInput) LinkPlan {
	t.Helper()
	plan, err := PlanLink(in)
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

func argvs(steps []LinkStep) []string {
	out := make([]string, 0, len(steps))
	for _, step := range steps {
		out = append(out, string(step.Kind)+" "+strings.Join(step.Argv, " "))
	}
	return out
}

func TestLinkPlan(t *testing.T) {
	installer := map[string]string{
		"PATH": "/opt/tools/bin:/usr/bin:/bin", "SHELL": "/bin/zsh", "LANG": "ko_KR.UTF-8", "LC_TIME": "en_GB.UTF-8",
		"PDMUX_TOKEN": "secret-token", "PDMUX_CONFIG": "/x", "HOME": "/home/someone", "TMUX": "/tmp/tmux,1,0",
		"GH_TOKEN": "secret-gh", "NO_COLOR": "1",
	}

	t.Run("[TC-PDAGENT-137] linux: a systemd --user unit that never stops the engine", func(t *testing.T) {
		plan := mustPlan(t, LinkInput{ConfigPath: "/home/someone/.config/PDMux/link.json", Home: "/home/someone", UID: "1000", GOOS: "linux", Env: installer})
		if plan.Service != "pdmux-link.service" || plan.Binary != "/home/someone/.config/PDMux/pdmux-link" ||
			plan.Definition != "/home/someone/.config/systemd/user/pdmux-link.service" || plan.StateDir != "/home/someone/.config/PDMux/link.state" {
			t.Fatalf("paths: %+v", plan)
		}
		for _, line := range []string{
			`ExecStart="/home/someone/.config/PDMux/pdmux-link" run --config "/home/someone/.config/PDMux/link.json"`,
			"Restart=always", "KillMode=process", "StartLimitIntervalSec=0", "WantedBy=default.target",
			`Environment="PATH=/opt/tools/bin:/usr/bin:/bin"`, `Environment="LANG=ko_KR.UTF-8"`, `Environment="SHELL=/bin/zsh"`,
		} {
			if !strings.Contains(plan.Content, line+"\n") {
				t.Errorf("unit lacks %q:\n%s", line, plan.Content)
			}
		}
		for _, secret := range []string{"secret", "PDMUX_", "TMUX", "NO_COLOR", "HOME="} {
			if strings.Contains(plan.Content, secret) {
				t.Errorf("unit carries %q:\n%s", secret, plan.Content)
			}
		}
		want := map[string][]string{
			"install":    {"run systemctl --user daemon-reload", "run systemctl --user enable pdmux-link.service", "run systemctl --user restart pdmux-link.service"},
			"remove":     {"run systemctl --user disable --now pdmux-link.service"},
			"after":      {"run systemctl --user daemon-reload", "run systemctl --user reset-failed pdmux-link.service"},
			"selfBefore": {"run systemctl --user disable pdmux-link.service"},
			"selfAfter":  {"run systemctl --user --no-block stop pdmux-link.service"},
		}
		got := map[string][]string{
			"install": argvs(plan.Install), "remove": argvs(plan.BeforeRemove), "after": argvs(plan.AfterRemove),
			"selfBefore": argvs(plan.BeforeSelfRemove), "selfAfter": argvs(plan.AfterSelfRemove),
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("commands:\n got %v\nwant %v", got, want)
		}
		// A named second link and a value systemd would expand.
		named := mustPlan(t, LinkInput{ConfigPath: "/home/a b/link-dev.json", Name: "dev", Home: "/home/a b", GOOS: "linux", Env: map[string]string{"PATH": "/x%h/$HOME"}})
		if named.Service != "pdmux-link-dev.service" || !strings.Contains(named.Content, `ExecStart="/home/a b/pdmux-link-dev" run --config "/home/a b/link-dev.json"`) ||
			!strings.Contains(named.Content, `Environment="PATH=/x%%h/$$HOME"`) {
			t.Fatalf("named unit:\n%s", named.Content)
		}
	})

	t.Run("[TC-PDAGENT-138] macOS: a LaunchAgent that keeps running and abandons its process group", func(t *testing.T) {
		plan := mustPlan(t, LinkInput{ConfigPath: "/Users/someone/Library/Application Support/PDMux/link.json", Home: "/Users/someone", UID: "501", GOOS: "darwin", Env: installer})
		if plan.Service != "dev.pdmux.link" || plan.Definition != "/Users/someone/Library/LaunchAgents/dev.pdmux.link.plist" {
			t.Fatalf("paths: %+v", plan)
		}
		for _, fragment := range []string{
			"<key>Label</key>\n  <string>dev.pdmux.link</string>",
			"<string>/Users/someone/Library/Application Support/PDMux/pdmux-link</string>\n    <string>run</string>\n    <string>--config</string>\n    <string>/Users/someone/Library/Application Support/PDMux/link.json</string>",
			"<key>RunAtLoad</key>\n  <true/>", "<key>KeepAlive</key>\n  <true/>", "<key>AbandonProcessGroup</key>\n  <true/>",
			"<key>PATH</key>\n    <string>/opt/tools/bin:/usr/bin:/bin</string>",
			"<string>/Users/someone/Library/Logs/pdmux-link.log</string>",
		} {
			if !strings.Contains(plan.Content, fragment) {
				t.Errorf("plist lacks %q:\n%s", fragment, plan.Content)
			}
		}
		if strings.Contains(plan.Content, "secret") || strings.Contains(plan.Content, "PDMUX_") {
			t.Fatalf("plist carries a secret:\n%s", plan.Content)
		}
		want := []string{
			"run launchctl bootout gui/501/dev.pdmux.link",
			"run launchctl enable gui/501/dev.pdmux.link",
			"run launchctl bootstrap gui/501 /Users/someone/Library/LaunchAgents/dev.pdmux.link.plist",
		}
		if got := argvs(plan.Install); !reflect.DeepEqual(got, want) {
			t.Fatalf("install: %v", got)
		}
		if got := argvs(plan.AfterSelfRemove); !reflect.DeepEqual(got, []string{"run launchctl bootout gui/501/dev.pdmux.link"}) {
			t.Fatalf("self remove must end with bootout: %v", got)
		}
		if strings.Join(plan.Running, " ") != "launchctl print gui/501/dev.pdmux.link" {
			t.Fatalf("running: %v", plan.Running)
		}
	})

	t.Run("[TC-PDAGENT-139] windows: a per-user start at logon, no elevation", func(t *testing.T) {
		plan := mustPlan(t, LinkInput{ConfigPath: `C:\Users\someone\AppData\Roaming\PDMux\link.json`, Home: `C:\Users\someone`, GOOS: "windows", Env: installer})
		if plan.Binary != `C:\Users\someone\AppData\Roaming\PDMux\pdmux-link.exe` ||
			plan.Definition != `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\pdmux-link` {
			t.Fatalf("paths: %+v", plan)
		}
		line := `"C:\Users\someone\AppData\Roaming\PDMux\pdmux-link.exe" run --config "C:\Users\someone\AppData\Roaming\PDMux\link.json"`
		if plan.Content != line {
			t.Fatalf("run value = %s", plan.Content)
		}
		want := []string{
			"stop-pid ",
			`run reg add HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v pdmux-link /t REG_SZ /d ` + line + ` /f`,
			`start-detached C:\Users\someone\AppData\Roaming\PDMux\pdmux-link.exe run --config C:\Users\someone\AppData\Roaming\PDMux\link.json`,
		}
		if got := append(argvs(plan.BeforeInstall), argvs(plan.Install)...); !reflect.DeepEqual(got, want) {
			t.Fatalf("install:\n got %q\nwant %q", got, want)
		}
		if got := argvs(plan.BeforeRemove); !reflect.DeepEqual(got, []string{`run reg delete HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v pdmux-link /f`, "stop-pid "}) {
			t.Fatalf("remove: %q", got)
		}
		if _, err := PlanLink(LinkInput{ConfigPath: `link.json`, GOOS: "windows"}); err == nil {
			t.Fatal("a relative config path was accepted")
		}
		if _, err := PlanLink(LinkInput{ConfigPath: "/x/link.json", GOOS: "freebsd"}); err == nil {
			t.Fatal("an unsupported OS was accepted")
		}
	})

	t.Run("[TC-PDAGENT-140] the service carries PATH, the shell and the locale, nothing else", func(t *testing.T) {
		got := LinkServiceEnv(installer, "linux")
		want := [][2]string{{"LANG", "ko_KR.UTF-8"}, {"LC_TIME", "en_GB.UTF-8"}, {"PATH", "/opt/tools/bin:/usr/bin:/bin"}, {"SHELL", "/bin/zsh"}}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %v", got)
		}
		if got := LinkServiceEnv(installer, "windows"); got != nil {
			t.Fatalf("windows carried %v", got)
		}
	})
}

// recorder is a LinkSystem that records instead of acting.
type recorder struct {
	calls   []string
	running bool
}

func (r *recorder) system() LinkSystem {
	return LinkSystem{
		Run: func(argv []string) (string, error) {
			r.calls = append(r.calls, strings.Join(argv, " "))
			return "", nil
		},
		StartDetached: func(argv []string) (int, error) { r.calls = append(r.calls, "detached "+argv[0]); return 1, nil },
		Alive:         func(int, string) bool { return r.running },
		Stop:          func(pid int) error { r.calls = append(r.calls, "stop"); return nil },
		Sleep:         func(time.Duration) {},
	}
}

func TestLinkInstall(t *testing.T) {
	t.Run("[TC-PDAGENT-141] install writes, starts, upgrades in place and remove leaves nothing", func(t *testing.T) {
		home := t.TempDir()
		profile := filepath.Join(home, "profile")
		if err := os.MkdirAll(profile, 0o700); err != nil {
			t.Fatal(err)
		}
		source := filepath.Join(home, "pdmux-agent")
		if err := os.WriteFile(source, []byte("agent-v1"), 0o755); err != nil {
			t.Fatal(err)
		}
		plan := mustPlan(t, LinkInput{ConfigPath: filepath.Join(profile, "link.json"), Home: home, GOOS: "linux"})
		calls := &recorder{}
		result, err := InstallLink(plan, "", source, calls.system())
		if err != nil || !result.Installed || !result.Running || result.Binary != filepath.Join(profile, "pdmux-link") {
			t.Fatalf("install: %+v %v", result, err)
		}
		if data, _ := os.ReadFile(plan.Binary); string(data) != "agent-v1" {
			t.Fatalf("binary = %q", data)
		}
		if data, _ := os.ReadFile(plan.Definition); string(data) != plan.Content {
			t.Fatal("the unit on disk is not the plan's")
		}
		before, _ := os.Stat(plan.Binary)
		// The same binary again: not rewritten (an app start reconciles every time).
		if _, err := InstallLink(plan, "", source, calls.system()); err != nil {
			t.Fatal(err)
		}
		if after, _ := os.Stat(plan.Binary); !os.SameFile(before, after) {
			t.Fatal("an identical binary was copied again")
		}
		// A new binary: replaced atomically, service restarted.
		if err := os.WriteFile(source, []byte("agent-v2"), 0o755); err != nil {
			t.Fatal(err)
		}
		if _, err := InstallLink(plan, "", source, calls.system()); err != nil {
			t.Fatal(err)
		}
		if data, _ := os.ReadFile(plan.Binary); string(data) != "agent-v2" {
			t.Fatalf("upgrade left %q", data)
		}
		restarts := 0
		for _, call := range calls.calls {
			if call == "systemctl --user restart pdmux-link.service" {
				restarts++
			}
		}
		if restarts != 3 {
			t.Fatalf("restarts = %d, calls %v", restarts, calls.calls)
		}
		calls.calls = nil
		for range 2 { // idempotent
			if err := RemoveLink(plan, calls.system(), false); err != nil {
				t.Fatal(err)
			}
		}
		for _, path := range []string{plan.Binary, plan.Definition, plan.StateDir} {
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Errorf("%s is left after remove", path)
			}
		}
		if entries, _ := os.ReadDir(profile); len(entries) != 0 {
			t.Errorf("profile holds %v after remove", entries)
		}
	})

	t.Run("[TC-PDAGENT-142] install refuses a config that is not a link's, without printing its token", func(t *testing.T) {
		home := t.TempDir()
		path := filepath.Join(home, "agent.json")
		if err := os.WriteFile(path, []byte(`{"server":"https://pdmux.example","token":"pdmx_secret_value"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		var out, errOut bytes.Buffer
		calls := &recorder{}
		system := calls.system()
		code := Main(t.Context(), []string{"link", "install", "--config", path}, Deps{Stdout: &out, Stderr: &errOut, Home: home, Executable: path, GOOS: "linux", LinkSystem: &system, Env: map[string]string{}})
		if code != exitRefused || len(calls.calls) != 0 {
			t.Fatalf("code %d calls %v", code, calls.calls)
		}
		if !strings.Contains(errOut.String(), `"role": "link"`) || strings.Contains(out.String()+errOut.String(), "pdmx_secret_value") {
			t.Fatalf("stdout %q stderr %q", out.String(), errOut.String())
		}
		// With the role it installs and prints one JSON line.
		if err := os.WriteFile(path, []byte(`{"server":"https://pdmux.example","token":"pdmx_secret_value","role":"link"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		calls.running = false
		out.Reset()
		system.Run = func(argv []string) (string, error) {
			calls.calls = append(calls.calls, strings.Join(argv, " "))
			return "", nil
		}
		code = Main(t.Context(), []string{"link", "install", "--config", path, "--name", "t1"}, Deps{Stdout: &out, Stderr: &errOut, Home: home, Executable: path, GOOS: "linux", LinkSystem: &system, Env: map[string]string{}})
		var printed map[string]any
		if err := json.Unmarshal(out.Bytes(), &printed); err != nil || code != exitOK || printed["service"] != "pdmux-link-t1.service" || printed["running"] != true {
			t.Fatalf("code %d out %q", code, out.String())
		}
		if strings.Contains(strings.Join(calls.calls, " "), "pdmx_secret_value") {
			t.Fatal("the token reached a command line")
		}
	})

	t.Run("[TC-PDAGENT-143] a link keeps its state beside its config", func(t *testing.T) {
		home := t.TempDir()
		path := filepath.Join(home, "link.json")
		if err := os.WriteFile(path, []byte(`{"server":"https://pdmux.example","token":"t","role":"link","sessionRoot":"`+filepath.ToSlash(filepath.Join(home, "engines"))+`"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PDMUX_STATE_DIR", "")
		var seen DaemonConfig
		var stateDir string
		code := Main(t.Context(), []string{"run", "--config", path}, Deps{Home: home, Env: map[string]string{}, Stdout: &bytes.Buffer{}, Stderr: &bytes.Buffer{},
			Daemon: func(_ context.Context, cfg DaemonConfig) error {
				seen = cfg
				stateDir = os.Getenv("PDMUX_STATE_DIR")
				return nil
			}})
		if code != exitOK || seen.Role != "link" || seen.SessionRoot != filepath.Join(home, "engines") {
			t.Fatalf("code %d config %+v", code, seen)
		}
		if stateDir != filepath.Join(home, "link.state") {
			t.Fatalf("state dir = %q", stateDir)
		}
	})

	t.Run("[TC-PDAGENT-144] session root prints the root a config resolves to", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("PDMUX_STATE_DIR", filepath.Join(home, "state"))
		embedded := filepath.Join(home, "agent.json")
		if err := os.WriteFile(embedded, []byte(`{"server":"https://pdmux.example","token":"t"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if code := Main(t.Context(), []string{"session", "root", "--config", embedded}, Deps{Home: home, Stdout: &out, Stderr: &bytes.Buffer{}}); code != exitOK {
			t.Fatalf("code %d", code)
		}
		root := strings.TrimSpace(out.String())
		if !strings.HasPrefix(root, filepath.Join(home, "state", "sessions")+string(filepath.Separator)) {
			t.Fatalf("root %q", root)
		}
		link := filepath.Join(home, "link.json")
		document, _ := json.Marshal(map[string]string{"server": "https://pdmux.example", "token": "t", "role": "link", "sessionRoot": root})
		if err := os.WriteFile(link, document, 0o600); err != nil {
			t.Fatal(err)
		}
		out.Reset()
		Main(t.Context(), []string{"session", "root", "--config", link}, Deps{Home: home, Stdout: &out, Stderr: &bytes.Buffer{}})
		if got := strings.TrimSpace(out.String()); got != root {
			t.Fatalf("link root %q, want %q", got, root)
		}
	})
}
