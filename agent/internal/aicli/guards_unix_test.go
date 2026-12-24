//go:build linux || darwin

package aicli

import (
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestOldest(t *testing.T) {
	t.Run("[TC-PDAGENT-572] a version from before its updates could be turned off is refused, and never asked for", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.118 - -", h.program("2.1.118"))
		asked := len(h.vendor.requests())
		h.give("claude failed 2.1.118 "+CodeRefused+" -", h.program("2.1.117"))
		if got := h.vendor.requests(); len(got) != asked {
			t.Errorf("asked for %q", got[asked:])
		}
		for id, versions := range map[string][2]string{
			"claude":   {"2.1.117 2.0.999 1.9.999", "2.1.118 2.1.357 2.2.0 3.0.0"},
			"codex":    {"0.144.999 0.99.0", "0.145.0 0.180.0 1.0.0"},
			"opencode": {"1.18.35 1.2.27 0.99.99", "1.19.0 1.19.6 1.20.0"},
		} {
			for i, all := range versions {
				for _, version := range strings.Fields(all) {
					if atLeast(version, table[id].oldest) != (i == 1) {
						t.Errorf("%s %s: %t", id, version, i == 0)
					}
				}
			}
		}
	})
}

func TestOwnFolder(t *testing.T) {
	t.Run("[TC-PDAGENT-573] each machine and each state folder has a folder of its own, the same at every start", func(t *testing.T) {
		const home = "/home/a"
		dirs := map[string]bool{}
		for _, machine := range []string{"0123456789abcdef0123456789abcdef", "host build-1", "host build-2"} {
			for _, state := range []string{"/home/a/.local/state/pdmux", "/var/lib/pdmux", "/home/a/.local/state/pdmux-two"} {
				dir := DirFor(state, home, machine)
				if dir != DirFor(state+"/", home, machine) || !strings.HasPrefix(dir, "/home/a/.local/share/pdmux/ai-cli-") || strings.Contains(dir, "0123456789") {
					t.Errorf("%q", dir)
				}
				dirs[dir] = true
			}
		}
		if len(dirs) != 9 || DirFor("", home, "m") != "" || DirFor("/x", "", "m") != "" || DirFor("/x", home, "") != "" {
			t.Errorf("%v", dirs)
		}
		if id := MachineID(); id == "" || id != MachineID() {
			t.Errorf("the id of this machine is %q", id)
		}
	})

	t.Run("[TC-PDAGENT-573] two machines that share a home leave each other's versions and downloads alone", func(t *testing.T) {
		one := newHost(t)
		two := newHostIn(t, one.home)
		one.dir, two.dir = DirFor("/state", one.home, "one"), DirFor("/state", one.home, "two")
		one.keeper()
		two.keeper()
		one.start()
		one.give("claude installed 2.1.200 - -", one.program("2.1.200"))
		started, goOn := make(chan struct{}), make(chan struct{})
		next := one.program("2.1.201")
		one.vendor.has(pathOf(next.Files[0].URL), func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(cli("2.1.201")[:5])
			w.(http.Flusher).Flush()
			close(started)
			<-goOn
			_, _ = w.Write(cli("2.1.201")[5:])
		})
		one.k.Receive(one.list(next))
		<-started
		two.start()
		two.give("claude installed 2.1.205 - -", two.program("2.1.205"))
		two.give("")
		two.eventually("the other's is gone", func() bool { _, err := os.Lstat(two.dir); return os.IsNotExist(err) })
		close(goOn)
		one.wants(specID(one.lists), "claude installed 2.1.201 - -")
		if got := filesIn(t, filepath.Join(one.dir, "claude")); !slices.Equal(got, []string{"2.1.200", "2.1.200/claude", "2.1.201", "2.1.201/claude"}) {
			t.Errorf("there is %q", got)
		}
	})

	// A person's folder with what the agent's own names are.
	theirs := func(t *testing.T) (string, []string) {
		dir := t.TempDir()
		for _, name := range []string{"claude/2.1.150/claude", "claude/.partial/tree/x", "2.1.150/claude", ".partial/tree/x", "claude.txt", "bin/claude", "installed.json"} {
			path := filepath.Join(dir, name)
			_ = os.MkdirAll(filepath.Dir(path), 0o755)
			if err := os.WriteFile(path, []byte("a person's"), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		_ = os.WriteFile(filepath.Join(dir, "claude-file"), nil, 0o600)
		return dir, filesIn(t, dir)
	}
	for name, at := range map[string]string{"the agent's folder": "", "the folder of a CLI": "claude", "the folder of the launchers": "bin"} {
		t.Run("[TC-PDAGENT-573] "+name+" is a link: nothing behind it is written or removed", func(t *testing.T) {
			h := newHost(t)
			dir, before := theirs(t)
			link := filepath.Join(h.dir, at)
			_ = os.MkdirAll(filepath.Dir(link), 0o755)
			if err := os.Symlink(dir, link); err != nil {
				t.Fatal(err)
			}
			h.keeper()
			// Exercise startup cleanup before the first list, regardless of goroutine scheduling.
			h.k.clear(0)
			if to, err := os.Readlink(link); err != nil || to != dir {
				t.Fatalf("startup cleanup changed the link: %q, %v", to, err)
			}
			h.start()
			h.give("claude failed - "+CodeFailed+" -", h.program("2.1.200"))
			h.give("")
			h.k.HostDeleted()
			h.stop()
			if after := filesIn(t, dir); !slices.Equal(after, before) {
				t.Errorf("left %q\nof %q", after, before)
			}
			if to, _ := os.Readlink(link); to != dir {
				t.Errorf("the link leads to %q", to)
			}
		})
	}

	t.Run("[TC-PDAGENT-573] a folder that became a link after the install is not emptied through it", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		moved := filepath.Join(t.TempDir(), "claude")
		if err := os.Rename(filepath.Join(h.dir, "claude"), moved); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(moved, filepath.Join(h.dir, "claude")); err != nil {
			t.Fatal(err)
		}
		h.give("")
		h.eventually("the launcher is gone", func() bool { _, err := os.Lstat(filepath.Join(h.dir, "bin")); return os.IsNotExist(err) })
		if _, err := os.Stat(filepath.Join(moved, "2.1.200", "claude")); err != nil {
			t.Error(err)
		}
		if to, _ := os.Readlink(filepath.Join(h.dir, "claude")); to != moved {
			t.Errorf("the link leads to %q", to)
		}
	})

	t.Run("[TC-PDAGENT-573] what is written down behind a link is not taken for the agent's own", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.stop()
		moved := filepath.Join(t.TempDir(), "ai-cli")
		if err := os.Rename(h.dir, moved); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(moved, h.dir); err != nil {
			t.Fatal(err)
		}
		h.keeper()
		h.start()
		h.give("claude failed - "+CodeFailed+" -", h.program("2.1.200"))
	})

	t.Run("[TC-PDAGENT-573] what the agent did not make stays, a link and a file among the versions too", func(t *testing.T) {
		h := newHost(t)
		dir, before := theirs(t)
		of := filepath.Join(h.dir, "claude")
		_ = os.MkdirAll(filepath.Join(of, "notes"), 0o755)
		_ = os.MkdirAll(filepath.Join(of, "2.1.151"), 0o755)
		_ = os.WriteFile(filepath.Join(of, "2.1.152"), nil, 0o600)
		_ = os.Symlink(dir, filepath.Join(of, "2.1.150"))
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		if got := filesIn(t, of); !slices.Equal(got, []string{"2.1.150 -> " + dir, "2.1.152", "2.1.200", "2.1.200/claude", "notes"}) {
			t.Errorf("there is %q", got)
		}
		if after := filesIn(t, dir); !slices.Equal(after, before) {
			t.Errorf("left %q", after)
		}
	})
}

