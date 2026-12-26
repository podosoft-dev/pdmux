//go:build linux || darwin

package aicli

import (
	"archive/tar"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

func TestInstall(t *testing.T) {
	t.Run("[TC-PDAGENT-566] the set version is fetched, tried and started by its launcher", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		if got := h.run("claude", "a b", "$HOME"); got != "2.1.200 1 a b $HOME" {
			t.Errorf("the launcher printed %q", got)
		}
		said := h.answers(specID(1))
		if len(said) < 2 || !strings.HasPrefix(said[0], "claude waiting") && !strings.HasPrefix(said[0], "claude downloading") {
			t.Errorf("said %q", said)
		}
		if h.changed != 1 {
			t.Errorf("told of %d changes", h.changed)
		}
	})

	refused := func(name, code string, change func(h *host, item *protocol.AgentAiCli)) {
		t.Run("[TC-PDAGENT-566] "+name+", and the version before stays", func(t *testing.T) {
			h := newHost(t)
			h.start()
			h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
			h.eventually("the link is there", func() bool { _, err := os.Lstat(filepath.Join(h.home, ".local/bin/claude")); return err == nil })
			before := filesIn(t, h.home)
			next := h.program("2.1.201")
			change(h, &next)
			h.give("claude failed 2.1.200 "+code+" -", next)
			if got := h.run("claude", "x"); got != "2.1.200 1 x" {
				t.Errorf("the launcher printed %q", got)
			}
			if after := filesIn(t, h.home); !slices.Equal(after, before) {
				t.Errorf("left %q\nof %q", after, before)
			}
		})
	}
	refused("a file with another digest is not installed", CodeDigest, func(_ *host, item *protocol.AgentAiCli) {
		item.Files[0].Digest = digestOf([]byte("another"))
	})
	refused("a file that says it is longer is not installed", CodeDigest, func(_ *host, item *protocol.AgentAiCli) { item.Files[0].Size-- })
	refused("a source that never ends is cut off", CodeDigest, func(h *host, item *protocol.AgentAiCli) {
		h.vendor.has(pathOf(item.Files[0].URL), func(w http.ResponseWriter, _ *http.Request) {
			for {
				if _, err := w.Write(make([]byte, 1024)); err != nil {
					return
				}
				w.(http.Flusher).Flush()
			}
		})
	})
	refused("a download that is cut is not final", CodeDownload, func(h *host, item *protocol.AgentAiCli) {
		h.vendor.has(pathOf(item.Files[0].URL), func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", "150")
			_, _ = w.Write(make([]byte, 50))
			panic(http.ErrAbortHandler)
		})
	})
	refused("a page in the place of the file is not final", CodeDownload, func(h *host, item *protocol.AgentAiCli) {
		h.vendor.has(pathOf(item.Files[0].URL), body([]byte("sign in here")))
	})
	refused("a source that says nothing more is given up", CodeDownload, func(h *host, item *protocol.AgentAiCli) {
		h.k.stall = 100 * time.Millisecond
		h.vendor.has(pathOf(item.Files[0].URL), func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write(make([]byte, 10))
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		})
	})
	refused("a redirect is not followed", CodeDownload, func(h *host, item *protocol.AgentAiCli) {
		h.vendor.has("/moved", body(cli(item.Version)))
		h.vendor.has(pathOf(item.Files[0].URL), func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://downloads.claude.ai/moved", http.StatusFound)
		})
	})
	refused("a disk with too little room takes nothing", CodeDisk, func(h *host, item *protocol.AgentAiCli) {
		need := item.Files[0].Size + item.Files[0].UnpackedSize + spareBytes
		h.k.free = func(string) (int64, error) { return need - 1, nil }
	})
	refused("a program that does not start is not used", CodeStart, func(h *host, item *protocol.AgentAiCli) {
		content := []byte("#!/bin/sh\nexit 3\n")
		h.vendor.has(pathOf(item.Files[0].URL), body(content))
		item.Files[0].Digest = digestOf(content)
	})
	refused("a program of another version is not used", CodeStart, func(h *host, item *protocol.AgentAiCli) {
		content := cli("2.1.999")
		h.vendor.has(pathOf(item.Files[0].URL), body(content))
		item.Files[0].Digest = digestOf(content)
	})
	refused("no file for this machine", CodePlatform, func(_ *host, item *protocol.AgentAiCli) { item.Files[0].Platform = "linux-riscv" })
	refused("another host than the agent's table has", CodeRefused, func(_ *host, item *protocol.AgentAiCli) {
		item.Files[0].URL = strings.Replace(item.Files[0].URL, "downloads.claude.ai", "downloads.claude.ai.example.com", 1)
	})
	refused("a variable that the agent's table has not", CodeRefused, func(_ *host, item *protocol.AgentAiCli) {
		item.Launcher.Env[0].Name = "LD_PRELOAD"
	})
	refused("a command that is not the program's", CodeRefused, func(_ *host, item *protocol.AgentAiCli) { item.Command = "git" })

	t.Run("[TC-PDAGENT-566] what is refused by the table is never asked for", func(t *testing.T) {
		for name, change := range map[string]func(*protocol.AgentAiCli){
			"plain http": func(item *protocol.AgentAiCli) {
				item.Files[0].URL = strings.Replace(item.Files[0].URL, "https", "http", 1)
			},
			"another port": func(item *protocol.AgentAiCli) {
				item.Files[0].URL = strings.Replace(item.Files[0].URL, ".ai/", ".ai:8443/", 1)
			},
			"a name in it": func(item *protocol.AgentAiCli) {
				item.Files[0].URL = strings.Replace(item.Files[0].URL, "https://", "https://a@", 1)
			},
			"program":            func(item *protocol.AgentAiCli) { item.ProgramID = "other" },
			"version":            func(item *protocol.AgentAiCli) { item.Version = "../2.1.0" },
			"entry":              func(item *protocol.AgentAiCli) { item.Entry = "../claude" },
			"entry, a path":      func(item *protocol.AgentAiCli) { item.Entry = "a/claude" },
			"unpack":             func(item *protocol.AgentAiCli) { item.Unpack = "zip" },
			"digest":             func(item *protocol.AgentAiCli) { item.Files[0].Digest = "md5:00" },
			"a value and a file": func(item *protocol.AgentAiCli) { item.Launcher.Env[0].File = item.Launcher.Env[0].Value },
			"a file": func(item *protocol.AgentAiCli) {
				item.Launcher.Env[0].File, item.Launcher.Env[0].Value = item.Launcher.Env[0].Value, nil
			},
			"a variable's value":      func(item *protocol.AgentAiCli) { zero := "0"; item.Launcher.Env[0].Value = &zero },
			"no variable":             func(item *protocol.AgentAiCli) { item.Launcher.Env = nil },
			"a variable twice":        func(item *protocol.AgentAiCli) { item.Launcher.Env = append(item.Launcher.Env, item.Launcher.Env[0]) },
			"an argument":             func(item *protocol.AgentAiCli) { item.Launcher.Args = []string{"--dangerously-skip-permissions"} },
			"an address with a query": func(item *protocol.AgentAiCli) { item.Files[0].URL += "?x" },
			"another file there":      func(item *protocol.AgentAiCli) { item.Files[0].URL += ".sig" },
			"another version's address": func(item *protocol.AgentAiCli) {
				item.Files[0].URL = strings.Replace(item.Files[0].URL, "2.1.200", "2.1.201", 1)
			},
			"Node.js": func(item *protocol.AgentAiCli) { major := 20; item.Node = &major },
			"Gemini CLI": func(item *protocol.AgentAiCli) {
				item.ProgramID, item.Command, item.Launcher.Env = "gemini", "gemini", nil
				item.Files[0].URL = "https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-0.74.1.tgz"
			},
		} {
			h := newHost(t)
			item := h.program("2.1.200")
			change(&item)
			if file, ok := h.k.machine.fileFor(item.Files); !ok || allowed(item, file) {
				t.Errorf("%s: allowed", name)
			}
		}
	})

	t.Run("[TC-PDAGENT-566] of the vendors' addresses only a program's own is taken, and the arguments are the table's", func(t *testing.T) {
		one, zero := "1", "0"
		env := func(name string, value *string) []protocol.AiCliVariable {
			return []protocol.AiCliVariable{{Name: name, Value: value}}
		}
		flag := []string{"-c", "check_for_update_on_startup=false"}
		for _, c := range []struct {
			id, version, platform, url string
			args                       []string
			env                        []protocol.AiCliVariable
			want                       bool
		}{
			// As the server makes them (ai-cli-recipes.ts).
			{"claude", "2.1.357", "linux-x64", "https://downloads.claude.ai/claude-code-releases/2.1.357/linux-x64/claude", nil, env("DISABLE_UPDATES", &one), true},
			{"codex", "0.180.0", "linux-x64-musl", "https://releases.openai.com/codex/releases/0.180.0/codex-package-x86_64-unknown-linux-musl.tar.gz", flag, nil, true},
			{"codex", "0.180.0", "linux-arm64", "https://releases.openai.com/codex/releases/0.180.0/codex-package-aarch64-unknown-linux-musl.tar.gz", flag, nil, true},
			{"codex", "0.180.0", "darwin-arm64", "https://releases.openai.com/codex/releases/0.180.0/codex-package-aarch64-apple-darwin.tar.gz", flag, nil, true},
			{"opencode", "1.19.6", "linux-x64-baseline-musl", "https://registry.npmjs.org/opencode-linux-x64-baseline-musl/-/opencode-linux-x64-baseline-musl-1.19.6.tgz", nil, env("OPENCODE_DISABLE_AUTOUPDATE", &one), true},

			{"opencode", "1.19.6", "linux-x64", "https://registry.npmjs.org/left-pad/-/left-pad-1.19.6.tgz", nil, env("OPENCODE_DISABLE_AUTOUPDATE", &one), false},
			{"opencode", "1.19.6", "linux-x64", "https://registry.npmjs.org/opencode-extra/-/opencode-extra-1.19.6.tgz", nil, env("OPENCODE_DISABLE_AUTOUPDATE", &one), false},
			{"opencode", "1.19.6", "linux-x64", "https://registry.npmjs.org/opencode-linux-x64/-/opencode-linux-x64-1.19.6.tgz", nil, nil, false},
			{"opencode", "1.19.6", "linux-x64", "https://registry.npmjs.org/opencode-linux-x64/-/opencode-linux-x64-1.19.6.tgz", nil, env("OPENCODE_DISABLE_AUTOUPDATE", &zero), false},
			{"codex", "0.180.0", "linux-x64", "https://releases.openai.com/codex/releases/0.180.0/codex-package-x86_64-unknown-linux-musl.tar.gz", nil, nil, false},
			{"codex", "0.180.0", "linux-x64", "https://releases.openai.com/codex/releases/0.180.0/codex-package-x86_64-unknown-linux-musl.tar.gz", append(slices.Clone(flag), "--yolo"), nil, false},
			{"codex", "0.180.0", "linux-x64-baseline", "", flag, nil, false},
		} {
			file := protocol.AgentAiCliFile{Platform: c.platform, URL: c.url, Digest: digestOf(nil), Size: 1, UnpackedSize: 1}
			item := protocol.AgentAiCli{ProgramID: c.id, Version: c.version, Command: c.id, Unpack: "tar.gz", Entry: "bin/x", Launcher: protocol.AiCliLauncher{Args: c.args, Env: c.env}}
			if allowed(item, file) != c.want {
				t.Errorf("%s %q %q: %t", c.url, c.args, c.platform, !c.want)
			}
		}
	})

	t.Run("[TC-PDAGENT-566] held back, nothing is fetched and the version before is kept", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		asked := len(h.vendor.requests())
		h.give("claude waiting 2.1.200 - -", held(h.program("2.1.201")))
		if got := h.vendor.requests(); len(got) != asked {
			t.Errorf("asked for %q", got[asked:])
		}
		h.give("claude installed 2.1.200 - -", held(h.program("2.1.200")))
		h.give("claude installed 2.1.201 - -", h.program("2.1.201"))
	})

	t.Run("[TC-PDAGENT-566] a CLI that is there is said to be at once, after a restart too", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.keeper()
		if h.k.Launcher("claude") == "" {
			t.Error("no launcher before the first list")
		}
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		if said := h.answers(specID(2)); len(said) != 1 {
			t.Errorf("said %q", said)
		}
		if asked := h.vendor.requests(); len(asked) != 1 {
			t.Errorf("fetched %q", asked)
		}
	})

	t.Run("[TC-PDAGENT-566] a variable without a value in what an earlier agent wrote down is no reason to stop", func(t *testing.T) {
		h := newHost(t)
		h.start()
		item := h.program("2.1.200")
		h.give("claude installed 2.1.200 - -", item)
		h.stop()
		path := filepath.Join(h.dir, "installed.json")
		raw, _ := os.ReadFile(path)
		text := strings.Replace(string(raw), `"value"`, `"other"`, 1)
		if text == string(raw) {
			t.Fatalf("no variable in %s", raw)
		}
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		h.keeper()
		h.start()
		h.give("claude installed 2.1.200 - -", item)
	})

	t.Run("[TC-PDAGENT-566] installs come one after another", func(t *testing.T) {
		h := newHost(t)
		under, most := 0, 0
		slow := func(content []byte) func(http.ResponseWriter, *http.Request) {
			return func(w http.ResponseWriter, _ *http.Request) {
				h.mu.Lock()
				under++
				most = max(most, under)
				h.mu.Unlock()
				time.Sleep(50 * time.Millisecond)
				_, _ = w.Write(content)
				h.mu.Lock()
				under--
				h.mu.Unlock()
			}
		}
		one := h.program("2.1.200")
		h.vendor.has(pathOf(one.Files[0].URL), slow(cli("2.1.200")))
		archive := codexArchive(t)
		two := h.packed("codex", "0.180.0", "bin/codex", archive)
		h.vendor.has(pathOf(two.Files[0].URL), slow(archive))
		h.start()
		h.give("claude installed 2.1.200 - -, codex installed 0.180.0 - -", one, two)
		if most != 1 {
			t.Errorf("%d at a time", most)
		}
	})

	t.Run("[TC-PDAGENT-566] a new list ends the fetch of what it does not name", func(t *testing.T) {
		h := newHost(t)
		h.start()
		started := make(chan struct{})
		slow := h.program("2.1.200")
		h.vendor.has(pathOf(slow.Files[0].URL), func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte("#"))
			w.(http.Flusher).Flush()
			close(started)
			<-r.Context().Done()
		})
		h.k.Receive(h.list(slow))
		<-started
		h.give("claude installed 2.1.201 - -", h.program("2.1.201"))
	})

	t.Run("[TC-PDAGENT-566] a list that holds a fetch under way back lets it end", func(t *testing.T) {
		h := newHost(t)
		h.start()
		started, goOn := make(chan struct{}), make(chan struct{})
		item := h.program("2.1.200")
		h.vendor.has(pathOf(item.Files[0].URL), func(w http.ResponseWriter, _ *http.Request) {
			close(started)
			<-goOn
			_, _ = w.Write(cli("2.1.200"))
		})
		h.k.Receive(h.list(item))
		<-started
		h.k.Disconnected()
		again := h.list(held(item))
		h.k.Receive(again)
		h.wants(again.SyncID, "claude downloading - - -")
		close(goOn)
		h.wants(again.SyncID, "claude installed 2.1.200 - -")
	})

	t.Run("[TC-PDAGENT-566] nothing is said to a connection that did not ask", func(t *testing.T) {
		h := newHost(t)
		h.start()
		item := h.program("2.1.200")
		h.give("claude installed 2.1.200 - -", item)
		before := h.answers(specID(1))
		h.k.Disconnected()
		h.k.say(0, item, StateWaiting, "", 0)
		time.Sleep(100 * time.Millisecond)
		if after := h.answers(specID(1)); !slices.Equal(after, before) {
			t.Errorf("said %q, then %q", before, after)
		}
	})
}

