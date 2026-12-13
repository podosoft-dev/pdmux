package session

import (
	"path/filepath"
	"testing"
)

func TestLocalClientRoot(t *testing.T) {
	t.Run("[TC-PDAGENT-134] a config's sessionRoot is shared by agents with different configs", func(t *testing.T) {
		shared := filepath.Join(t.TempDir(), "engines")
		t.Setenv("PDMUX_STATE_DIR", t.TempDir())
		embedded := filepath.Join(t.TempDir(), "agent.json")
		link := filepath.Join(t.TempDir(), "link.json")
		// Without a root each config has its own engines.
		if RootFor(embedded, "") == RootFor(link, "") {
			t.Fatal("two configs without a sessionRoot share an engine root")
		}
		// The link names the embedded agent's root and lands on it.
		one := LocalClient(embedded, "", "", "0.1.0")
		two := LocalClient(link, one.Root, "", "0.1.0")
		if two.Root != one.Root {
			t.Fatalf("link root = %q, want the embedded agent's %q", two.Root, one.Root)
		}
		if got := LocalClient(link, shared+"/", "", "0.1.0").Root; got != shared {
			t.Fatalf("explicit root = %q, want %q", got, shared)
		}
	})
}
