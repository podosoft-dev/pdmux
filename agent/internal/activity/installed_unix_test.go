//go:build !windows

package activity

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestPasswdShell(t *testing.T) {
	file := filepath.Join(t.TempDir(), "passwd")
	data := "root:x:0:0:root:/root:/bin/bash\nperson:x:1000:1000::/home/person:/usr/bin/zsh\nsvc:x:998:998::/:nologin\n"
	if err := os.WriteFile(file, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := passwdShell(file, 1000); got != "/usr/bin/zsh" {
		t.Errorf("[TC-PDAUTO-008] uid 1000 -> %q", got)
	}
	if got := passwdShell(file, 998); got != "" {
		t.Errorf("[TC-PDAUTO-008] a relative shell field -> %q", got)
	}
	if got := LoginShell([]string{"SHELL=/bin/fish"}); got != "/bin/fish" {
		t.Errorf("[TC-PDAUTO-008] $SHELL -> %q", got)
	}
}

func TestLoginShellPath(t *testing.T) {
	t.Run("[TC-PDAUTO-008] reads PATH after the marker, past what an rc file prints", func(t *testing.T) {
		dir := t.TempDir()
		shell := script(t, dir, "fakesh", `echo "Welcome back"; echo `+pathMarker+`; echo "/a/bin:/b/bin"`)
		path, ok := LoginShellPath(context.Background(), shell, []string{"HOME=" + dir})
		if !ok || path != "/a/bin:/b/bin" {
			t.Errorf("path = %q, %v", path, ok)
		}
	})

	t.Run("[TC-PDAUTO-008] gives up on a shell that hangs and kills what it started", func(t *testing.T) {
		dir := t.TempDir()
		pidFile := filepath.Join(dir, "pid")
		shell := script(t, dir, "fakesh", `sleep 60 & echo $! > "`+pidFile+`"; sleep 60`)
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer cancel()
		started := time.Now()
		if _, ok := LoginShellPath(ctx, shell, []string{"HOME=" + dir}); ok {
			t.Error("a shell that printed nothing reported a PATH")
		}
		if elapsed := time.Since(started); elapsed > 3*time.Second {
			t.Errorf("waited %v on a hung shell", elapsed)
		}
		data, err := os.ReadFile(pidFile)
		if err != nil {
			t.Fatal(err)
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
		waitGone(t, pid)
	})

	t.Run("[TC-PDAUTO-008] kills a job an rc file left running after the shell answered", func(t *testing.T) {
		dir := t.TempDir()
		pidFile := filepath.Join(dir, "pid")
		shell := script(t, dir, "fakesh", `sleep 60 >/dev/null 2>&1 & echo $! > "`+pidFile+`"; echo `+pathMarker+`; echo /a/bin`)
		if path, ok := LoginShellPath(context.Background(), shell, []string{"HOME=" + dir}); !ok || path != "/a/bin" {
			t.Fatalf("path = %q, %v", path, ok)
		}
		data, err := os.ReadFile(pidFile)
		if err != nil {
			t.Fatal(err)
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
		waitGone(t, pid)
	})

	t.Run("[TC-PDAUTO-008] sees the PATH an interactive rc file sets, as a terminal does", func(t *testing.T) {
		bash, err := exec.LookPath("bash")
		if err != nil {
			t.Skip("no bash")
		}
		home := t.TempDir()
		// The layout that hid codex on a dev host: the login file sources the
		// rc file, which returns early when the shell is not interactive, and a
		// version manager's directory is added after that guard.
		profile := "if [ -f \"$HOME/.bashrc\" ]; then . \"$HOME/.bashrc\"; fi\nPATH=\"$HOME/login-bin:$PATH\"\n"
		rc := "case $- in *i*) ;; *) return;; esac\nexport PATH=\"$HOME/rc-bin:$PATH\"\n"
		for name, body := range map[string]string{".profile": profile, ".bashrc": rc} {
			if err := os.WriteFile(filepath.Join(home, name), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		env := []string{"HOME=" + home, "PATH=/usr/bin:/bin", "TERM=dumb"}
		path, ok := LoginShellPath(context.Background(), bash, env)
		if !ok {
			t.Fatal("bash did not report PATH")
		}
		for _, want := range []string{home + "/login-bin", home + "/rc-bin"} {
			if !strings.Contains(path, want) {
				t.Errorf("PATH %q lacks %s", path, want)
			}
		}
	})
}

// waitGone fails unless pid exits within a few seconds.
func waitGone(t *testing.T, pid int) {
	t.Helper()
	if pid <= 0 {
		t.Fatal("no pid recorded")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); err != nil {
			return
		}
		// A killed child of an exited shell is reaped by init; until then it
		// is a zombie, which counts as gone.
		if stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil && strings.Contains(string(stat), ") Z ") {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("process %d the shell left behind is still running", pid)
}
