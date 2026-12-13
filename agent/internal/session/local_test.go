package session

import (
	"path/filepath"
	"testing"
)

func TestLocalClientRoot(t *testing.T) {
	t.Run("[TC-NEW-B1] an explicit engine root is shared by agents with different configs", func(t *testing.T) {
		shared := filepath.Join(t.TempDir(), "engines")
		t.Setenv("PDMUX_STATE_DIR", t.TempDir())
		t.Setenv(EnvSessionRoot, shared)
		one := LocalClient(filepath.Join(t.TempDir(), "agent.json"), "", "0.1.0")
		two := LocalClient(filepath.Join(t.TempDir(), "link.json"), "", "0.1.0")
		if one.Root != shared || two.Root != shared {
			t.Fatalf("roots = %q, %q, want both %q", one.Root, two.Root, shared)
		}
		t.Setenv(EnvSessionRoot, "relative/engines")
		if got := LocalClient("agent.json", "", "0.1.0").Root; got == "relative/engines" {
			t.Fatalf("a relative root was accepted: %q", got)
		}
	})
}
