//go:build !linux && !darwin

package aicli

import "testing"

func TestInstallsNone(t *testing.T) {
	t.Run("[TC-PDAGENT-566] this system says that it installs none", func(t *testing.T) {
		if New(Options{Dir: t.TempDir(), Home: t.TempDir()}).Ability().Install {
			t.Error("it says it does")
		}
	})
}