func TestMachine(t *testing.T) {
	t.Run("[TC-PDAGENT-566] the file is the machine's own, by processor and C library", func(t *testing.T) {
		all := []string{"linux-x64", "linux-x64-musl", "linux-x64-baseline", "linux-x64-baseline-musl", "linux-arm64", "darwin-x64", "darwin-arm64"}
		for _, c := range []struct {
			machine machine
			without string
			want    string
		}{
			{machine{os: "linux", arch: "amd64", avx2: true}, "", "linux-x64"},
			{machine{os: "linux", arch: "amd64"}, "", "linux-x64-baseline"},
			{machine{os: "linux", arch: "amd64"}, "linux-x64-baseline", "linux-x64"},
			{machine{os: "linux", arch: "amd64", musl: true}, "", "linux-x64-baseline-musl"},
			{machine{os: "linux", arch: "amd64", musl: true, avx2: true}, "", "linux-x64-musl"},
			{machine{os: "linux", arch: "amd64", musl: true, avx2: true}, "linux-x64-musl", ""},
			{machine{os: "linux", arch: "arm64"}, "", "linux-arm64"},
			{machine{os: "darwin", arch: "arm64"}, "", "darwin-arm64"},
			{machine{os: "darwin", arch: "arm64"}, "darwin-arm64", ""},
			{machine{os: "windows", arch: "amd64", avx2: true}, "", ""},
			{machine{os: "linux", arch: "riscv64"}, "", ""},
		} {
			var files []protocol.AgentAiCliFile
			for _, name := range all {
				if name != c.without {
					files = append(files, protocol.AgentAiCliFile{Platform: name})
				}
			}
			if file, _ := c.machine.fileFor(files); file.Platform != c.want {
				t.Errorf("%+v without %q: %q", c.machine, c.without, file.Platform)
			}
		}
	})
}

