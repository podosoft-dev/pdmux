package git

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/fs"
)

func TestDeliveredFilesStayOutOfGitContent(t *testing.T) {
	t.Run("[TC-PDAGENT-561] a credential's file in a checkout is in no diff and no blob", func(t *testing.T) {
		repo := t.TempDir()
		for _, name := range []string{"auth.json", "other"} {
			if err := os.WriteFile(filepath.Join(repo, name), []byte("text"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		t.Cleanup(func() { fs.ProtectDelivered(nil) })
		fs.ProtectDelivered([]string{filepath.Join(repo, "auth.json")})
		if refused, _ := untrackedRefused(repo, "auth.json"); !refused {
			t.Error("the untracked file is shown")
		}
		if refused, _ := untrackedRefused(repo, "other"); refused {
			t.Error("another file is refused")
		}
		if !blobProtected(repo, "HEAD:auth.json") || blobProtected(repo, "HEAD:other") {
			t.Error("a blob is judged wrong")
		}
		if got := excludeArgs(repo); len(got) != 2 {
			t.Errorf("a diff leaves out %q", got)
		}
	})
}
