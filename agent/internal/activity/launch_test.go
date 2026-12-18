package activity

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func launchOf(t *testing.T, id string) Launch {
	t.Helper()
	for _, profile := range Builtin() {
		if profile.ID == id {
			if profile.Launch == nil {
				t.Fatalf("%s has no launch", id)
			}
			return *profile.Launch
		}
	}
	t.Fatalf("no profile %s", id)
	return Launch{}
}

func TestLaunch(t *testing.T) {
	t.Run("[TC-PDAUTO-007] model, effort and permission mode become the CLI's own flags", func(t *testing.T) {
		cases := []struct {
			id, model, effort, mode string
			want                    []string
		}{
			{"claude", "opus", "xhigh", "bypass", []string{"claude", "--model", "opus", "--effort", "xhigh", "--dangerously-skip-permissions"}},
			{"claude", "", "", "acceptEdits", []string{"claude", "--permission-mode", "acceptEdits"}},
			{"codex", "gpt-6.2-sol", "high", "default", []string{"codex", "-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=high", "--sandbox", "read-only", "--ask-for-approval", "on-request"}},
			{"codex", "", "", "bypass", []string{"codex", "--dangerously-bypass-approvals-and-sandbox"}},
			{"opencode", "local/qwen3-27b", "", "bypass", []string{"opencode", "-m", "local/qwen3-27b", "--auto"}},
			{"gemini", "gemini-2.5-pro", "", "bypass", []string{"gemini", "--model", "gemini-2.5-pro", "--approval-mode", "yolo"}},
			{"gemini", "", "", "acceptEdits", []string{"gemini", "--approval-mode", "auto_edit"}},
		}
		for _, c := range cases {
			got, err := launchOf(t, c.id).Argv(c.model, c.effort, c.mode)
			if err != nil || !reflect.DeepEqual(got, c.want) {
				t.Fatalf("%s %q %q %q: %q, %v", c.id, c.model, c.effort, c.mode, got, err)
			}
		}
	})

	t.Run("[TC-PDAUTO-288] default names the mode that asks, whatever the CLI's own default is", func(t *testing.T) {
		// Without a flag, Claude Code 2.1.351 started in auto mode in a fresh home and ran
		// commands without asking. An empty mode is the same as default.
		cases := []struct {
			id   string
			want []string
		}{
			{"claude", []string{"claude", "--permission-mode", "default"}},
			{"codex", []string{"codex", "--sandbox", "read-only", "--ask-for-approval", "on-request"}},
			{"gemini", []string{"gemini", "--approval-mode", "default"}},
			// opencode 1.19.6 has no flag for it: it starts bare, on its own permission rules.
			{"opencode", []string{"opencode"}},
		}
		for _, c := range cases {
			for _, mode := range []string{"default", ""} {
				got, err := launchOf(t, c.id).Argv("", "", mode)
				if err != nil || !reflect.DeepEqual(got, c.want) {
					t.Fatalf("%s %q: %q, %v", c.id, mode, got, err)
				}
			}
		}
		// A profile with no entry for default, such as an organization's own, starts bare.
		custom := Launch{Command: "aider", Permission: map[string][]string{"bypass": {"--yes-always"}}}
		if got, err := custom.Argv("", "", "default"); err != nil || !reflect.DeepEqual(got, []string{"aider"}) {
			t.Fatalf("custom default: %q, %v", got, err)
		}
	})

	t.Run("[TC-PDAUTO-035] plan mode resolves like acceptEdits, and a profile without it refuses", func(t *testing.T) {
		got, err := launchOf(t, "claude").Argv("opus", "", "plan")
		if want := []string{"claude", "--model", "opus", "--permission-mode", "plan"}; err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("claude plan: %q, %v", got, err)
		}
		for _, id := range []string{"codex", "opencode"} {
			if _, err := launchOf(t, id).Argv("", "", "plan"); err == nil || err.Error() != "LAUNCH_PERMISSION_UNSUPPORTED" {
				t.Fatalf("%s plan: %v", id, err)
			}
		}
	})

	t.Run("[TC-PDAUTO-007] a value outside one shell word, or an option the CLI lacks, is refused", func(t *testing.T) {
		claude := launchOf(t, "claude")
		for _, model := range []string{"opus; rm -rf ~", "$(id)", "a b", "`id`", "o'pus", "x\ny"} {
			if _, err := claude.Argv(model, "", ""); err == nil || err.Error() != "LAUNCH_VALUE_INVALID" {
				t.Fatalf("model %q: %v", model, err)
			}
		}
		if _, err := claude.Argv("", "high", "yolo"); err == nil || err.Error() != "LAUNCH_PERMISSION_UNSUPPORTED" {
			t.Fatalf("unknown mode: %v", err)
		}
		opencode := launchOf(t, "opencode")
		if _, err := opencode.Argv("", "high", ""); err == nil || err.Error() != "LAUNCH_EFFORT_UNSUPPORTED" {
			t.Fatalf("opencode effort: %v", err)
		}
		if _, err := opencode.Argv("", "", "acceptEdits"); err == nil || err.Error() != "LAUNCH_PERMISSION_UNSUPPORTED" {
			t.Fatalf("opencode edits-only: %v", err)
		}
	})

	t.Run("[TC-PDAUTO-007] the command line is quoted for a POSIX shell", func(t *testing.T) {
		cases := []struct{ cwd, want string }{
			{"", "claude --model opus"},
			{"/srv/work tree", "cd -- '/srv/work tree' && claude --model opus"},
			{"~/pdmux-lab/it's", `cd -- ~/'pdmux-lab/it'\''s' && claude --model opus`},
			{"~", "cd -- ~ && claude --model opus"},
		}
		for _, c := range cases {
			got, err := CommandLine([]string{"claude", "--model", "opus"}, c.cwd)
			if err != nil || got != c.want {
				t.Fatalf("cwd %q: %q, %v", c.cwd, got, err)
			}
		}
		for _, cwd := range []string{"relative/dir", "/tmp/\nrm -rf ~", "$HOME"} {
			if _, err := CommandLine([]string{"claude"}, cwd); err == nil || err.Error() != "LAUNCH_CWD_INVALID" {
				t.Fatalf("cwd %q: %v", cwd, err)
			}
		}
	})
}

