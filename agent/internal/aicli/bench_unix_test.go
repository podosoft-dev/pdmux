//go:build linux || darwin

package aicli

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// TestMain makes this binary an agent's process as well: one that installs what it is given and
// stops for good at a stage, to be killed there.
func TestMain(m *testing.M) {
	if raw := os.Getenv("AICLI_SPEC_AGENT"); raw != "" {
		os.Unsetenv("AICLI_SPEC_AGENT")
		var asked struct {
			Dir, Home, Address, Stage string
			List                      protocol.AgentAiClis
		}
		if err := json.Unmarshal([]byte(raw), &asked); err != nil {
			panic(err)
		}
		k := New(Options{Dir: asked.Dir, Home: asked.Home, Client: clientTo(asked.Address), Send: func(protocol.AgentAiCliState) bool { return true }})
		k.at = func(stage string) {
			if stage == asked.Stage {
				fmt.Println("at", stage)
				select {}
			}
		}
		k.Receive(asked.List)
		k.Run(context.Background())
	}
	os.Exit(m.Run())
}

// clientTo reaches address whatever host is asked for, as if it were that one.
func clientTo(address string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, "tcp", address)
		},
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}}
}

// vendor answers for the hosts of the table.
type vendor struct {
	*httptest.Server
	mu    sync.Mutex
	files map[string]func(http.ResponseWriter, *http.Request)
	asked []string
}

func newVendor(t *testing.T) *vendor {
	v := &vendor{files: map[string]func(http.ResponseWriter, *http.Request){}}
	v.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v.mu.Lock()
		v.asked = append(v.asked, r.Host+r.URL.Path)
		answer := v.files[r.URL.Path]
		v.mu.Unlock()
		if answer == nil {
			http.NotFound(w, r)
			return
		}
		answer(w, r)
	}))
	v.Config.ErrorLog = nil
	t.Cleanup(v.Close)
	return v
}

func (v *vendor) has(path string, answer func(http.ResponseWriter, *http.Request)) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.files[path] = answer
}

func (v *vendor) requests() []string {
	v.mu.Lock()
	defer v.mu.Unlock()
	return slices.Clone(v.asked)
}

func body(content []byte) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(content) }
}

