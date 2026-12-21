package collect

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// fakeTmux puts a `tmux` on PATH that behaves the way one branch of the real one
// does. The alternative — asserting against whatever tmux the machine running
// the suite happens to have — makes "no server running" untestable on a host
// where a server IS running, and untestable at all on a host with no tmux.
// fakeTimeoutMs bounds a run of the fake tmux. These tests read what tmux
// printed, not how long it took: macOS checks a freshly written executable the
// first time it runs, and under a parallel preflight that alone passed the 2s
// these tests used, so the read timed out and came back empty.
const fakeTimeoutMs = 30_000

func fakeTmux(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "tmux")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o700); err != nil {
		t.Fatalf("writing fake tmux: %v", err)
	}
	t.Setenv("PATH", dir)
}

func TestSessions(t *testing.T) {
	t.Run("[TC-PDAGENT-013] parses name|attached|windows lines", func(t *testing.T) {
		got := parseSessions("main|1|3\nbuild|0|1\n")
		if len(got) != 2 {
			t.Fatalf("parsed %d sessions, want 2", len(got))
		}
		if got[0].Name != "main" || got[0].Attached != 1 || got[0].Windows != 3 {
			t.Fatalf("first session = %+v", got[0])
		}
		if got[1].Name != "build" || got[1].Attached != 0 || got[1].Windows != 1 {
			t.Fatalf("second session = %+v", got[1])
		}
	})

	t.Run("[TC-PDAGENT-013] defaults unparsable counts to zero", func(t *testing.T) {
		got := parseSessions("odd|x|\n")
		if len(got) != 1 || got[0].Name != "odd" || got[0].Attached != 0 || got[0].Windows != 0 {
			t.Fatalf("parsed %+v, want one session with zero counts", got)
		}
	})

	t.Run("[TC-PDAGENT-013] drops a nameless row and clips an absurd name", func(t *testing.T) {
		// Both are contract limits (name is 1..128 chars): a row that fails them
		// would fail the entire heartbeat, so it costs itself instead.
		long := strings.Repeat("s", 300)
		got := parseSessions("|1|1\n" + long + "|1|1\n")
		if len(got) != 1 {
			t.Fatalf("parsed %d sessions, want the nameless one dropped", len(got))
		}
		if len([]rune(got[0].Name)) != sessionNameMax {
			t.Fatalf("name length = %d, want %d", len([]rune(got[0].Name)), sessionNameMax)
		}
	})

	t.Run("[TC-PDAGENT-013] returns an empty list when tmux is missing", func(t *testing.T) {
		// ⚠ CLEARING PATH IS NOT ENOUGH. The lookup also searches per-user and
		// system install prefixes, so on a machine that really has tmux this found
		// it and the subtest passed while proving the opposite of its name.
		previous := resolveMux
		resolveMux = func() string { return "pdmux-no-such-multiplexer" }
		t.Cleanup(func() { resolveMux = previous })
		t.Setenv("PATH", "/nonexistent")
		reading := ReadSessions(t.Context(), 2_000)
		if reading.Present {
			t.Fatal("present = true with no tmux on PATH")
		}
		if reading.Sessions == nil || len(reading.Sessions) != 0 {
			t.Fatalf("sessions = %v, want an empty (non-nil) list", reading.Sessions)
		}
		// A host without a multiplexer produces [] and never an error.
		if got := Sessions(t.Context(), 2_000); len(got) != 0 {
			t.Fatalf("sessions = %v", got)
		}
	})

	t.Run("[TC-PDAGENT-013] distinguishes \"no multiplexer\" from \"no sessions\"", func(t *testing.T) {
		// Installed, but nothing running under it: tmux exits 1 and says so. That
		// is the ordinary state of a fresh host and must not raise `mux.missing`.
		fakeTmux(t, `echo "no server running on /tmp/tmux-0/default" >&2; exit 1`)
		reading := ReadSessions(t.Context(), fakeTimeoutMs)
		if !reading.Present {
			t.Fatal("present = false for an installed tmux with no server")
		}
		if len(reading.Sessions) != 0 {
			t.Fatalf("sessions = %v, want none", reading.Sessions)
		}
	})

	t.Run("[TC-PDAGENT-013] lists what tmux prints", func(t *testing.T) {
		fakeTmux(t, `printf 'main|1|3\nbuild|0|1\n'`)
		reading := ReadSessions(t.Context(), fakeTimeoutMs)
		if !reading.Present || len(reading.Sessions) != 2 {
			t.Fatalf("reading = %+v", reading)
		}
		if reading.Sessions[0].Name != "main" || reading.Sessions[1].Windows != 1 {
			t.Fatalf("sessions = %+v", reading.Sessions)
		}
	})
}

