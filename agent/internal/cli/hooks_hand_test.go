//go:build unix

package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// hand runs a command of the binary as a person of this account would.
func (h *autoHost) hand(version string, change func(*Deps), argv ...string) (string, int) {
	h.t.Helper()
	var out bytes.Buffer
	deps := Deps{Stdout: &out, Stderr: &out, Home: h.home, Executable: h.binary, Env: map[string]string{},
		CLIVersion: func(string) string { return version }}
	if change != nil {
		change(&deps)
	}
	code := Main(h.t.Context(), argv, deps)
	return out.String(), code
}

func TestHooksByHand(t *testing.T) {
	everything := programsAt(map[string]string{"claude": "2.1.348", "opencode": "1.19.6"})

	t.Run("[TC-PDAGENT-425] uninstall takes out only the agent's and the agent does not put them back; install switches it on again", func(t *testing.T) {
		h := newAutoHost(t)
		before := h.theirs()
		h.run(h.agent(), everything, false, "claude")
		if out, code := h.hand("2.1.348", nil, "hooks", "uninstall"); code != 0 || !strings.Contains(out, "removed") {
			t.Fatalf("%d %s", code, out)
		}
		plugin := filepath.Join(h.opencode, "plugins", "pdmux-activity.js")
		gone := func() bool {
			_, one := os.Lstat(h.folder())
			_, two := os.Lstat(plugin)
			return os.IsNotExist(one) && os.IsNotExist(two)
		}
		if !gone() || h.theirs() != before {
			t.Fatalf("after uninstall:\n%s", h.theirs())
		}
		for _, provider := range []string{"claude", "opencode"} {
			h.wantReason(h.run(h.agent(), everything, false, provider), reasonOffAccount)
		}
		if !gone() {
			t.Fatal("the agent put them back")
		}
		if out, _ := h.hand("2.1.348", nil, "hooks", "status"); !strings.Contains(out, "switched off") {
			t.Fatalf("status: %s", out)
		}

		// One program on again, the other stays off.
		if out, code := h.hand("2.1.348", nil, "hooks", "install", "--provider", "claude", "--no-statusline"); code != 0 {
			t.Fatalf("%d %s", code, out)
		}
		if h.theirs() != before || len(h.events()) != 11 {
			t.Fatalf("install changed more than its folder:\n%s", h.theirs())
		}
		if out, _ := h.hand("2.1.348", nil, "hooks", "status", "--provider", "claude"); !strings.Contains(out, "installed  "+h.folder()) {
			t.Fatalf("status: %s", out)
		}
		program := h.run(h.agent(), everything, false, "claude")
		h.wantReason(program, "")
		if *program.By != "person" || program.At != nil {
			t.Fatalf("%+v", program)
		}
		h.wantReason(h.run(h.agent(), everything, false, "opencode"), reasonOffAccount)
		// The agent keeps what a person installed up to date like its own.
		h.run(h.agent(), claudeAt("2.1.200"), false, "claude")
		if slices.Contains(h.events(), "Interrupt") {
			t.Fatal("not kept up to date")
		}
		if out, code := h.hand("2.1.348", nil, "hooks", "install", "--no-statusline"); code != 0 {
			t.Fatalf("%d %s", code, out)
		}
		h.wantReason(h.run(h.agent(), everything, false, "opencode"), "")
	})

	t.Run("[TC-PDAGENT-425] after a person deleted the folder, install puts it back and the agent looks after it again", func(t *testing.T) {
		h := newAutoHost(t)
		h.run(h.agent(), everything, false, "claude")
		_ = os.RemoveAll(h.folder())
		h.wantReason(h.run(h.agent(), everything, false, "claude"), reasonRemoved)
		h.hand("2.1.348", nil, "hooks", "install", "--no-statusline")
		h.wantReason(h.run(h.agent(), everything, false, "claude"), "")
		if len(h.events()) != 11 {
			t.Fatal("not back")
		}
	})

	t.Run("[TC-PDAGENT-425] a folder a person changed is left, with its path, by both commands; a dry run writes nothing", func(t *testing.T) {
		h := newAutoHost(t)
		before := treeOf(t, h.home)
		for _, argv := range [][]string{{"hooks", "install", "--dry-run"}, {"hooks", "uninstall", "--dry-run"}} {
			if out, code := h.hand("2.1.348", nil, argv...); code != 0 {
				t.Fatalf("%v: %d %s", argv, code, out)
			}
		}
		h.wantNothing(before)
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		writeFileAt(t, filepath.Join(h.folder(), folderHooks), `{"hooks": {}}`, 0o600)
		before = treeOf(t, h.folder())
		if out, code := h.hand("2.1.348", nil, "hooks", "install", "--provider", "claude", "--no-statusline"); code == 0 || !strings.Contains(out, "changed by hand") || !strings.Contains(out, h.folder()) {
			t.Fatalf("install: %d %s", code, out)
		}
		if out, code := h.hand("2.1.348", nil, "hooks", "uninstall", "--provider", "claude"); code != 0 || !strings.Contains(out, "left as it is") || !strings.Contains(out, h.folder()) {
			t.Fatalf("uninstall: %d %s", code, out)
		}
		if after := treeOf(t, h.folder()); after != before {
			t.Fatalf("changed:\n%s", after)
		}
	})

	t.Run("[TC-PDAGENT-425] install for an older Claude Code writes settings.json, and the folder never doubles it", func(t *testing.T) {
		h := newAutoHost(t)
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		if out, code := h.hand("", nil, "hooks", "install", "--provider", "claude", "--no-statusline"); code != 0 {
			t.Fatalf("%d %s", code, out)
		}
		if len(h.events()) != 0 {
			t.Fatalf("both places: %v", h.events())
		}
		program := h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		if got := h.events(); len(got) != 3 || program.State != HookInstalled || *program.By != "both" {
			t.Fatalf("%v %+v", got, program)
		}
	})
}