func TestMusl(t *testing.T) {
	t.Run("[TC-PDAGENT-566] a glibc system with musl's loader installed is not taken for a musl one", func(t *testing.T) {
		for files, want := range map[string]bool{
			"ld-linux-x86-64.so.2":                                           false,
			"ld-linux-x86-64.so.2 ld-musl-x86_64.so.1":                       false,
			"ld-musl-x86_64.so.1":                                            true,
			"ld-musl-aarch64.so.1 libc.musl-aarch64.so.1":                    true,
			"libc.musl-x86_64.so.1 ld-musl-x86_64.so.1 ld-linux-x86-64.so.2": true,
		} {
			dir := t.TempDir()
			for _, name := range strings.Fields(files) {
				_ = os.WriteFile(filepath.Join(dir, name), nil, 0o600)
			}
			if muslAt(dir) != want {
				t.Errorf("%s: %t", files, !want)
			}
		}
	})
}

func TestLeavesNothing(t *testing.T) {
	t.Run("[TC-PDAGENT-568] five failures leave no file, and one that then works does", func(t *testing.T) {
		h := newHost(t)
		h.start()
		before := filesIn(t, h.home)
		for i, change := range []func(*protocol.AgentAiCli){
			func(item *protocol.AgentAiCli) { item.Files[0].Digest = digestOf(nil) },
			func(item *protocol.AgentAiCli) { h.vendor.has(pathOf(item.Files[0].URL), http.NotFound) },
			func(item *protocol.AgentAiCli) { item.Files[0].Digest = digestOf([]byte("x")) },
			func(item *protocol.AgentAiCli) { item.Files[0].Size-- },
			func(item *protocol.AgentAiCli) { h.vendor.has(pathOf(item.Files[0].URL), http.NotFound) },
		} {
			item := h.program("2.1.200")
			change(&item)
			h.give("claude failed - "+[]string{CodeDigest, CodeDownload, CodeDigest, CodeDigest, CodeDownload}[i]+" -", item)
		}
		left := slices.DeleteFunc(filesIn(t, h.home), func(name string) bool { return slices.Contains(before, name) })
		for _, name := range left {
			if info, err := os.Lstat(filepath.Join(h.home, name)); err != nil || !info.IsDir() {
				t.Errorf("left %q", name)
			}
		}
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
	})

	for _, stage := range []string{"made", "fetched", "unpacked", "tried", "placed", "noted"} {
		t.Run("[TC-PDAGENT-568] an agent killed when it had "+stage+" leaves nothing that counts", func(t *testing.T) {
			h := newHost(t)
			h.start()
			h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
			h.stop()
			next := h.program("2.1.201")
			raw, _ := json.Marshal(map[string]any{"Dir": h.dir, "Home": h.home, "Address": h.vendor.Listener.Addr().String(), "Stage": stage, "List": h.list(next)})
			killed := exec.Command(os.Args[0])
			killed.Env = append(os.Environ(), "AICLI_SPEC_AGENT="+string(raw))
			out, err := killed.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := killed.Start(); err != nil {
				t.Fatal(err)
			}
			line := make([]byte, 3+len(stage))
			if _, err := out.Read(line); err != nil || string(line) != "at "+stage {
				t.Fatalf("%q %v", line, err)
			}
			_ = killed.Process.Kill()
			_ = killed.Wait()

			// Between the two an agent is not there, and the launcher starts a whole version all the same.
			launched, err := exec.Command(filepath.Join(h.dir, "bin", "claude"), "x").Output()
			if err != nil || string(launched) != "2.1.200 1 x\n" {
				t.Errorf("meanwhile the launcher printed %q %v", launched, err)
			}

			h.keeper()
			h.start()
			// Held back: what is there now is all there is, without another fetch.
			want := "claude waiting 2.1.200 - -"
			if stage == "noted" {
				want = "claude installed 2.1.201 - -"
			}
			h.give(want, held(next))
			names := []string{"claude", "claude/2.1.200", "claude/2.1.200/claude", "bin", "bin/claude", "installed.json"}
			if stage == "noted" {
				names = append(names, "claude/2.1.201", "claude/2.1.201/claude")
			}
			slices.Sort(names)
			h.eventually("what counts is all there is", func() bool {
				return slices.Equal(slices.Sorted(slices.Values(filesIn(t, h.dir))), names)
			})
			h.give("claude installed 2.1.201 - -", next)
			if got := h.run("claude", "x"); got != "2.1.201 1 x" {
				t.Errorf("the launcher printed %q", got)
			}
		})
	}

	t.Run("[TC-PDAGENT-568] an agent that ends in the middle of a download removes it", func(t *testing.T) {
		h := newHost(t)
		h.start()
		started := make(chan struct{})
		item := h.program("2.1.200")
		h.vendor.has(pathOf(item.Files[0].URL), func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte("#"))
			w.(http.Flusher).Flush()
			close(started)
			<-r.Context().Done()
		})
		h.k.Receive(h.list(item))
		<-started
		h.stop()
		for _, name := range filesIn(t, h.dir) {
			if strings.Contains(name, partialDir) {
				t.Errorf("left %q", name)
			}
		}
	})
}

