//go:build !windows

package term

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// beforeEndUntyped returns a client of the engine client reaches, as that engine was before it
// knew `end-untyped`: the name arrives there as one it has never heard of, and the engine's own
// answer to such a name comes back. Everything else passes through as it is.
func beforeEndUntyped(t *testing.T, client *session.Client) *session.Client {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(client.Root, "endpoint.json"))
	if err != nil {
		t.Fatal(err)
	}
	var endpoint map[string]any
	if err := json.Unmarshal(raw, &endpoint); err != nil {
		t.Fatal(err)
	}
	engine := endpoint["address"].(string)
	// Short: a socket's path has a limit that a test's own folder can pass.
	folder, err := os.MkdirTemp("/tmp", "pdmux-old-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(folder) })
	endpoint["address"] = filepath.Join(folder, "s")
	listener, err := net.Listen("unix", endpoint["address"].(string))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			from, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer from.Close()
				to, err := net.Dial("unix", engine)
				if err != nil {
					return
				}
				defer to.Close()
				go func() {
					lines := bufio.NewReader(from)
					for {
						line, err := lines.ReadBytes('\n')
						if err != nil {
							return
						}
						if _, err := to.Write(bytes.Replace(line, []byte(`"end-untyped"`), []byte(`"never-heard-of"`), 1)); err != nil {
							return
						}
					}
				}()
				_, _ = io.Copy(from, to)
			}()
		}
	}()
	root := t.TempDir()
	if raw, err = json.Marshal(endpoint); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "endpoint.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return &session.Client{Root: root}
}

func TestNativeEndUntypedOlderEngine(t *testing.T) {
	t.Run("[TC-PDAUTO-803] an engine from before it ends nothing, and the answer says why", func(t *testing.T) {
		client, _ := startOwnerEngine(t)
		rig := newEndRig(t, beforeEndUntyped(t, client))
		viewer := rig.open(t, "older")
		yes := true
		if got := rig.end(t, viewer.Info.ID, &yes); got != "SESSION_ENGINE_UPDATE_REQUIRED" {
			t.Fatalf("answered %q", got)
		}
		if rig.session(t, viewer.Info.ID) == nil {
			t.Fatal("the session was ended all the same")
		}
		// A person can still end it there.
		if got := rig.end(t, viewer.Info.ID, nil); got != "" {
			t.Fatalf("a person's own end: %q", got)
		}
	})
}
