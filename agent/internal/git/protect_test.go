//go:build !windows

package git

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/fs"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestOwnFilesStayOutOfGitContent(t *testing.T) {
	t.Run("[TC-PDAGENT-324] a working diff, a patch and a blob leave out the agent's own files, tracked or not", func(t *testing.T) {
		requireGit(t)
		t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
		t.Setenv("GIT_CONFIG_SYSTEM", os.DevNull)
		root, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		// A checkout that is the home: it holds the config folder and the state folder.
		repo := root
		setup(t, repo, "init", "-q", "-b", "main")
		config := filepath.Join(repo, ".config", "pdmux", "agent.json")
		other := filepath.Join(repo, ".config", "pdmux", "agent-two.json")
		state := filepath.Join(repo, ".local", "state", "pdmux")
		put(t, config, "TOKEN-ONE\n")
		put(t, other, "TOKEN-TWO\n")
		put(t, filepath.Join(state, "ledger.json"), "STATE-TEXT\n")
		put(t, filepath.Join(repo, "notes.md"), "ordinary\n")
		// Tracked, then changed: its diff and its patch would carry the token.
		setup(t, repo, "add", "-f", ".config/pdmux/agent.json", ".local/state/pdmux/ledger.json", "notes.md")
		setup(t, repo, "-c", "user.name=s", "-c", "user.email=s@pdmux.test", "commit", "-q", "-m", "init")
		put(t, config, "TOKEN-ONE\nTOKEN-CHANGED\n")
		put(t, filepath.Join(state, "ledger.json"), "STATE-TEXT\nMORE\n")
		put(t, filepath.Join(repo, "notes.md"), "ordinary\nedited\n")
		// Untracked: a hard link to the config file, another instance's config, an ordinary file.
		if err := os.Link(config, filepath.Join(repo, "config-hard.json")); err != nil {
			t.Skipf("hard links are not available here: %v", err)
		}
		put(t, filepath.Join(repo, "fresh.txt"), "fresh text\n")
		fs.Protect(fs.Protection{ConfigPath: config, ConfigDirs: []string{filepath.Dir(config)}, StateDirs: []string{state}})
		t.Cleanup(func() { fs.Protect(fs.Protection{}) })

		run := NewRunner(repo)
		ctx := context.Background()
		status, err := ReadStatus(ctx, run, 100)
		if err != nil || status == nil {
			t.Fatalf("status: %v", err)
		}
		diff, err := ReadWorkingDiff(ctx, run, status, repo)
		if err != nil {
			t.Fatal(err)
		}
		all := []protocol.DiffFile{}
		all = append(append(append(all, diff.Staged...), diff.Unstaged...), diff.Untracked...)
		seen := map[string]bool{}
		for _, file := range all {
			seen[file.Path] = true
			for _, line := range file.Lines {
				if strings.Contains(line, "TOKEN") || strings.Contains(line, "STATE") {
					t.Errorf("%s carried protected text: %q", file.Path, line)
				}
			}
		}
		for _, hidden := range []string{".config/pdmux/agent.json", ".local/state/pdmux/ledger.json", "config-hard.json", ".config/pdmux/agent-two.json"} {
			if seen[hidden] {
				t.Errorf("the working diff listed %s", hidden)
			}
		}
		if !seen["notes.md"] || !seen["fresh.txt"] {
			t.Errorf("ordinary files went missing from the working diff: %v", seen)
		}

		// A patch of the commit that added the files leaves them out; the blob at such a path is refused.
		sha := strings.TrimSpace(setup(t, repo, "rev-parse", "HEAD"))
		patch, err := ReadCommitPatch(ctx, run, sha)
		if err != nil {
			t.Fatal(err)
		}
		for _, file := range patch.Files {
			if strings.HasPrefix(file.Path, ".config") || strings.HasPrefix(file.Path, ".local") {
				t.Errorf("the patch listed %s", file.Path)
			}
		}
		if len(patch.Files) != 1 || patch.Files[0].Path != "notes.md" {
			t.Errorf("the patch should hold only notes.md: %+v", patch.Files)
		}
		if blob, err := ReadBlob(ctx, run, sha, ".config/pdmux/agent.json"); err == nil && len(blob.Lines) != 0 {
			t.Errorf("a protected blob was read: %+v", blob)
		}
		if blob, err := ReadBlob(ctx, run, sha, ".local/state/pdmux/ledger.json"); err == nil && len(blob.Lines) != 0 {
			t.Errorf("a protected state blob was read: %+v", blob)
		}
		if blob, err := ReadBlob(ctx, run, sha, "notes.md"); err != nil || len(blob.Lines) != 1 {
			t.Errorf("an ordinary blob = %+v, %v", blob, err)
		}
	})
}

func put(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestTrackedHardLinkStaysOutOfGitContent(t *testing.T) {
	t.Run("[TC-PDAGENT-343] a tracked file that became a hard link to the agent's config is left out of the working diff and its blob is refused", func(t *testing.T) {
		requireGit(t)
		t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
		t.Setenv("GIT_CONFIG_SYSTEM", os.DevNull)
		base, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		repo := filepath.Join(base, "repo")
		setup(t, base, "init", "-q", "-b", "main", repo)
		config := filepath.Join(base, "config", "agent.json") // outside the checkout
		put(t, config, "TOKEN-ONE\n")
		put(t, filepath.Join(repo, "victim.txt"), "plain\n")
		put(t, filepath.Join(repo, "notes.md"), "ordinary\n")
		setup(t, repo, "add", "victim.txt", "notes.md")
		setup(t, repo, "-c", "user.name=s", "-c", "user.email=s@pdmux.test", "commit", "-q", "-m", "init")
		// The tracked file is replaced by a hard link to the config; another file changes normally.
		if err := os.Remove(filepath.Join(repo, "victim.txt")); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(config, filepath.Join(repo, "victim.txt")); err != nil {
			t.Skipf("hard links are not available here: %v", err)
		}
		put(t, filepath.Join(repo, "notes.md"), "ordinary\nedited\n")
		fs.Protect(fs.Protection{ConfigPath: config, ConfigDirs: []string{filepath.Dir(config)}})
		t.Cleanup(func() { fs.Protect(fs.Protection{}) })

		run := NewRunner(repo)
		ctx := context.Background()
		diff, err := ReadWorkingDiff(ctx, run, nil, repo)
		if err != nil {
			t.Fatal(err)
		}
		seen := map[string]bool{}
		for _, file := range append(append([]protocol.DiffFile{}, diff.Staged...), diff.Unstaged...) {
			seen[file.Path] = true
			for _, line := range file.Lines {
				if strings.Contains(line, "TOKEN") {
					t.Errorf("%s carried the config's text: %q", file.Path, line)
				}
			}
		}
		if seen["victim.txt"] {
			t.Errorf("the hard link to the config was listed: %v", seen)
		}
		if !seen["notes.md"] {
			t.Errorf("an ordinary change went missing: %v", seen)
		}
		if blob, err := ReadBlob(ctx, run, "HEAD", "victim.txt"); err == nil && len(blob.Lines) != 0 {
			t.Errorf("the blob at a hard link to the config was read: %+v", blob)
		}
		if blob, err := ReadBlob(ctx, run, "HEAD", "notes.md"); err != nil || len(blob.Lines) != 1 {
			t.Errorf("an ordinary blob = %+v, %v", blob, err)
		}
	})
}