func TestStableSessionID(t *testing.T) {
	t.Run("[TC-PDUI-237] tmux identities survive renames and reject malformed IDs", func(t *testing.T) {
		rows := parseSessions("old|0|1|$12\nunsafe|0|1|$1;kill-server\n")
		if len(rows) != 2 || rows[0].TmuxID == nil || *rows[0].TmuxID != "$12" || rows[1].TmuxID != nil {
			t.Fatalf("invalid IDs: %+v", rows)
		}
	})
}

func TestTmuxServer(t *testing.T) {
	t.Run("[TC-PDAGENT-162] reads which tmux server listed the sessions", func(t *testing.T) {
		if !strings.HasSuffix(SessionFormat, "|#{pid}:#{start_time}") {
			t.Fatalf("SessionFormat = %q: it must ask the server for its pid and start time", SessionFormat)
		}
		fakeTmux(t, `printf 'a|b|0|1|$0||4242:1797218304\nmain|1|2|$1|0!|4242:1797218304\n'`)
		reading := ReadSessions(t.Context(), fakeTimeoutMs)
		if reading.TmuxServer != "4242:1797218304" {
			t.Fatalf("server = %q, want 4242:1797218304 (a `|` in a name must not move the field)", reading.TmuxServer)
		}
		if got := parseServer("main|1|2|$1|\n"); got != "" {
			t.Fatalf("server = %q for a tmux that does not name itself, want empty", got)
		}
		if got := parseServer("main|1|2|$1||4242:x;kill\n"); got != "" {
			t.Fatalf("server = %q for a malformed field, want empty", got)
		}
	})

	t.Run("[TC-PDAGENT-162] a new tmux server reuses $0 and reads as another server", func(t *testing.T) {
		tmux, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("no tmux on this machine")
		}
		// A private server: `TMUX` would win over TMUX_TMPDIR and reach the
		// server this test runs in (live-stack.md), so it is cleared.
		// Short: a socket path past about 100 bytes is cut, and t.TempDir's is long.
		dir, err := os.MkdirTemp("", "pdtmux")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		t.Setenv("TMUX", "")
		t.Setenv("TMUX_TMPDIR", dir)
		socket := filepath.Join(dir, fmt.Sprintf("tmux-%d", os.Getuid()), "default")
		if err := os.Mkdir(filepath.Dir(socket), 0o700); err != nil {
			t.Fatal(err)
		}
		run := func(args ...string) {
			t.Helper()
			if out, err := exec.Command(tmux, append([]string{"-S", socket, "-f", "/dev/null"}, args...)...).CombinedOutput(); err != nil {
				t.Fatalf("tmux %v: %v %s", args, err, out)
			}
		}
		t.Cleanup(func() { _ = exec.Command(tmux, "-S", socket, "kill-server").Run() })
		previous := resolveMux
		resolveMux = func() string { return tmux }
		t.Cleanup(func() { resolveMux = previous })

		run("new-session", "-d", "-s", "alpha")
		first := ReadSessions(t.Context(), fakeTimeoutMs)
		run("kill-server")
		// kill-server returns before the server is gone, and a session started at
		// once can reach the dying one ("server exited unexpectedly").
		for wait := 0; wait < 100; wait++ {
			out, err := exec.Command(tmux, "-S", socket, "list-sessions").CombinedOutput()
			if err != nil && sys.NoTmuxServer(sys.Result{Code: 1, Stderr: string(out)}) {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		// The server's start time is in whole seconds; its pid differs anyway.
		run("new-session", "-d", "-s", "bravo")
		second := ReadSessions(t.Context(), fakeTimeoutMs)
		if len(first.Sessions) != 1 || len(second.Sessions) != 1 || *first.Sessions[0].TmuxID != "$0" || *second.Sessions[0].TmuxID != "$0" {
			t.Fatalf("sessions = %+v then %+v, want one $0 each", first.Sessions, second.Sessions)
		}
		if first.TmuxServer == "" || second.TmuxServer == "" || first.TmuxServer == second.TmuxServer {
			t.Fatalf("servers = %q then %q, want two different named servers", first.TmuxServer, second.TmuxServer)
		}
	})
}

func TestTmuxSessionCreated(t *testing.T) {
	created := func(rows []protocol.MuxSession) []int64 {
		var out []int64
		for _, row := range rows {
			if row.CreatedAt == nil {
				out = append(out, 0)
			} else {
				out = append(out, *row.CreatedAt)
			}
		}
		return out
	}

	t.Run("[TC-PDAUTO-545] a tmux session says when it was created, and one whose tmux does not say has no time", func(t *testing.T) {
		rows := parseSessions("main|1|2|$1|0!|1797218304|4242:1797218300\nold|0|1|$2|||4242:1797218300\nodd|0|1|$3||now|4242:1797218300\nzero|0|1|$4||0|4242:1797218300\n")
		if got := created(rows); !slices.Equal(got, []int64{1797218304, 0, 0, 0}) {
			t.Fatalf("created = %v", got)
		}
	})

	t.Run("[TC-PDAUTO-545] a separator in a name moves no other field", func(t *testing.T) {
		text := "a|b|9||0|1|$5|0!|1797218304|4242:1797218300\n"
		rows := parseSessions(text)
		if len(rows) != 1 || rows[0].Name != "a|b|9|" || rows[0].TmuxID == nil || *rows[0].TmuxID != "$5" || rows[0].Windows != 1 || created(rows)[0] != 1797218304 {
			t.Fatalf("session = %+v", rows)
		}
		if bells := parseBells(text); len(bells["$5"]) != 1 {
			t.Fatalf("bells = %v", bells)
		}
	})

	t.Run("[TC-PDAUTO-545] real tmux: a session with a separator in its name has its time, and the same id on the next server another", func(t *testing.T) {
		tmux, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("no tmux on this machine")
		}
		dir, err := os.MkdirTemp("/tmp", "pdtmux")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		t.Setenv("TMUX", "")
		wrapper := filepath.Join(dir, "tmux")
		previous := resolveMux
		t.Cleanup(func() { resolveMux = previous })
		resolveMux = func() string { return wrapper }
		read := func(socket string) protocol.MuxSession {
			t.Helper()
			socket = filepath.Join(dir, socket)
			if err := os.WriteFile(wrapper, []byte(fmt.Sprintf("#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", tmux, socket)), 0o755); err != nil {
				t.Fatal(err)
			}
			if out, err := exec.Command(wrapper, "new-session", "-d", "-s", "a|b").CombinedOutput(); err != nil {
				t.Fatalf("tmux: %v %s", err, out)
			}
			t.Cleanup(func() { _ = exec.Command(tmux, "-S", socket, "kill-server").Run() })
			reading := ReadSessions(t.Context(), fakeTimeoutMs)
			if len(reading.Sessions) != 1 {
				t.Fatalf("reading = %+v", reading)
			}
			return reading.Sessions[0]
		}
		before := time.Now().Unix()
		first := read("one")
		time.Sleep(1100 * time.Millisecond)
		second := read("two")
		if first.Name != "a|b" || first.CreatedAt == nil || *first.CreatedAt < before || *first.CreatedAt > time.Now().Unix() {
			t.Fatalf("first = %+v", first)
		}
		if *first.TmuxID != *second.TmuxID || second.CreatedAt == nil || *second.CreatedAt == *first.CreatedAt {
			t.Fatalf("%s created %d, then %s created %v: want one id and two times", *first.TmuxID, *first.CreatedAt, *second.TmuxID, second.CreatedAt)
		}
	})
}

