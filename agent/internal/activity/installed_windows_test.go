package activity

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// The shape a Windows host has: `Path`, and a CLI that npm installed as a .cmd file.
func TestNativeFindInstalledOnWindows(t *testing.T) {
	t.Run("[TC-PDAGENT-576][TC-PDAGENT-577] lists a CLI installed as a .cmd file, with its version", func(t *testing.T) {
		dir := t.TempDir()
		body := "@echo off\r\necho codex-cli 0.175.0\r\n"
		if err := os.WriteFile(filepath.Join(dir, "codex.cmd"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		env := append(sys.EnvWithout(sys.ChildEnv(), "PATH"), "Path="+dir+string(os.PathListSeparator)+os.Getenv("SystemRoot")+`\System32`)
		found := FindInstalled(context.Background(), Builtin(), InstallOptions{Env: env, StateDir: t.TempDir()})
		if len(found.Programs) != 1 || found.Programs[0].ID != "codex" || found.Programs[0].Version == nil || *found.Programs[0].Version != "0.175.0" {
			t.Fatalf("programs = %+v", found.Programs)
		}
	})
}