func TestHookTold(t *testing.T) {
	const start = `{"hook_event_name":"SessionStart","session_id":"11111111-1111-4111-8111-111111111111","source":"startup"}`
	free := func(context.Context, string, local.Request) (local.Response, error) {
		return local.Response{Code: local.CodeOK, Message: noLeaseMessage, GrantCheck: &protocol.LocalGrantCheckResult{}}, nil
	}
	saying := func(message string) LocalAsk {
		return func(_ context.Context, _ string, request local.Request) (local.Response, error) {
			if request.Op != "grantCheck" {
				return local.Response{Code: "LOCAL_RATE_LIMITED"}, nil
			}
			return local.Response{Code: local.CodeOK, Message: message, GrantCheck: &protocol.LocalGrantCheckResult{}}, nil
		}
	}
	args := []string{"claude"}
	setup := func(t *testing.T) (*autoHost, func(ask LocalAsk, payload string) string) {
		h := newAutoHost(t)
		// The hook keeps its records under the home directory of the process.
		t.Setenv("HOME", h.home)
		wasProcess, wasArgs := hookCLIProcess, hookCLIArgs
		t.Cleanup(func() { hookCLIProcess, hookCLIArgs = wasProcess, wasArgs })
		hookCLIProcess = func(string) (int, bool) { return os.Getpid(), true }
		hookCLIArgs = func(int) []string { return args }
		return h, func(ask LocalAsk, payload string) string {
			out, code := h.hand("", func(deps *Deps) {
				deps.LocalAsk, deps.Stdin = ask, strings.NewReader(payload)
				deps.Env = map[string]string{"PDMUX_SESSION_ID": "s1"}
			}, "hook", "claude")
			if code != 0 {
				t.Fatalf("the hook failed: %d %s", code, out)
			}
			return out
		}
	}

	t.Run("[TC-PDAGENT-428] the first session a person opens after the install says once what was added and how to undo it", func(t *testing.T) {
		h, hook := setup(t)
		if out := hook(free, start); out != "" {
			t.Fatalf("nothing is installed, and it said %s", out)
		}
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		out := hook(free, start)
		var said map[string]string
		if err := json.Unmarshal([]byte(out), &said); err != nil || len(said) != 1 {
			t.Fatalf("%v %q", err, out)
		}
		if want := "pdmux-agent added its hooks in ~/.claude/skills/pdmux-agent. Your settings were not changed. Undo: " + h.binary + " hooks uninstall"; said["systemMessage"] != want {
			t.Fatalf("said %q", said["systemMessage"])
		}
		for range 2 {
			if out := hook(free, start); out != "" {
				t.Fatalf("said it again: %s", out)
			}
		}
		// An update of the folder is no news.
		h.run(h.agent(), claudeAt("2.1.200"), false, "claude")
		if out := hook(free, start); out != "" {
			t.Fatalf("said it after an update: %s", out)
		}
	})

	t.Run("[TC-PDAGENT-428] a session a workflow run holds, one the agent cannot tell about, `claude -p` and other events say nothing and leave it for the next", func(t *testing.T) {
		h, hook := setup(t)
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		unreachable := func(context.Context, string, local.Request) (local.Response, error) {
			return local.Response{}, os.ErrDeadlineExceeded
		}
		for name, out := range map[string]string{
			"held":        hook(saying("The lease on this session does not hold notice."), start),
			"unknown":     hook(saying(""), start),
			"unreachable": hook(unreachable, start),
			"compact":     hook(free, strings.Replace(start, "startup", "compact", 1)),
			"another":     hook(free, strings.Replace(start, "SessionStart", "Stop", 1)),
		} {
			if out != "" {
				t.Fatalf("%s: %s", name, out)
			}
		}
		for _, flag := range []string{"-p", "--print"} {
			args = []string{"claude", flag, "hello"}
			if out := hook(free, start); out != "" {
				t.Fatalf("%s: %s", flag, out)
			}
		}
		args = []string{"claude"}
		if out := hook(free, start); !strings.Contains(out, "systemMessage") {
			t.Fatalf("the next session of a person's was not told: %q", out)
		}
	})

	t.Run("[TC-PDAGENT-428] hooks a person installed are not announced to them", func(t *testing.T) {
		h, hook := setup(t)
		h.hand("2.1.348", nil, "hooks", "install", "--provider", "claude", "--no-statusline")
		h.run(h.agent(), claudeAt("2.1.200"), false, "claude")
		if out := hook(free, start); out != "" {
			t.Fatal(out)
		}
	})

	t.Run("[TC-PDAGENT-424] a hook that ran is remembered past the cleaning of old records", func(t *testing.T) {
		h, hook := setup(t)
		hook(free, start)
		store := &activity.HookStore{Dir: activity.DefaultHookDir()}
		if store.SeenAt("claude") == 0 || store.SeenAt("codex") != 0 || !strings.HasPrefix(store.Dir, h.home) {
			t.Fatalf("claude %d, codex %d in %s", store.SeenAt("claude"), store.SeenAt("codex"), store.Dir)
		}
		later := time.Now().Add(48 * time.Hour)
		writeFileAt(t, filepath.Join(store.Dir, "old.json"), "{}", 0o600)
		store.Prune(later)
		if _, err := os.Lstat(filepath.Join(store.Dir, "old.json")); !os.IsNotExist(err) {
			t.Fatal("the cleaning did not run")
		}
		if store.SeenAt("claude") == 0 {
			t.Fatal("forgotten after two days")
		}
	})
}

