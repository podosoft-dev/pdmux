package sys

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func write(t *testing.T, dir, name string, mode os.FileMode) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("x"), mode); err != nil {
		t.Fatal(err)
	}
	return path
}

const usualPathExt = ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.PY"

func TestNativeProgramLookup(t *testing.T) {
	t.Run("[TC-PDAGENT-575] Windows needs no execute bit, and the others still ask for it", func(t *testing.T) {
		dir := t.TempDir()
		git := write(t, dir, "git.exe", 0o644)
		if got := programIn("windows", usualPathExt, dir, "git"); got != git {
			t.Fatalf("windows: got %q, want %q", got, git)
		}
		if got := programIn("windows", usualPathExt, dir, "git.exe"); got != git {
			t.Fatalf("windows, with its extension: got %q, want %q", got, git)
		}
		if runtime.GOOS == "windows" {
			// The whole path a caller takes, on the platform it is for.
			t.Setenv("PATH", dir)
			if got, found := Which("git"); !found || !strings.EqualFold(got, git) {
				t.Fatalf("Which = %q %v, want %q", got, found, git)
			}
			return
		}
		plain := write(t, dir, "git", 0o644)
		for _, goos := range []string{"linux", "darwin"} {
			if got := programIn(goos, "", dir, "git"); got != "" {
				t.Fatalf("%s took a file without the execute bit: %q", goos, got)
			}
		}
		if err := os.Chmod(plain, 0o755); err != nil {
			t.Fatal(err)
		}
		if got := programIn("linux", "", dir, "git"); got != plain {
			t.Fatalf("linux: got %q, want %q", got, plain)
		}
	})

	t.Run("[TC-PDAGENT-576] a bare name takes the extensions of PATHEXT in their order", func(t *testing.T) {
		dir := t.TempDir()
		cmd := write(t, dir, "codex.cmd", 0o644)
		// npm puts a POSIX script of the same name beside the .cmd, which Windows cannot start.
		write(t, dir, "codex", 0o644)
		if got := programIn("windows", usualPathExt, dir, "codex"); got != cmd {
			t.Fatalf("got %q, want %q", got, cmd)
		}
		exe := write(t, dir, "codex.exe", 0o644)
		if got := programIn("windows", usualPathExt, dir, "codex"); got != exe {
			t.Fatalf("got %q, want the .exe first: %q", got, exe)
		}
		if got := programIn("windows", ".CMD;.EXE", dir, "codex"); got != cmd {
			t.Fatalf("got %q, want PATHEXT's own order: %q", got, cmd)
		}
		if got := programIn("windows", "", dir, "codex"); got != exe {
			t.Fatalf("got %q without PATHEXT, want %q", got, exe)
		}
		write(t, dir, "tool.js", 0o644)
		if got := programIn("windows", usualPathExt, dir, "tool"); got != "" {
			t.Fatalf("a file only the shell can open was taken for a program: %q", got)
		}
		if err := os.Mkdir(filepath.Join(dir, "claude.exe"), 0o755); err != nil {
			t.Fatal(err)
		}
		if got := programIn("windows", usualPathExt, dir, "claude"); got != "" {
			t.Fatalf("a folder was taken for a program: %q", got)
		}
	})

	t.Run("[TC-PDAGENT-577] only Windows ignores the case of a variable's name", func(t *testing.T) {
		if !sameEnvNameOn("windows", "Path", "PATH") {
			t.Fatal("Windows told Path and PATH apart")
		}
		for _, goos := range []string{"linux", "darwin"} {
			if sameEnvNameOn(goos, "Path", "PATH") {
				t.Fatalf("%s took Path for PATH", goos)
			}
		}
		env := []string{"A=1", "Path=C:\\old", "B=2"}
		got := strings.Join(EnvWithPath(env, "new"), "|")
		want := "A=1|Path=C:\\old|B=2|PATH=new"
		if runtime.GOOS == "windows" {
			want = "A=1|B=2|PATH=new"
			if value := EnvValue(env, "PATH"); value != "C:\\old" {
				t.Fatalf("EnvValue = %q", value)
			}
		}
		if got != want {
			t.Fatalf("env = %q, want %q", got, want)
		}
	})
}