func TestTotal(t *testing.T) {
	t.Run("[TC-PDAGENT-574] a source that sends a byte now and then is given up, and the next CLI is installed", func(t *testing.T) {
		h := newHost(t)
		h.k.total = 300 * time.Millisecond
		item := h.program("2.1.200")
		item.Files[0].Size, item.Files[0].UnpackedSize = 1<<20, 1<<20
		h.vendor.has(pathOf(item.Files[0].URL), func(w http.ResponseWriter, r *http.Request) {
			for r.Context().Err() == nil {
				_, _ = w.Write([]byte("#"))
				w.(http.Flusher).Flush()
				time.Sleep(10 * time.Millisecond)
			}
		})
		h.start()
		h.give("claude failed - "+CodeDownload+" -, codex installed 0.180.0 - -", item, h.packed("codex", "0.180.0", "bin/codex", codexArchive(t)))
	})

	t.Run("[TC-PDAGENT-574] the limit lets the largest file through at half a megabit and ends before the server's", func(t *testing.T) {
		const largest, perSecond = 326_443_696, 500_000 / 8
		if needs := time.Duration(largest/perSecond) * time.Second; New(Options{}).total < needs || fetchMax > 100*time.Minute {
			t.Errorf("%s for a file that takes %s", fetchMax, needs)
		}
	})
}

