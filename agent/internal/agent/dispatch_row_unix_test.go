//go:build linux || darwin

package agent

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// What the Enter behind a text asks of the two kinds of session, on a program that prints a
// row once the file more is there.
func TestEnterOnAReadScreen(t *testing.T) {
	for _, backend := range []string{"tmux", "native"} {
		t.Run("[TC-PDAUTO-639] Enter is not pressed on another screen than the one that was read: "+backend, func(t *testing.T) {
			root, _ := shellRoot(t)
			more := filepath.Join(root, "more")
			s := openShell(t, backend, root, shellCase{shell: "sh", args: []string{"-c", "echo opened; while [ ! -f '" + more + "' ]; do sleep 0.05; done; echo printed; read -r line; echo \"entered$line\"; cat"}})
			look := func(shows string) (seen dispatchLook) {
				t.Helper()
				waitUntil(t, shows, func() bool {
					var err error
					seen, err = s.target.look(context.Background())
					// tmux reads the cursor before it captures the text. A new
					// line can appear between the two reads, with X still zero
					// on the previous row. Each echo here ends with a newline.
					row := slices.Index(seen.screen.Lines, shows)
					return err == nil && row >= 0 && seen.screen.CursorX == 0 && seen.screen.CursorY == row+1
				})
				return seen
			}
			enter := func(seen dispatchLook) string {
				if err := s.target.write(context.Background(), seen, "\r", false, true); err != nil {
					code, _ := codeOf(err)
					return code
				}
				return "ok"
			}
			before := look("opened")
			if err := os.WriteFile(more, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			now := look("printed")
			if got := enter(before); got != "SEND_OUTPUT_CHANGED" {
				t.Errorf("on the screen before: %s", got)
			}
			if got := enter(now); got != "ok" {
				t.Errorf("on the same screen: %s", got)
			}
			look("entered")
		})
	}
}
