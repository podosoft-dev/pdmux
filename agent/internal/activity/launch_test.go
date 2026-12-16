package activity

import (
	"reflect"
	"testing"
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
			{"codex", "gpt-6.2-sol", "high", "default", []string{"codex", "-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=high"}},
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