func TestTmuxListFailure(t *testing.T) {
	cases := []struct {
		name, script string
		unknown      bool
	}{
		{"no server on the socket", `echo "no server running on /tmp/tmux-1000/default" >&2; exit 1`, false},
		{"no socket", `echo "error connecting to /tmp/tmux-1000/default (No such file or directory)" >&2; exit 1`, false},
		{"a socket that refuses this user", `echo "error connecting to /tmp/tmux-1000/default (Permission denied)" >&2; exit 1`, true},
		{"a server that does not answer", `sleep 5`, true},
		{"a server that broke off", `echo "server exited unexpectedly" >&2; exit 1`, true},
	}
	for _, c := range cases {
		t.Run("[TC-PDAGENT-166] "+c.name, func(t *testing.T) {
			fakeTmux(t, c.script)
			previous := resolveMux
			resolveMux = func() string { return "tmux" }
			t.Cleanup(func() { resolveMux = previous })
			reading := ReadSessions(t.Context(), 300)
			if reading.TmuxUnknown != c.unknown || len(reading.Sessions) != 0 || !reading.Present {
				t.Fatalf("unknown = %v (%q), want %v: a failed list read as no sessions ends every tmux permission", reading.TmuxUnknown, reading.TmuxError, c.unknown)
			}
		})
	}
}