func TestGuards(t *testing.T) {
	unknown := func() ([]process, bool) { return nil, false }

	t.Run("[TC-PDAGENT-569] a folder that is not written down stays while the processes cannot be read", func(t *testing.T) {
		h := newHost(t)
		h.k.running = unknown
		lost := filepath.Join(h.dir, "claude", "2.1.150")
		_ = os.MkdirAll(lost, 0o755)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		if _, err := os.Stat(lost); err != nil {
			t.Error(err)
		}
		h.stop()
		h.keeper()
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.eventually("it is gone", func() bool { _, err := os.Stat(lost); return os.IsNotExist(err) })
	})

	t.Run("[TC-PDAGENT-569] no version makes room while the processes cannot be read", func(t *testing.T) {
		h := newHost(t)
		h.k.running = unknown
		h.start()
		for _, version := range []string{"2.1.200", "2.1.201", "2.1.202"} {
			h.give("claude installed "+version+" - -", h.program(version))
		}
		h.give("claude waiting 2.1.202 - -", h.program("2.1.203"))
		if got := filesIn(t, filepath.Join(h.dir, "claude")); len(got) != 6 {
			t.Errorf("there is %q", got)
		}
	})

	t.Run("[TC-PDAGENT-569] a process that is still the launcher counts, and one below a home reached by a link", func(t *testing.T) {
		real := t.TempDir()
		linked := filepath.Join(t.TempDir(), "home")
		if err := os.Symlink(real, linked); err != nil {
			t.Fatal(err)
		}
		h := newHostIn(t, linked)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.stop()
		within, err := filepath.EvalSymlinks(h.dir) // the temporary folder can be reached by a link itself
		if err != nil {
			t.Fatal(err)
		}
		for path, want := range map[string]int{
			h.k.launcherPath("claude"):                             1,
			filepath.Join(h.dir, "claude", "2.1.200", "claude"):    1,
			filepath.Join(within, "claude", "2.1.200", "claude"):   1,
			filepath.Join(within, "claude", "2.1.200-0", "claude"): 0,
			filepath.Join(real, "elsewhere", "claude"):             0,
		} {
			if got := h.k.users([]process{{pid: 1, paths: []string{"/bin/sh", path}}}, "claude", "2.1.200"); got != want {
				t.Errorf("%s: %d", path, got)
			}
		}
	})

	t.Run("[TC-PDAGENT-568] a list that failed is not tried again until the server asks", func(t *testing.T) {
		h := newHost(t)
		h.start()
		item := h.program("2.1.200")
		h.vendor.has(pathOf(item.Files[0].URL), http.NotFound)
		h.give("claude failed - "+CodeDownload+" -", item)
		for range 3 {
			signal(h.k.wake) // as the timer does
			time.Sleep(20 * time.Millisecond)
		}
		if asked := h.vendor.requests(); len(asked) != 1 {
			t.Errorf("asked %q", asked)
		}
		h.give("claude failed - "+CodeDownload+" -", item)
		if asked := h.vendor.requests(); len(asked) != 2 {
			t.Errorf("asked again %q", asked)
		}
	})

	t.Run("[TC-PDAGENT-566] of a program listed twice only the first is installed", func(t *testing.T) {
		h := newHost(t)
		h.start()
		first, second := h.program("2.1.200"), h.program("2.1.201")
		h.k.Receive(h.list(first, second))
		h.eventually("one is installed", func() bool { return h.k.Launcher("claude") != "" })
		h.give("claude installed 2.1.200 - -", held(first))
		if asked := h.vendor.requests(); len(asked) != 1 {
			t.Errorf("fetched %q", asked)
		}
	})

	t.Run("[TC-PDAGENT-566] a full disk is said as that, in a download and in an archive", func(t *testing.T) {
		// A disk of 1 MB, for example: docker run --tmpfs /small:size=1m,mode=1777 -e PDMUX_TEST_SMALL_DISK=/small
		small := os.Getenv("PDMUX_TEST_SMALL_DISK")
		if small == "" {
			t.Skip("PDMUX_TEST_SMALL_DISK names no small disk")
		}
		h := newHost(t)
		content := make([]byte, 4<<20)
		h.vendor.has("/large", body(content))
		at := filepath.Join(small, "download")
		err := fetch(t.Context(), h.k.client, protocol.AgentAiCliFile{URL: "https://downloads.claude.ai/large", Digest: digestOf(content), Size: 4 << 20}, at, time.Minute, time.Minute)
		if codeOf(err) != CodeDisk {
			t.Errorf("the download: %v", err)
		}
		_ = os.Remove(at)
		archive := filepath.Join(h.home, "archive")
		_ = os.WriteFile(archive, archiveOf(t, textFile("a", string(content))), 0o600)
		into := filepath.Join(small, "into")
		_ = os.Mkdir(into, 0o755)
		if err := unpack(t.Context(), archive, into, 8<<20); codeOf(err) != CodeDisk {
			t.Errorf("the archive: %v", err)
		}
		_ = os.RemoveAll(into)
	})
}