func TestSavedDefaultStartAsks(t *testing.T) {
	t.Run("[TC-PDAUTO-293] a step saved with default, or with no mode, starts the CLI in its mode that asks", func(t *testing.T) {
		// What a workflow saved before this agent sends: permissionMode default, or no field at all
		// from a server that leaves it out. Both used to type the bare command.
		frames := []string{
			`{"backend":"tmux","tmuxId":"$1","action":"start","program":"claude","permissionMode":"default"}`,
			`{"backend":"tmux","tmuxId":"$1","action":"start","program":"claude"}`,
			`{"backend":"tmux","tmuxId":"$1","action":"start","program":"codex"}`,
		}
		want := map[string][]string{
			"claude": {"claude", "--permission-mode", "default"},
			"codex":  {"codex", "--sandbox", "read-only", "--ask-for-approval", "on-request"},
		}
		for _, frame := range frames {
			var command protocol.AgentDispatch
			if err := json.Unmarshal([]byte(frame), &command); err != nil {
				t.Fatal(err)
			}
			program := *command.Program
			got, err := launchOf(t, program).Argv("", "", command.PermissionMode)
			if err != nil || !reflect.DeepEqual(got, want[program]) {
				t.Fatalf("%s: %q, %v", frame, got, err)
			}
		}
	})
}

func TestCliModeStartsBare(t *testing.T) {
	t.Run("[TC-PDAUTO-292] a start in cli passes no permission flag, for every built-in CLI", func(t *testing.T) {
		frame := `{"type":"dispatch","dispatch":{"commandId":"6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e","backend":"tmux","tmuxId":"$1","action":"start","program":"claude","permissionMode":"cli","timeoutMs":1000}}`
		if err := protocol.ValidateDownstream([]byte(frame)); err != nil {
			t.Fatalf("the contract this agent was built with refuses cli: %v", err)
		}
		for _, profile := range Builtin() {
			if profile.Launch == nil {
				continue
			}
			got, err := profile.Launch.Argv("", "", "cli")
			if err != nil || !reflect.DeepEqual(got, []string{profile.Launch.Command}) {
				t.Fatalf("%s: %q, %v", profile.ID, got, err)
			}
			// The model still goes with it: only the permission flags are left out.
			if len(profile.Launch.Model) > 0 {
				withModel, err := profile.Launch.Argv("m1", "", "cli")
				if err != nil || len(withModel) != 1+len(profile.Launch.Model) {
					t.Fatalf("%s with a model: %q, %v", profile.ID, withModel, err)
				}
			}
		}
	})
}