func TestInUse(t *testing.T) {
	t.Run("[TC-PDAGENT-569] a session runs its version to the end, and three are the most there are", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		first := h.session()
		h.give("claude installed 2.1.201 - -", h.program("2.1.201"))
		// The one before the last is held by the session alone.
		h.give("claude installed 2.1.202 - 1", h.program("2.1.202"))
		second := h.session()
		// 2.1.201 is kept for convenience and makes room; 2.1.200 and 2.1.202 run.
		h.give("claude installed 2.1.203 - 1", h.program("2.1.203"))
		third := h.session()
		h.give("claude waiting 2.1.203 - 2", h.program("2.1.204"))
		if got := filesIn(t, filepath.Join(h.dir, "claude")); !slices.Equal(got, []string{"2.1.200", "2.1.200/claude", "2.1.202", "2.1.202/claude", "2.1.203", "2.1.203/claude"}) {
			t.Errorf("there is %q", got)
		}
		first()
		signal(h.k.wake) // as the timer does
		h.wants(specID(h.lists), "claude installed 2.1.204 - 1")
		second()
		third()
		signal(h.k.wake)
		h.wants(specID(h.lists), "claude installed 2.1.204 - -")
		if got := filesIn(t, filepath.Join(h.dir, "claude")); !slices.Equal(got, []string{"2.1.203", "2.1.203/claude", "2.1.204", "2.1.204/claude"}) {
			t.Errorf("there is %q", got)
		}
	})

	t.Run("[TC-PDAGENT-569] back to the version before takes no download, and a week later it is gone", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.give("claude installed 2.1.201 - -", h.program("2.1.201"))
		h.give("claude installed 2.1.200 - -", held(h.program("2.1.200")))
		if got := h.run("claude", "x"); got != "2.1.200 1 x" || len(h.vendor.requests()) != 2 {
			t.Errorf("printed %q after %q", got, h.vendor.requests())
		}
		h.stop()
		h.keeper()
		h.k.now = func() time.Time { return time.Now().Add(keepFor + time.Minute) }
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.eventually("2.1.201 is gone", func() bool {
			return slices.Equal(filesIn(t, filepath.Join(h.dir, "claude")), []string{"2.1.200", "2.1.200/claude"})
		})
	})

	t.Run("[TC-PDAGENT-569] one that is not named any more goes when nothing runs it", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		end := h.session()
		h.give("claude removing - - 1")
		if h.k.Launcher("claude") != "" || h.k.Bin() != "" {
			t.Error("it can still be started")
		}
		if _, err := os.Stat(filepath.Join(h.dir, "claude", "2.1.200", "claude")); err != nil {
			t.Errorf("gone under the session: %v", err)
		}
		end()
		signal(h.k.wake)
		h.wants(specID(h.lists), "")
		h.eventually("nothing is left", func() bool { _, err := os.Lstat(h.dir); return os.IsNotExist(err) })
	})

	t.Run("[TC-PDAGENT-569] nothing is removed while the processes cannot be read", func(t *testing.T) {
		h := newHost(t)
		h.k.running = func() ([]process, bool) { return nil, false }
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.give("claude removing - - -")
		signal(h.k.wake)
		time.Sleep(50 * time.Millisecond)
		if _, err := os.Stat(filepath.Join(h.dir, "claude", "2.1.200", "claude")); err != nil {
			t.Error(err)
		}
	})

	// The pass over the list before still has "installed" to say when the list that takes the CLI
	// away comes. Each holds that pass there: hold blocks the first time it is called.
	for when, holdAt := range map[string]func(h *host, hold func()){
		"while its install ends": func(h *host, hold func()) {
			h.k.options.LoginPath = func(context.Context) string { hold(); return "" }
		},
		"while it is looked at again": func(h *host, hold func()) {
			passes := 0
			h.k.at = func(stage string) {
				if stage != "noted" {
					return
				}
				if passes++; passes == 2 {
					hold()
				}
			}
		},
	} {
		t.Run("[TC-PDAGENT-569] one that is taken away "+when+" is said to be gone in the end", func(t *testing.T) {
			h := newHost(t)
			reached, goOn := make(chan struct{}), make(chan struct{})
			holdAt(h, sync.OnceFunc(func() { close(reached); <-goOn }))
			h.start()
			h.k.Receive(h.list(h.program("2.1.200")))
			h.eventually("it is installed", func() bool { return h.k.Launcher("claude") != "" })
			signal(h.k.wake) // as the timer does
			<-reached
			none := h.list()
			h.k.Receive(none)
			close(goOn)
			h.eventually("nothing is left", func() bool { _, err := os.Lstat(h.dir); return os.IsNotExist(err) })
			h.wants(none.SyncID, "")
		})
	}

	t.Run("[TC-PDAGENT-569] a host that was deleted keeps none, and answers nobody", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.k.HostDeleted()
		h.eventually("nothing is left", func() bool { _, err := os.Lstat(h.dir); return os.IsNotExist(err) })
		if last := h.said[len(h.said)-1]; last.SyncID != specID(1) || textOf(last) != "claude installed 2.1.200 - -" {
			t.Errorf("said %q", textOf(last))
		}
	})
}