func digestOf(content []byte) string {
	sum := sha256.Sum256(content)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// cli is a program that says its version, and with "stay" runs until it is killed.
func cli(version string) []byte {
	return []byte("#!/bin/sh\nfor last; do :; done\ncase \"$last\" in\n--version) echo \"" + version + " (a CLI)\" ;;\nstay) echo up; while :; do sleep 0.1; done ;;\n*) echo \"" + version + " $DISABLE_UPDATES $*\" ;;\nesac\n")
}

func specID(n int) string { return fmt.Sprintf("00000000-0000-4000-9000-%012d", n) }

// host is one machine: a home, the agent's folder in it, a vendor, and a keeper that Run runs.
type host struct {
	*testing.T
	home, dir string
	vendor    *vendor
	k         *Keeper

	mu      sync.Mutex
	said    []protocol.AgentAiCliState
	changed int
	lists   int
	end     func()
}

func newHost(t *testing.T) *host { return newHostIn(t, t.TempDir()) }

func newHostIn(t *testing.T, home string) *host {
	h := &host{T: t, home: home, vendor: newVendor(t)}
	h.dir = filepath.Join(h.home, ".local", "share", "pdmux", "ai-cli-spec")
	t.Setenv("PATH", toolsOnly(t))
	h.keeper()
	t.Cleanup(func() { h.stop() })
	return h
}

// toolsOnly is a folder with nothing but the commands the scripts of these tests use. The
// keeper takes a CLI on PATH for a person's own, so no folder of the machine's may be on it.
func toolsOnly(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	// Not looked up on PATH: a second host of one test has replaced it. Without touch, the
	// spec of a home with signs of the shell in its name could not fail.
	for _, name := range []string{"sleep", "mkdir", "touch"} {
		at := filepath.Join("/usr/bin", name)
		if _, err := os.Stat(at); err != nil {
			at = filepath.Join("/bin", name)
		}
		if _, err := os.Stat(at); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(at, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// underHome is what the keeper of a spec host looks in besides PATH: of the folders an agent
// looks in, those below the home. The others are the machine's.
func underHome(home string) []string {
	return slices.DeleteFunc(sys.PersonalBinDirs(home), func(dir string) bool {
		return !strings.HasPrefix(dir, home+string(filepath.Separator))
	})
}

// keeper is the agent started again: nothing in memory, the disk as it is. start runs it.
func (h *host) keeper() {
	h.stop()
	h.k = New(Options{
		Dir: h.dir, Home: h.home, Client: clientTo(h.vendor.Listener.Addr().String()),
		Changed: func() { h.mu.Lock(); h.changed++; h.mu.Unlock() },
		Send: func(state protocol.AgentAiCliState) bool {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.said = append(h.said, state)
			return true
		},
	})
	h.k.personal = underHome
}

func (h *host) start() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	k := h.k
	go func() { defer close(done); k.Run(ctx) }()
	h.end = func() { cancel(); <-done }
}

func (h *host) stop() {
	if h.end != nil {
		h.end()
		h.end = nil
	}
}

// program is Claude Code in one version, as the server would send it, and what the vendor has.
func (h *host) program(version string) protocol.AgentAiCli {
	content := cli(version)
	platform := thisMachine().platforms()[0]
	path := "/claude-code-releases/" + version + "/" + platform + "/claude"
	h.vendor.has(path, body(content))
	one, size := "1", int64(len(content))
	return protocol.AgentAiCli{
		ProgramID: "claude", Version: version, Revision: revisionOf(version), Command: "claude", Unpack: "none", Entry: "claude",
		Launcher: protocol.AiCliLauncher{Args: []string{}, Env: []protocol.AiCliVariable{{Name: "DISABLE_UPDATES", Value: &one}}},
		Files:    []protocol.AgentAiCliFile{{Platform: platform, URL: "https://downloads.claude.ai" + path, Digest: digestOf(content), Size: size, UnpackedSize: size}},
	}
}

func revisionOf(version string) string {
	sum := sha256.Sum256([]byte(version))
	return fmt.Sprintf("%x-0000-4000-8000-000000000000", sum[:4])
}

// packed is another CLI, from an archive.
func (h *host) packed(id, version, entry string, archive []byte) protocol.AgentAiCli {
	platform := thisMachine().platforms()[0]
	address := table[id].address(version, platform)
	h.vendor.has(pathOf(address), body(archive))
	return protocol.AgentAiCli{
		ProgramID: id, Version: version, Revision: revisionOf(id + version), Command: table[id].command, Unpack: "tar.gz", Entry: entry,
		Launcher: protocol.AiCliLauncher{Args: slices.Clone(table[id].args), Env: []protocol.AiCliVariable{}},
		Files:    []protocol.AgentAiCliFile{{Platform: platform, URL: address, Digest: digestOf(archive), Size: int64(len(archive)), UnpackedSize: 1 << 20}},
	}
}

// pathOf is where the vendor has the file of an address.
func pathOf(address string) string {
	at, err := url.Parse(address)
	if err != nil {
		panic(err)
	}
	return at.Path
}

func archiveOf(t *testing.T, entries ...tar.Header) []byte {
	t.Helper()
	var out bytes.Buffer
	zipped := gzip.NewWriter(&out)
	packed := tar.NewWriter(zipped)
	for _, header := range entries {
		// The text of a file is given as its Linkname.
		text := header.Linkname
		if header.Typeflag == tar.TypeReg {
			header.Size, header.Linkname = int64(len(text)), ""
		}
		if err := packed.WriteHeader(&header); err != nil {
			t.Fatal(err)
		}
		if header.Typeflag == tar.TypeReg {
			_, _ = io.WriteString(packed, text)
		}
	}
	if err := packed.Close(); err != nil {
		t.Fatal(err)
	}
	_ = zipped.Close()
	return out.Bytes()
}

func (h *host) list(items ...protocol.AgentAiCli) protocol.AgentAiClis {
	h.lists++
	return protocol.AgentAiClis{SyncID: specID(h.lists), Items: items}
}

func held(item protocol.AgentAiCli) protocol.AgentAiCli {
	hold := true
	item.Hold = &hold
	return item
}

// give sends a list and waits until the answer to it is want, "id state version code inUse" for
// each CLI, "-" for what is not said.
func (h *host) give(want string, items ...protocol.AgentAiCli) {
	h.Helper()
	list := h.list(items...)
	h.k.Receive(list)
	h.wants(list.SyncID, want)
}

func (h *host) wants(sync, want string) {
	h.Helper()
	got := ""
	for until := time.Now().Add(30 * time.Second); time.Now().Before(until); time.Sleep(5 * time.Millisecond) {
		h.mu.Lock()
		if n := len(h.said); n > 0 && h.said[n-1].SyncID == sync {
			got = textOf(h.said[n-1])
		}
		h.mu.Unlock()
		if got == want {
			return
		}
	}
	h.Fatalf("the host says %q instead of %q", got, want)
}

func textOf(state protocol.AgentAiCliState) string {
	var all []string
	for _, item := range state.Items {
		words := []string{item.ProgramID, item.State, "-", "-", "-"}
		if item.Version != nil {
			words[2] = *item.Version
		}
		if item.Code != nil {
			words[3] = *item.Code
		}
		if item.InUse != nil {
			words[4] = fmt.Sprint(*item.InUse)
		}
		all = append(all, strings.Join(words, " "))
	}
	return strings.Join(all, ", ")
}

// answers is every answer to one list, in order.
func (h *host) answers(sync string) (all []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, state := range h.said {
		if state.SyncID == sync {
			all = append(all, textOf(state))
		}
	}
	return all
}

// files is everything below a folder, with what a link leads to.
func filesIn(t *testing.T, dir string) (all []string) {
	t.Helper()
	_ = filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && path != dir {
			name, _ := filepath.Rel(dir, path)
			if entry.Type()&fs.ModeSymlink != 0 {
				to, _ := os.Readlink(path)
				name += " -> " + to
			}
			all = append(all, name)
		}
		return nil
	})
	return all
}

// run starts the launcher and gives what it prints.
func (h *host) run(command string, args ...string) string {
	h.Helper()
	path := h.k.Launcher(command)
	if path == "" {
		return "no launcher"
	}
	out, err := exec.Command(path, args...).CombinedOutput()
	if err != nil {
		return fmt.Sprintf("%s%v", out, err)
	}
	return strings.TrimSpace(string(out))
}

// session starts the CLI and keeps it running; what it returns ends it.
func (h *host) session() func() {
	h.Helper()
	child := exec.Command(h.k.Launcher("claude"), "stay")
	out, err := child.StdoutPipe()
	if err != nil {
		h.Fatal(err)
	}
	if err := child.Start(); err != nil {
		h.Fatal(err)
	}
	up := make([]byte, 3)
	if _, err := io.ReadFull(out, up); err != nil {
		h.Fatal(err)
	}
	var once sync.Once
	end := func() { once.Do(func() { _ = child.Process.Kill(); _ = child.Wait() }) }
	h.Cleanup(end)
	return end
}