func TestUninstallAgent(t *testing.T) {
	me, err := user.Current()
	if err != nil {
		t.Skip(err)
	}
	// setup is a per-user install, its service enabled, and the system's folders beside it.
	setup := func(t *testing.T) (*autoHost, func(*Deps)) {
		h := newAutoHost(t)
		roots := DefaultInstanceRoots(h.home)
		roots.SystemConfig, roots.SystemSystemd = filepath.Join(h.home, "etc", "pdmux"), filepath.Join(h.home, "etc", "systemd")
		roots.SystemLaunchd, roots.SystemState = filepath.Join(h.home, "etc", "launchd"), filepath.Join(h.home, "var")
		unit := filepath.Join(roots.UserSystemd, "pdmux-agent.service")
		writeFileAt(t, unit, "[Service]\nExecStart=x\n", 0o644)
		wants := filepath.Join(roots.UserSystemd, "default.target.wants", "pdmux-agent.service")
		_ = os.MkdirAll(filepath.Dir(wants), 0o755)
		if err := os.Symlink(unit, wants); err != nil {
			t.Fatal(err)
		}
		return h, func(deps *Deps) { deps.InstanceRoots, deps.Username = &roots, me.Username }
	}
	programs := programsAt(map[string]string{"claude": "2.1.348", "opencode": "1.19.6"})

	t.Run("[TC-PDAGENT-427] uninstall takes the hooks out, then deletes the config and the service files, and says how to stop the service", func(t *testing.T) {
		h, deps := setup(t)
		theirs := h.theirs()
		h.run(h.agent(), programs, false, "claude")
		before := treeOf(t, h.home)
		if out, code := h.hand("2.1.348", deps, "uninstall", "--dry-run"); code != 0 || !strings.Contains(out, "would have") {
			t.Fatalf("dry run: %d %s", code, out)
		}
		h.wantNothing(before)

		running := h.agent()
		running.Install(t.Context(), programs, false)
		out, code := h.hand("2.1.348", deps, "uninstall")
		if code != 0 || !strings.Contains(out, "systemctl --user stop pdmux-agent.service") || strings.Index(out, "hooks") > strings.Index(out, "deleted ") && strings.Contains(out, "hooks") {
			t.Fatalf("%d %s", code, out)
		}
		unit := filepath.Join(h.home, ".config", "systemd", "user", "pdmux-agent.service")
		for _, gone := range []string{h.folder(), filepath.Join(h.opencode, "plugins"), h.config(), unit, filepath.Join(filepath.Dir(unit), "default.target.wants", "pdmux-agent.service")} {
			if _, err := os.Lstat(gone); !os.IsNotExist(err) {
				t.Fatalf("%s is still there\n%s", gone, out)
			}
		}
		if h.theirs() != theirs {
			t.Fatalf("more than the hooks changed:\n%s", h.theirs())
		}
		// The agent that still runs does not put them back; one installed again does.
		running.Install(t.Context(), programs, false)
		if len(h.events()) != 0 {
			t.Fatal("the running agent put the hooks back")
		}
		writeFileAt(t, h.config(), "{}", 0o600)
		h.run(h.agent(), programs, false, "claude")
		if len(h.events()) != 11 {
			t.Fatal("an agent installed again has no hooks")
		}
	})

	t.Run("[TC-PDAGENT-427] a folder a person changed stays; a switch they turned off before stays off after", func(t *testing.T) {
		h, deps := setup(t)
		h.run(h.agent(), programs, false, "claude")
		writeFileAt(t, filepath.Join(h.folder(), "SKILL.md"), "mine", 0o644)
		before := treeOf(t, h.folder())
		out, code := h.hand("2.1.348", deps, "uninstall")
		if code != 0 || treeOf(t, h.folder()) != before || !strings.Contains(out, "left as it is") {
			t.Fatalf("%d %s", code, out)
		}

		h, deps = setup(t)
		h.hand("2.1.348", nil, "hooks", "uninstall")
		h.hand("2.1.348", deps, "uninstall")
		writeFileAt(t, h.config(), "{}", 0o600)
		h.wantReason(h.run(h.agent(), programs, false, "claude"), reasonOffAccount)
	})

	t.Run("[TC-PDAGENT-444] uninstall takes the file the agent added to its service with it, and no drop-in of the operator's", func(t *testing.T) {
		h, deps := setup(t)
		unit := filepath.Join(h.home, ".config", "systemd", "user", "pdmux-agent.service")
		ours, theirs := filepath.Join(unit+".d", serviceDropIn), filepath.Join(unit+".d", "limits.conf")
		writeFileAt(t, ours, serviceText([]string{"OOMPolicy", "KillMode"}), 0o644)
		writeFileAt(t, theirs, "[Service]\nLimitNOFILE=4096\n", 0o644)
		before := treeOf(t, h.home)
		if out, code := h.hand("2.1.348", deps, "uninstall", "--dry-run"); code != 0 || !strings.Contains(out, ours) || strings.Contains(out, theirs) {
			t.Fatalf("dry run: %d %s", code, out)
		}
		h.wantNothing(before)
		if out, code := h.hand("2.1.348", deps, "uninstall"); code != 0 {
			t.Fatalf("%d %s", code, out)
		}
		if _, err := os.Lstat(ours); !os.IsNotExist(err) {
			t.Fatal("the agent's own drop-in is still there")
		}
		if text, err := os.ReadFile(theirs); err != nil || string(text) != "[Service]\nLimitNOFILE=4096\n" {
			t.Fatalf("the operator's drop-in: %q %v", text, err)
		}

		// With only its own file in it, the folder goes too.
		h, deps = setup(t)
		folder := filepath.Join(h.home, ".config", "systemd", "user", "pdmux-agent.service.d")
		writeFileAt(t, filepath.Join(folder, serviceDropIn), serviceText([]string{"OOMPolicy", "KillMode"}), 0o644)
		if out, code := h.hand("2.1.348", deps, "uninstall"); code != 0 {
			t.Fatalf("%d %s", code, out)
		}
		if _, err := os.Lstat(folder); !os.IsNotExist(err) {
			t.Fatal("an empty drop-in folder is left behind")
		}
	})

	t.Run("[TC-PDAGENT-427] when the hooks cannot be taken out, the config and the service stay", func(t *testing.T) {
		h, deps := setup(t)
		settings := filepath.Join(h.claude, "settings.json")
		writeFileAt(t, settings, entriesFor(h.binary, "Stop"), 0o444)
		if out, code := h.hand("2.1.348", deps, "uninstall"); code != exitFailed || !strings.Contains(out, "read-only") {
			t.Fatalf("%d %s", code, out)
		}
		for _, kept := range []string{h.config(), filepath.Join(h.home, ".config", "systemd", "user", "pdmux-agent.service"), settings} {
			if _, err := os.Lstat(kept); err != nil {
				t.Fatal(err)
			}
		}
	})

	t.Run("[TC-PDAGENT-427] with two agents it asks which, and leaves the hooks the other one uses; a system one is taken out as its own account", func(t *testing.T) {
		h, deps := setup(t)
		h.run(h.agent(), programs, false, "claude")
		dev := filepath.Join(h.home, ".config", "pdmux", "agent-dev.json")
		writeFileAt(t, dev, `{"server":"x"}`, 0o600)
		before := treeOf(t, h.home)
		if out, code := h.hand("2.1.348", deps, "uninstall", "--instance", "none"); code != exitRefused {
			t.Fatalf("%d %s", code, out)
		}
		if out, code := h.hand("2.1.348", deps, "uninstall"); code != exitRefused || !strings.Contains(out, "say which") {
			t.Fatalf("%d %s", code, out)
		}
		h.wantNothing(before)
		out, code := h.hand("2.1.348", deps, "uninstall", "--instance", "dev")
		if _, err := os.Lstat(dev); code != 0 || !os.IsNotExist(err) || len(h.events()) != 11 || !strings.Contains(out, "another agent of this account") {
			t.Fatalf("%d %v %s", code, err, out)
		}

		h, deps = setup(t)
		_ = os.RemoveAll(filepath.Join(h.home, ".config", "systemd"))
		_ = os.Remove(h.config())
		writeFileAt(t, filepath.Join(h.home, "etc", "pdmux", "agent.json"), "{}", 0o600)
		writeFileAt(t, filepath.Join(h.home, "etc", "systemd", "pdmux-agent.service"), "[Service]\nUser=someone\n", 0o644)
		var ran []string
		out, code = h.hand("2.1.348", func(d *Deps) {
			deps(d)
			d.AccountHome = func(account string) (string, bool) { return "/home/" + account, true }
			d.RunAs = func(account, home string, argv []string) int {
				ran = append([]string{account, home}, argv...)
				return exitOK
			}
		}, "uninstall")
		if code != 0 || strings.Join(ran, " ") != "someone /home/someone hooks uninstall --with-agent" || !strings.Contains(out, "sudo systemctl stop pdmux-agent.service") {
			t.Fatalf("%d %v %s", code, ran, out)
		}
	})
}