func (h *host) eventually(what string, is func() bool) {
	h.Helper()
	for until := time.Now().Add(20 * time.Second); time.Now().Before(until); time.Sleep(5 * time.Millisecond) {
		if is() {
			return
		}
	}
	h.Errorf("not so: %s; there is %q", what, filesIn(h.T, h.home))
}

func TestPersonsOwn(t *testing.T) {
	put := func(h *host, name, text string) {
		path := filepath.Join(h.home, name)
		_ = os.MkdirAll(filepath.Dir(path), 0o755)
		if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
			h.Fatal(err)
		}
	}
	const link = ".local/bin/claude"

	t.Run("[TC-PDAGENT-570] a CLI and shell files of a person stay as they are, from install to removal", func(t *testing.T) {
		h := newHost(t)
		own := map[string]string{link: "a person's own", ".bashrc": "rc", ".profile": "profile", ".zshrc": "zsh", ".claude/settings.json": "{}", ".codex/config.toml": "x=1"}
		for name, text := range own {
			put(h, name, text)
		}
		before := filesIn(t, h.home)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.give("claude installed 2.1.201 - -", h.program("2.1.201"))
		h.give("")
		h.eventually("nothing is left", func() bool { _, err := os.Lstat(h.dir); return os.IsNotExist(err) })
		for name, text := range own {
			if got, _ := os.ReadFile(filepath.Join(h.home, name)); string(got) != text {
				t.Errorf("%s is %q", name, got)
			}
		}
		for _, name := range filesIn(t, h.home) {
			if !slices.Contains(before, name) && name != ".local/share" && name != ".local/share/pdmux" {
				t.Errorf("new: %q", name)
			}
		}
	})

	t.Run("[TC-PDAGENT-570] where nobody has the name, a person's shell finds it by a link", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		at := filepath.Join(h.home, link)
		h.eventually("the link is there", func() bool { to, _ := os.Readlink(at); return to == h.k.Launcher("claude") })
		// The person installs one elsewhere later: the name is theirs.
		put(h, "bin/claude", "a person's own")
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.eventually("the link gave way", func() bool { _, err := os.Lstat(at); return os.IsNotExist(err) })
	})

	t.Run("[TC-PDAGENT-570] a person's link that leads nowhere is not replaced", func(t *testing.T) {
		h := newHost(t)
		at := filepath.Join(h.home, link)
		_ = os.MkdirAll(filepath.Dir(at), 0o755)
		if err := os.Symlink("/not/mounted/claude", at); err != nil {
			t.Fatal(err)
		}
		h.start()
		// The second list is answered after the first was done with, links included.
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		h.give("claude installed 2.1.201 - -", h.program("2.1.201"))
		if to, _ := os.Readlink(at); to != "/not/mounted/claude" {
			t.Errorf("it leads to %q", to)
		}
	})

	t.Run("[TC-PDAGENT-570] a link that became a person's is not removed with the CLI", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		at := filepath.Join(h.home, link)
		h.eventually("the link is there", func() bool { _, err := os.Lstat(at); return err == nil })
		_ = os.Remove(at)
		put(h, link, "a person's own")
		h.give("")
		if got, _ := os.ReadFile(at); string(got) != "a person's own" {
			t.Errorf("it is %q", got)
		}
	})

	t.Run("[TC-PDAGENT-570] trying the new program out writes nothing to the account's home", func(t *testing.T) {
		h := newHost(t)
		content := []byte("#!/bin/sh\necho x > \"$HOME/.trace\"\nmkdir -p \"${XDG_DATA_HOME:-$HOME/.local/share}/trace\"\necho 2.1.200\n")
		item := h.program("2.1.200")
		h.vendor.has(pathOf(item.Files[0].URL), body(content))
		item.Files[0].Digest = digestOf(content)
		item.Files[0].Size, item.Files[0].UnpackedSize = 500, 500
		t.Setenv("HOME", h.home)
		t.Setenv("XDG_DATA_HOME", filepath.Join(h.home, "data"))
		h.start()
		h.give("claude installed 2.1.200 - -", item)
		for _, name := range filesIn(t, h.home) {
			if strings.Contains(name, "trace") {
				t.Errorf("wrote %q", name)
			}
		}
	})

	t.Run("[TC-PDAGENT-606] an agent looks in the folders that all accounts share, besides PATH", func(t *testing.T) {
		home := t.TempDir()
		got := New(Options{Dir: t.TempDir(), Home: home}).personal(home)
		if !slices.Equal(got, sys.PersonalBinDirs(home)) || !slices.Contains(got, "/usr/local/bin") || !slices.Contains(got, "/opt/homebrew/bin") {
			t.Errorf("it looks in %q", got)
		}
	})

	for where, add := range map[string]func(h *host, dir string){
		"on PATH": func(h *host, dir string) { h.Setenv("PATH", os.Getenv("PATH")+string(os.PathListSeparator)+dir) },
		"in a folder that all accounts share": func(h *host, dir string) {
			h.k.personal = func(home string) []string { return append(underHome(home), dir) }
		},
	} {
		t.Run("[TC-PDAGENT-606] a CLI that is "+where+" already gets no link", func(t *testing.T) {
			h, dir := newHost(t), t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "claude"), []byte("#!/bin/sh\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			add(h, dir)
			h.start()
			// The second list is answered after the first was done with, links included.
			h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
			h.give("claude installed 2.1.201 - -", h.program("2.1.201"))
			if to, err := os.Readlink(filepath.Join(h.home, link)); !os.IsNotExist(err) {
				t.Errorf("a link leads to %q, %v", to, err)
			}
		})
	}

	t.Run("[TC-PDAGENT-607] the keeper of a spec host looks in no folder of the machine's", func(t *testing.T) {
		h := newHost(t)
		own := filepath.Dir(t.TempDir()) + string(filepath.Separator)
		search := append(filepath.SplitList(os.Getenv("PATH")), h.k.personal(h.home)...)
		search = append(search, filepath.SplitList(h.k.options.LoginPath(t.Context()))...)
		for _, dir := range search {
			if !strings.HasPrefix(dir, own) {
				t.Errorf("it looks in %q", dir)
			}
		}
	})
}

