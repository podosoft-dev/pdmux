//go:build linux || darwin

package aicli

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// looks watches what a look that the keeper asks for would find: whether the link of
// claude is there at each call.
func (h *host) looks() func() []bool {
	var found []bool
	h.k.options.Changed = func() {
		_, err := os.Lstat(filepath.Join(h.home, ".local", "bin", "claude"))
		h.mu.Lock()
		defer h.mu.Unlock()
		found = append(found, err == nil)
	}
	return func() []bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		return slices.Clone(found)
	}
}

func TestLooksAfterLinks(t *testing.T) {
	t.Run("[TC-PDAGENT-604] a look is asked for when the link is there, and when it gave way", func(t *testing.T) {
		h := newHost(t)
		looks := h.looks()
		h.start()
		item := h.program("2.1.200")
		h.give("claude installed 2.1.200 - -", item)
		h.eventually("one look, with the link", func() bool { return slices.Equal(looks(), []bool{true}) })
		// A list that changes nothing asks for no look: only the two below are ever there.
		h.give("claude installed 2.1.200 - -", item)

		own := filepath.Join(h.home, "bin", "claude")
		if err := os.MkdirAll(filepath.Dir(own), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(own, []byte("a person's own"), 0o755); err != nil {
			t.Fatal(err)
		}
		h.give("claude installed 2.1.200 - -", item)
		h.eventually("a second look, without it", func() bool { return slices.Equal(looks(), []bool{true, false}) })
	})

	t.Run("[TC-PDAGENT-604] the next CLI's fetch does not hold the first one's link back", func(t *testing.T) {
		h := newHost(t)
		looks := h.looks()
		release := make(chan struct{})
		archive := codexArchive(t)
		two := h.packed("codex", "0.180.0", "bin/codex", archive)
		h.vendor.has(pathOf(two.Files[0].URL), func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
				_, _ = w.Write(archive)
			case <-r.Context().Done():
			}
		})
		h.start()
		list := h.list(h.program("2.1.200"), two)
		h.k.Receive(list)
		h.eventually("a look with claude's link while codex is fetched", func() bool { return slices.Equal(looks(), []bool{true}) })
		close(release)
		h.wants(list.SyncID, "claude installed 2.1.200 - -, codex installed 0.180.0 - -")
	})

	t.Run("[TC-PDAGENT-624] the link stays when PATH spells the home folder through a link", func(t *testing.T) {
		h := newHost(t)
		alias := filepath.Join(t.TempDir(), "alias")
		if err := os.Symlink(h.home, alias); err != nil {
			t.Fatal(err)
		}
		h.k.options.LoginPath = func(context.Context) string { return filepath.Join(alias, ".local", "bin") }
		looks := h.looks()
		h.start()
		item := h.program("2.1.200")
		for range 4 {
			h.give("claude installed 2.1.200 - -", item)
		}
		h.eventually("a look with the link", func() bool { return len(looks()) > 0 })
		h.stop()
		if got := looks(); !slices.Equal(got, []bool{true}) {
			t.Fatalf("the link was made and taken away: %v", got)
		}

		// A person's own CLI is still theirs, whichever way it is spelled.
		h.keeper()
		own := filepath.Join(h.home, "bin", "claude")
		if err := os.MkdirAll(filepath.Dir(own), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(own, []byte("a person's own"), 0o755); err != nil {
			t.Fatal(err)
		}
		h.k.options.LoginPath = func(context.Context) string {
			return filepath.Join(alias, "bin") + ":" + filepath.Join(alias, ".local", "bin")
		}
		h.start()
		h.give("claude installed 2.1.200 - -", item)
		h.eventually("the link gave way", func() bool {
			_, err := os.Lstat(filepath.Join(h.home, ".local", "bin", "claude"))
			return os.IsNotExist(err)
		})
	})
}