func TestInstallNoHooks(t *testing.T) {
	t.Run("[TC-PDAGENT-412] install --no-hooks writes the host's switch, and installing again keeps it", func(t *testing.T) {
		home := t.TempDir()
		path := config.UserConfigPath(home)
		install := func(more ...string) string {
			var out bytes.Buffer
			argv := append([]string{"install", "--server", "https://pdmux.example.com", "--token", "t0ken-t0ken", "--user"}, more...)
			code := Main(t.Context(), argv, Deps{Stdout: &out, Stderr: &out, Home: home, Username: "someone", Executable: os.Args[0], GOOS: "linux", Env: map[string]string{},
				ExecDirWritable: func(string, string) bool { return true }})
			if code != 0 {
				t.Fatalf("%d %s", code, out.String())
			}
			return readText(t, path)
		}
		if text := install(); strings.Contains(text, "hooks") {
			t.Fatalf("without the flag:\n%s", text)
		}
		for _, text := range []string{install("--no-hooks"), install()} {
			if !strings.Contains(text, `"hooks": false`) {
				t.Fatalf("the switch is not there:\n%s", text)
			}
		}
		resolved := config.Resolve(config.Input{Env: map[string]string{}, Candidates: []string{path}})
		if !resolved.HooksOff || len(resolved.Warnings) != 0 {
			t.Fatalf("%+v", resolved)
		}
		writeFileAt(t, path, `{"hooks": "yes"}`, 0o600)
		if resolved := config.Resolve(config.Input{Env: map[string]string{}, Candidates: []string{path}}); !resolved.HooksOff || len(resolved.Warnings) != 1 {
			t.Fatalf("a value that is neither: %+v", resolved)
		}
	})
}