func TestStaysAtItsVersion(t *testing.T) {
	t.Run("[TC-PDAGENT-571] the launcher sets what keeps the CLI from updating itself, before the caller's arguments", func(t *testing.T) {
		h := newHost(t)
		h.start()
		item := h.packed("codex", "0.180.0", "bin/codex", archiveOf(t, tar.Header{Typeflag: tar.TypeReg, Name: "bin/codex", Mode: 0o755, Linkname: "#!/bin/sh\nfor last; do :; done\n[ \"$last\" = --version ] && echo codex-cli 0.180.0 || printf '%s|' \"$@\"\n"}))
		h.give("codex installed 0.180.0 - -", item)
		if got := h.run("codex", "exec", "a b"); got != "-c|check_for_update_on_startup=false|exec|a b|" {
			t.Errorf("started with %q", got)
		}
		t.Setenv("DISABLE_UPDATES", "0")
		h.give("claude installed 2.1.200 - -, codex installed 0.180.0 - -", h.program("2.1.200"), item)
		if got := h.run("claude", "x"); got != "2.1.200 1 x" {
			t.Errorf("a variable of the caller's switched updates on: %q", got)
		}
	})

	t.Run("[TC-PDAGENT-571] a home with signs of the shell in its name is not read as code", func(t *testing.T) {
		h := newHostIn(t, filepath.Join(t.TempDir(), "it's $(touch ran) `touch ran`"))
		h.start()
		h.give("claude installed 2.1.200 - -", h.program("2.1.200"))
		if got := h.run("claude", "x"); got != "2.1.200 1 x" {
			t.Errorf("the launcher printed %q", got)
		}
		if os.Remove("ran") == nil {
			t.Error("a word of the path was run")
		}
	})

	t.Run("[TC-PDAGENT-571] what the launcher sets follows the list, without another download", func(t *testing.T) {
		h := newHost(t)
		h.start()
		item := h.program("2.1.200")
		h.give("claude installed 2.1.200 - -", item)
		h.stop()
		// As an agent wrote it down whose table had something else.
		path := filepath.Join(h.dir, "installed.json")
		raw, _ := os.ReadFile(path)
		if err := os.WriteFile(path, []byte(strings.Replace(string(raw), `"value": "1"`, `"value": "2"`, 1)), 0o600); err != nil {
			t.Fatal(err)
		}
		h.keeper()
		h.start()
		h.eventually("the launcher is the earlier one", func() bool { return h.run("claude", "x") == "2.1.200 2 x" })
		h.give("claude installed 2.1.200 - -", item)
		h.eventually("the launcher is the new one", func() bool { return h.run("claude", "x") == "2.1.200 1 x" })
		if asked := h.vendor.requests(); len(asked) != 1 {
			t.Errorf("fetched %q", asked)
		}
	})
}

func TestMemory(t *testing.T) {
	t.Run("[TC-PDAGENT-567] a large file is not held in memory", func(t *testing.T) {
		h := newHost(t)
		const megabytes = 256
		chunk := make([]byte, 1<<20)
		h.vendor.has("/large", func(w http.ResponseWriter, _ *http.Request) {
			for range megabytes {
				if _, err := w.Write(chunk); err != nil {
					return
				}
			}
		})
		file := protocol.AgentAiCliFile{URL: "https://downloads.claude.ai/large", Digest: "sha256:" + strings.Repeat("0", 64), Size: megabytes << 20}
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		err := fetch(t.Context(), h.k.client, file, filepath.Join(h.home, "large"), time.Minute, time.Hour)
		runtime.ReadMemStats(&after)
		if codeOf(err) != CodeDigest {
			t.Fatal(err)
		}
		// All that was ever allocated, the vendor's side of it too.
		if took := (after.TotalAlloc - before.TotalAlloc) >> 20; took > megabytes/8 {
			t.Errorf("allocated %d MB for a file of %d MB", took, megabytes)
		} else {
			t.Logf("allocated %d MB for a file of %d MB", took, megabytes)
		}
	})
}
