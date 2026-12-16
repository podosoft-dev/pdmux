//go:build unix

package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// autoHost is one account in a folder of the test's own, with an agent on it. Nothing here
// looks at the real home, the real /etc or the real cache.
type autoHost struct {
	t    *testing.T
	home string
	// claude and opencode are the programs' folders, binary the agent's file.
	claude, opencode, binary string
	// managed is where an administrator's settings would be.
	managed string
}

const ownSettings = "{\n  \"theme\": \"dark\",\n  \"hooks\": {\n    \"Stop\": [ { \"hooks\": [ { \"type\": \"command\", \"command\": \"notify && beep\" } ] } ]\n  }\n}\n"

func newAutoHost(t *testing.T) *autoHost {
	t.Helper()
	home := t.TempDir()
	h := &autoHost{t: t, home: home, claude: filepath.Join(home, ".claude"), opencode: filepath.Join(home, ".config", "opencode"),
		binary: filepath.Join(home, "opt", "pdmux-agent"), managed: filepath.Join(home, "managed")}
	h.program(h.binary)
	writeFileAt(t, filepath.Join(h.claude, "settings.json"), ownSettings, 0o640)
	writeFileAt(t, filepath.Join(h.claude, "skills", "mine", "SKILL.md"), "mine\n", 0o644)
	writeFileAt(t, filepath.Join(h.opencode, "opencode.json"), "{}\n", 0o644)
	writeFileAt(t, filepath.Join(home, ".codex", "config.toml"), "model = \"x\"\n", 0o644)
	writeFileAt(t, h.config(), "{}\n", 0o600)
	return h
}

func (h *autoHost) config() string { return filepath.Join(h.home, ".config", "pdmux", "agent.json") }

// program is an agent file that writes down how it was called.
func (h *autoHost) program(path string) {
	writeFileAt(h.t, path, "#!/bin/sh\necho \"$0 $*\" >> '"+filepath.Join(h.home, "called")+"'\n", 0o755)
}

// agent is an agent of this account as it starts: nothing remembered but what is on disk.
func (h *autoHost) agent() *HookReporter {
	return &HookReporter{Executable: h.binary, Home: h.home, Getenv: func(string) string { return "" }, ConfigPath: h.config(),
		Version: "9.9.9", Managed: []string{h.managed}, HookDir: filepath.Join(h.home, ".cache", "hooks")}
}

func programsAt(versions map[string]string) *protocol.AiPrograms {
	found := protocol.NewAiPrograms()
	for _, id := range hookProviders {
		if version, ok := versions[id]; ok {
			program := protocol.AiProgram{ID: id}
			if version != "" {
				program.Version = &version
			}
			found.Programs = append(found.Programs, program)
		}
	}
	return &found
}

func claudeAt(version string) *protocol.AiPrograms {
	return programsAt(map[string]string{"claude": version})
}

// run is one look of a newly started agent, and what it reports of provider.
func (h *autoHost) run(agent *HookReporter, programs *protocol.AiPrograms, refused bool, provider string) protocol.HookProgram {
	h.t.Helper()
	agent.Install(h.t.Context(), programs, refused)
	return programOf(h.t, agent.Look(h.t.Context(), programs), provider)
}

func (h *autoHost) folder() string { return filepath.Join(h.claude, "skills", hookFolderName) }

func (h *autoHost) events() []string {
	events, _ := readFolderHooks(h.folder())
	return events
}

func (h *autoHost) wantReason(program protocol.HookProgram, want string) {
	h.t.Helper()
	got := ""
	if program.Reason != nil {
		got = *program.Reason
	}
	if got != want {
		h.t.Fatalf("reason %q, want %q (state %s)", got, want, program.State)
	}
}

func (h *autoHost) wantNothing(before string) {
	h.t.Helper()
	if after := treeOf(h.t, h.home); after != before {
		h.t.Fatalf("something was written:\n%s\n--- now\n%s", before, after)
	}
}

// theirs is everything in Claude's folder that is the person's, byte by byte.
func (h *autoHost) theirs() string {
	var lines []string
	for _, line := range strings.Split(treeOf(h.t, h.claude), "\n") {
		path, _, _ := strings.Cut(line, " ")
		if path != h.claude && path != filepath.Join(h.claude, "skills") && !strings.HasPrefix(path, h.folder()) {
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}

func TestHooksAutoInstall(t *testing.T) {
	t.Run("[TC-PDAGENT-408] a host nobody switched off gets Claude Code's hooks in the agent's own folder, and no byte of the person's files changes", func(t *testing.T) {
		h := newAutoHost(t)
		before := h.theirs()
		program := h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		h.wantReason(program, "")
		if program.State != HookInstalled || *program.Found != 11 || program.By == nil || *program.By != "agent" || program.At == nil || time.Now().Unix()-*program.At > 60 {
			t.Fatalf("%+v", program)
		}
		if after := h.theirs(); after != before {
			t.Fatalf("the person's files changed:\n%s\n---\n%s", before, after)
		}
		for path, mode := range map[string]os.FileMode{"": 0o700, folderPlugin: 0o600, folderHooks: 0o600, folderIgnore: 0o600, folderMarkerName: 0o600} {
			if info, err := os.Stat(filepath.Join(h.folder(), path)); err != nil || info.Mode().Perm() != mode {
				t.Fatalf("%s: %v %v", path, info, err)
			}
		}
		var plugin struct{ Name string }
		if err := json.Unmarshal([]byte(readText(t, filepath.Join(h.folder(), folderPlugin))), &plugin); err != nil || plugin.Name != hookFolderName {
			t.Fatalf("plugin.json: %v %+v", err, plugin)
		}
		// What a CLI would run: the command as it is in the file, under sh.
		command := folderCommand(t, h.folder(), "Stop")
		if out, err := exec.Command("/bin/sh", "-c", command).CombinedOutput(); err != nil || len(out) != 0 {
			t.Fatalf("%s: %v %s", command, err, out)
		}
		if got := readText(t, filepath.Join(h.home, "called")); got != h.binary+" hook claude\n" {
			t.Fatalf("called %q", got)
		}
	})

	t.Run("[TC-PDAGENT-409] an agent that starts on a host without hooks installs them; started again it writes nothing; older content is brought up to date", func(t *testing.T) {
		h := newAutoHost(t)
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		before := treeOf(t, h.home)
		for range 3 {
			h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), "")
		}
		h.wantNothing(before)

		// As an earlier agent would have left it: other text, its sums, a lower number.
		h.age(0, "older text\n")
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		if folder, _ := readClaudeFolder(h.folder()); folder.edited || folder.marker.Content != hookContent || readText(t, filepath.Join(h.folder(), folderIgnore)) != "*\n" {
			t.Fatalf("not brought up to date: %+v", folder)
		}
	})

	t.Run("[TC-PDAGENT-410] a report made before the first pass says that it is to come, and no longer once it ran", func(t *testing.T) {
		h := newAutoHost(t)
		agent, programs := h.agent(), programsAt(map[string]string{"claude": "2.1.348", "opencode": "1.18.28", "codex": "0.150.0"})
		early := agent.Look(t.Context(), programs)
		h.wantReason(programOf(t, early, "claude"), reasonPending)
		h.wantReason(programOf(t, early, "opencode"), reasonPending)
		// Codex's hooks are a person's to install: nothing is to come there.
		h.wantReason(programOf(t, early, "codex"), "")
		h.wantReason(h.run(agent, programs, false, "claude"), "")
		h.wantReason(programOf(t, agent.Look(t.Context(), programs), "opencode"), reasonOldCLI)
		// Started again with the hooks in place: there is nothing left to wait for.
		h.wantReason(programOf(t, h.agent().Look(t.Context(), programs), "claude"), "")
	})

	t.Run("[TC-PDAGENT-410] it waits for Claude Code, and the events follow its version", func(t *testing.T) {
		h := newAutoHost(t)
		before := treeOf(t, h.home)
		h.run(h.agent(), nil, false, "claude")
		h.run(h.agent(), programsAt(nil), false, "claude")
		// Nothing is wrong: the report says that it will happen, not that it was refused.
		h.wantReason(h.run(h.agent(), claudeAt(""), false, "claude"), reasonPending)
		h.wantReason(h.run(h.agent(), claudeAt("2.1.156"), false, "claude"), reasonOldCLI)
		h.wantNothing(before)
		for _, step := range []struct {
			version   string
			interrupt bool
		}{{"2.1.157", false}, {"2.1.334", false}, {"2.1.335", true}, {"2.1.200", false}} {
			program := h.run(h.agent(), claudeAt(step.version), false, "claude")
			if got := slices.Contains(h.events(), "Interrupt"); got != step.interrupt || program.State != HookInstalled {
				t.Fatalf("%s: Interrupt %v, %+v", step.version, got, program)
			}
		}
		// Claude Code never ran for this account: its folder is not the agent's to make.
		bare := newAutoHost(t)
		if err := os.RemoveAll(bare.claude); err != nil {
			t.Fatal(err)
		}
		before = treeOf(t, bare.home)
		bare.run(bare.agent(), claudeAt("2.1.348"), false, "claude")
		bare.wantNothing(before)
	})

	t.Run("[TC-PDAGENT-411] with hooks a person installed, only the missing events go in the folder, and none is in both places", func(t *testing.T) {
		h := newAutoHost(t)
		settings := filepath.Join(h.claude, "settings.json")
		writeFileAt(t, settings, entriesFor(h.binary, hookEvents["claude"]...), 0o600)
		before := h.theirs()
		program := h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		if got := h.events(); !slices.Equal(got, []string{"Interrupt", "PostToolUseFailure", "StopFailure"}) {
			t.Fatalf("in the folder: %v", got)
		}
		if program.State != HookInstalled || *program.By != "both" || h.theirs() != before {
			t.Fatalf("%+v", program)
		}
		// The person's file now has them all: the folder goes, or each would run twice.
		all, _ := installableEvents("claude", "2.1.348")
		writeFileAt(t, settings, entriesFor(h.binary, all...), 0o600)
		program = h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		if _, err := os.Lstat(h.folder()); !os.IsNotExist(err) || program.State != HookInstalled || *program.By != "person" {
			t.Fatalf("%v %+v", err, program)
		}
		h.wantReason(program, "")

		// Another agent's file counts while it is here; entries that call nothing do not.
		h = newAutoHost(t)
		other := filepath.Join(h.home, "other", "pdmux-agent")
		h.program(other)
		settings = filepath.Join(h.claude, "settings.json")
		writeFileAt(t, settings, entriesFor(other, "Stop"), 0o600)
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		if got := h.events(); len(got) != 10 || slices.Contains(got, "Stop") {
			t.Fatalf("with a live one: %v", got)
		}
		h = newAutoHost(t)
		writeFileAt(t, filepath.Join(h.claude, "settings.json"), entriesFor("/gone/pdmux-agent", "Stop"), 0o600)
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		if got := h.events(); len(got) != 11 {
			t.Fatalf("with a dead one: %v", got)
		}
	})

	everything := programsAt(map[string]string{"claude": "2.1.348", "codex": "0.178.0", "opencode": "1.19.6"})

	t.Run("[TC-PDAGENT-412] switched off before the first install, by the host or the account, not one file appears", func(t *testing.T) {
		h := newAutoHost(t)
		before := treeOf(t, h.home)
		agent := h.agent()
		agent.Off = true
		for _, provider := range hookProviders {
			h.wantReason(h.run(agent, everything, false, provider), reasonOffHost)
		}
		h.wantNothing(before)

		// The account's switch, as the release note has people write it.
		for _, text := range []string{`{"mode":"off"}`, `{"mode":"no"}`} {
			h = newAutoHost(t)
			writeFileAt(t, hookLedgerPath(h.home), text+"\n", 0o644)
			before = treeOf(t, h.home)
			for _, provider := range hookProviders {
				h.wantReason(h.run(h.agent(), everything, false, provider), reasonOffAccount)
			}
			h.wantNothing(before)
		}
		// One that cannot be read may say "off".
		writeFileAt(t, hookLedgerPath(h.home), "{mode: off}\n", 0o644)
		before = treeOf(t, h.home)
		h.wantReason(h.run(h.agent(), everything, false, "claude"), reasonFailed)
		h.wantNothing(before)
	})

	t.Run("[TC-PDAGENT-413] the organization's switch does not overrule the host's; switched off, the agent's folder goes, and comes back when it is on again", func(t *testing.T) {
		h := newAutoHost(t)
		off := h.agent()
		off.Off = true
		before := treeOf(t, h.home)
		for _, refused := range []bool{false, true} {
			h.wantReason(h.run(off, everything, refused, "claude"), reasonOffHost)
		}
		h.wantNothing(before)

		theirs := h.theirs()
		h.run(h.agent(), everything, false, "claude")
		plugin := filepath.Join(h.opencode, "plugins", "pdmux-activity.js")
		if _, err := os.Stat(plugin); err != nil {
			t.Fatal(err)
		}
		program := h.run(h.agent(), everything, true, "claude")
		h.wantReason(program, reasonOffOrg)
		for _, gone := range []string{h.folder(), filepath.Dir(plugin)} {
			if _, err := os.Lstat(gone); !os.IsNotExist(err) {
				t.Fatalf("%s is still there", gone)
			}
		}
		if program.State != HookAbsent || h.theirs() != theirs {
			t.Fatalf("%+v", program)
		}
		h.wantReason(h.run(h.agent(), everything, false, "claude"), "")
		if len(h.events()) != 11 {
			t.Fatal("not put back when it was switched on again")
		}
	})

	t.Run("[TC-PDAGENT-482] hooks a person installed stay when the organization switches automatic install off, and go when the account does", func(t *testing.T) {
		for _, provider := range []string{"claude", "opencode"} {
			h := newAutoHost(t)
			runHooksFor(t, h.home, h.binary, "2.1.348", "install", "--provider", provider)
			target := hookTarget(provider, map[string]string{"claude": h.claude, "opencode": h.opencode}[provider])
			before := treeOf(t, target)
			// Twice: each agent takes hooks out once, so a second look must not either.
			for range 2 {
				program := h.run(h.agent(), everything, true, provider)
				h.wantReason(program, reasonOffOrg)
				if program.State != HookInstalled || program.By == nil || *program.By != "person" {
					t.Fatalf("%s: %+v", provider, program)
				}
				if after := treeOf(t, target); after != before {
					t.Fatalf("%s:\n%s\n--- now\n%s", provider, before, after)
				}
			}
			writeFileAt(t, hookLedgerPath(h.home), strings.Replace(readText(t, hookLedgerPath(h.home)), "{", `{"mode":"off",`, 1), 0o600)
			h.wantReason(h.run(h.agent(), everything, true, provider), reasonOffAccount)
			if _, err := os.Lstat(target); !os.IsNotExist(err) {
				t.Fatalf("%s: the account switched them off and they stayed", provider)
			}
		}
	})

	t.Run("[TC-PDAGENT-482] hooks uninstalled while the agent is about to install them are not installed", func(t *testing.T) {
		h := newAutoHost(t)
		agent := h.agent()
		// The agent asks for the folder's place after it read the switch and before it has
		// the lock: the moment `hooks uninstall` runs here.
		agent.Getenv = func(string) string {
			agent.Getenv = func(string) string { return "" }
			runHooksFor(t, h.home, h.binary, "2.1.348", "uninstall")
			return ""
		}
		before := treeOf(t, h.claude)
		agent.Install(t.Context(), claudeAt("2.1.348"), false)
		if ledger, err := readLedger(h.home); err != nil || !ledger.off("claude") {
			t.Fatalf("the account's switch is not off: %v %+v", err, ledger)
		}
		if after := treeOf(t, h.claude); after != before {
			t.Fatalf("installed all the same:\n%s\n--- now\n%s", before, after)
		}
		h.wantReason(programOf(t, agent.Look(t.Context(), claudeAt("2.1.348")), "claude"), reasonOffAccount)
	})

	t.Run("[TC-PDAGENT-415] what a person took out or switched off stays so, across restarts and updates", func(t *testing.T) {
		for name, take := range map[string]func(h *autoHost){
			"deleted the folder": func(h *autoHost) { _ = os.RemoveAll(h.folder()) },
			"moved it away":      func(h *autoHost) { _ = os.Rename(h.folder(), filepath.Join(h.home, "kept")) },
		} {
			h := newAutoHost(t)
			h.run(h.agent(), claudeAt("2.1.334"), false, "claude")
			take(h)
			h.wantReason(h.run(h.agent(), claudeAt("2.1.334"), false, "claude"), reasonRemoved)
			before := treeOf(t, h.home)
			for _, version := range []string{"2.1.334", "2.1.348", "2.2.0"} {
				h.wantReason(h.run(h.agent(), claudeAt(version), false, "claude"), reasonRemoved)
			}
			h.wantNothing(before)
			if _, err := os.Lstat(h.folder()); !os.IsNotExist(err) {
				t.Fatalf("%s: it came back", name)
			}
		}

		h := newAutoHost(t)
		h.run(h.agent(), claudeAt("2.1.334"), false, "claude")
		writeFileAt(t, filepath.Join(h.claude, "settings.json"), `{"enabledPlugins": {"pdmux-agent@skills-dir": false}}`, 0o600)
		before := treeOf(t, h.home)
		program := h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		h.wantReason(program, reasonDisabled)
		h.wantNothing(before)
		if program.State != HookAbsent {
			t.Fatalf("switched off in Claude and still %s", program.State)
		}

		// Their own entries, taken out of settings.json and nothing else with them.
		h = newAutoHost(t)
		settings := filepath.Join(h.claude, "settings.json")
		writeFileAt(t, settings, entriesFor(h.binary, hookEvents["claude"]...), 0o600)
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		writeFileAt(t, settings, `{"theme": "dark"}`, 0o600)
		h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), reasonRemoved)
		if _, err := os.Lstat(h.folder()); !os.IsNotExist(err) {
			t.Fatal("the other half of the hooks stayed")
		}
		before = treeOf(t, h.home)
		h.wantReason(h.run(h.agent(), claudeAt("2.2.0"), false, "claude"), reasonRemoved)
		h.wantNothing(before)
	})

	t.Run("[TC-PDAGENT-416] a tool that replaces the whole skills folder gets the hooks put back once, not twice", func(t *testing.T) {
		h := newAutoHost(t)
		sweep := func() {
			// The new one is made while the old one is there, so it is another folder for certain.
			fresh := filepath.Join(h.claude, "skills.new")
			writeFileAt(t, filepath.Join(fresh, "mine", "SKILL.md"), "mine\n", 0o644)
			_ = os.RemoveAll(filepath.Join(h.claude, "skills"))
			if err := os.Rename(fresh, filepath.Join(h.claude, "skills")); err != nil {
				t.Fatal(err)
			}
		}
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		sweep()
		h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), "")
		if len(h.events()) != 11 {
			t.Fatal("not put back the first time")
		}
		sweep()
		h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), reasonRemoved)
		before := treeOf(t, h.home)
		h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), reasonRemoved)
		h.wantNothing(before)
	})

	t.Run("[TC-PDAGENT-417] a folder a person changed is neither overwritten nor deleted, and the report says so", func(t *testing.T) {
		for name, change := range map[string]func(h *autoHost){
			"changed the hooks": func(h *autoHost) {
				writeFileAt(h.t, filepath.Join(h.folder(), folderHooks), `{"hooks": {}}`, 0o600)
			},
			"deleted a file": func(h *autoHost) { _ = os.Remove(filepath.Join(h.folder(), folderIgnore)) },
			"added a file":   func(h *autoHost) { writeFileAt(h.t, filepath.Join(h.folder(), "SKILL.md"), "mine", 0o644) },
			"linked a file": func(h *autoHost) {
				moved := filepath.Join(h.home, "hooks.json")
				_ = os.Rename(filepath.Join(h.folder(), folderHooks), moved)
				_ = os.Symlink(moved, filepath.Join(h.folder(), folderHooks))
			},
		} {
			h := newAutoHost(t)
			h.run(h.agent(), claudeAt("2.1.334"), false, "claude")
			change(h)
			before := treeOf(t, h.home)
			for _, refused := range []bool{false, true} {
				want := reasonEdited
				if refused {
					want = reasonOffOrg
				}
				h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), refused, "claude"), want)
				if after := treeOf(t, h.home); after != before {
					t.Fatalf("%s (refused %v): something was written:\n%s", name, refused, after)
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-418] something else of the same name is left alone", func(t *testing.T) {
		for _, make := range []func(h *autoHost){
			func(h *autoHost) { writeFileAt(h.t, filepath.Join(h.folder(), "SKILL.md"), "theirs", 0o644) },
			func(h *autoHost) { writeFileAt(h.t, filepath.Join(h.folder(), folderMarkerName), "{}", 0o644) },
			func(h *autoHost) { writeFileAt(h.t, h.folder(), "a file", 0o644) },
		} {
			h := newAutoHost(t)
			make(h)
			before := treeOf(t, h.home)
			h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), reasonTaken)
			h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), true, "claude"), reasonOffOrg)
			h.wantNothing(before)
		}
	})

	t.Run("[TC-PDAGENT-479] a person's file where the hooks are put together is neither deleted nor changed, and the report says they could not be written", func(t *testing.T) {
		for name, put := range map[string]func(stage string){
			"a folder of theirs": func(stage string) { writeFileAt(t, filepath.Join(stage, "notes.txt"), "mine\n", 0o644) },
			"theirs beside the agent's": func(stage string) {
				writeFileAt(t, filepath.Join(stage, "hooks", "hooks.json"), "{}\n", 0o600)
				writeFileAt(t, filepath.Join(stage, "hooks", "mine.json"), "{}\n", 0o644)
			},
			"a file": func(stage string) { writeFileAt(t, stage, "mine\n", 0o644) },
			"a link": func(stage string) {
				if err := os.Symlink(filepath.Join(filepath.Dir(stage), "skills", "mine"), stage); err != nil {
					t.Fatal(err)
				}
			},
		} {
			h := newAutoHost(t)
			put(filepath.Join(h.claude, folderStaging))
			before := treeOf(t, h.claude)
			program := h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
			h.wantReason(program, reasonFailed)
			if after := treeOf(t, h.claude); after != before || program.State != HookAbsent {
				t.Fatalf("%s: %s\n%s\n--- now\n%s", name, program.State, before, after)
			}

			// Nor when the hooks are to be brought up to date, or to go.
			h = newAutoHost(t)
			h.run(h.agent(), claudeAt("2.1.334"), false, "claude")
			put(filepath.Join(h.claude, folderStaging))
			before = treeOf(t, h.claude)
			h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
			h.run(h.agent(), claudeAt("2.1.348"), true, "claude")
			if after := treeOf(t, h.claude); after != before {
				t.Fatalf("%s:\n%s\n--- now\n%s", name, before, after)
			}
		}
	})

	t.Run("[TC-PDAGENT-419] through a link, in a read-only folder and in one others can change, nothing is written and the report says which", func(t *testing.T) {
		link := func(h *autoHost, path string) {
			moved := filepath.Join(h.home, "dotfiles")
			if err := os.Rename(path, moved); err != nil {
				h.t.Fatal(err)
			}
			if err := os.Symlink(moved, path); err != nil {
				h.t.Fatal(err)
			}
		}
		mode := func(path string, mode os.FileMode) func(h *autoHost) {
			return func(h *autoHost) {
				at := filepath.Join(h.home, path)
				if err := os.Chmod(at, mode); err != nil {
					h.t.Fatal(err)
				}
				h.t.Cleanup(func() { _ = os.Chmod(at, 0o755) })
			}
		}
		for name, c := range map[string]struct {
			set  func(h *autoHost)
			want string
		}{
			"the settings folder is a link": {func(h *autoHost) { link(h, h.claude) }, reasonSymlink},
			"skills is a link":              {func(h *autoHost) { link(h, filepath.Join(h.claude, "skills")) }, reasonSymlink},
			"the folder's name is a link": {func(h *autoHost) {
				_ = os.Symlink(filepath.Join(h.claude, "skills", "mine"), h.folder())
			}, reasonSymlink},
			"the settings folder is read-only": {mode(".claude", 0o555), reasonReadOnly},
			"skills is read-only":              {mode(".claude/skills", 0o555), reasonReadOnly},
			"others can write the settings":    {mode(".claude", 0o777), reasonUnsafe},
			"others can write skills":          {mode(".claude/skills", 0o777), reasonUnsafe},
			"others can write the agent":       {mode("opt/pdmux-agent", 0o757), reasonUnsafe},
			"others can replace the agent":     {mode("opt", 0o777), reasonUnsafe},
		} {
			h := newAutoHost(t)
			c.set(h)
			before := treeOf(t, h.home)
			h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), c.want)
			if after := treeOf(t, h.home); after != before {
				t.Fatalf("%s: something was written:\n%s\n---\n%s", name, before, after)
			}
		}
	})

	t.Run("[TC-PDAGENT-420] settings that cannot be read, hooks switched off and an administrator's rules: nothing is written and the report says which", func(t *testing.T) {
		settings := func(text string) func(h *autoHost) {
			return func(h *autoHost) { writeFileAt(h.t, filepath.Join(h.claude, "settings.json"), text, 0o600) }
		}
		managed := func(name, text string) func(h *autoHost) {
			return func(h *autoHost) { writeFileAt(h.t, filepath.Join(h.managed, name), text, 0o644) }
		}
		for _, c := range []struct {
			set  func(h *autoHost)
			want string
		}{
			{settings(`{"hooks": `), reasonUnparseable},
			{settings(`[]`), reasonUnparseable},
			{settings(`{"hooks": {}, "hooks": {}}`), reasonUnparseable},
			{settings(`{"hooks": {"Stop": 1}}`), reasonUnparseable},
			{func(h *autoHost) {
				_ = os.Remove(filepath.Join(h.claude, "settings.json"))
				_ = os.Mkdir(filepath.Join(h.claude, "settings.json"), 0o755)
			}, reasonUnparseable},
			{settings(`{"disableAllHooks": true}`), reasonHooksDisabled},
			{managed("managed-settings.json", `{"allowManagedHooksOnly": true}`), reasonManaged},
			{managed("managed-settings.json", `{"disableAllHooks": true}`), reasonManaged},
			{managed("managed-settings.json", `{"strictPluginOnlyCustomization": ["hooks"]}`), reasonManaged},
			{managed("managed-settings.json", `{"strictPluginOnlyCustomization": true}`), reasonManaged},
			{managed("managed-settings.d/10.json", `{"strictKnownMarketplaces": []}`), reasonManaged},
			{managed("managed-settings.d/10.json", `{"enabledPlugins": {"pdmux-agent@skills-dir": false}}`), reasonManaged},
			{managed("managed-settings.json", `not json`), reasonManaged},
		} {
			for _, installed := range []bool{false, true} {
				h := newAutoHost(t)
				if installed {
					h.run(h.agent(), claudeAt("2.1.334"), false, "claude")
				}
				c.set(h)
				before := treeOf(t, h.home)
				h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), c.want)
				h.wantNothing(before)
			}
		}
		// Rules that do not touch hooks keep nothing out.
		h := newAutoHost(t)
		writeFileAt(t, filepath.Join(h.managed, "managed-settings.json"), `{"model": "opus", "strictKnownMarketplaces": [{"source": "skills-dir"}], "strictPluginOnlyCustomization": false}`, 0o644)
		h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), "")
	})

	t.Run("[TC-PDAGENT-422] two agents of one account settle, and an older one does not touch a newer one's", func(t *testing.T) {
		h := newAutoHost(t)
		second := func() *HookReporter {
			agent := h.agent()
			agent.Executable = filepath.Join(h.home, "second", "pdmux-agent")
			agent.ConfigPath = filepath.Join(h.home, ".config", "pdmux", "agent-dev.json")
			return agent
		}
		h.program(second().Executable)
		writeFileAt(t, second().ConfigPath, "{}", 0o600)
		// They find different versions of Claude Code, and each looks again and again.
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		h.run(second(), claudeAt("2.1.200"), false, "claude")
		if slices.Contains(h.events(), "Interrupt") {
			t.Fatal("an event one of the two Claude versions does not know stayed")
		}
		before := treeOf(t, h.home)
		for range 3 {
			h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
			h.run(second(), claudeAt("2.1.200"), false, "claude")
		}
		h.wantNothing(before)

		// One may not have hooks and the other may: taken out once, put back, then left.
		off := func() *HookReporter { agent := second(); agent.Off = true; return agent }
		h.run(off(), claudeAt("2.1.348"), false, "claude")
		if _, err := os.Lstat(h.folder()); !os.IsNotExist(err) {
			t.Fatal("switched off and still there")
		}
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		before = treeOf(t, h.home)
		for range 3 {
			h.run(off(), claudeAt("2.1.348"), false, "claude")
			h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		}
		h.wantNothing(before)

		// A newer agent's folder.
		h.age(hookContent+1, "newer text\n")
		before = treeOf(t, h.home)
		h.run(h.agent(), claudeAt("2.1.200"), false, "claude")
		h.run(h.agent(), claudeAt("2.1.200"), true, "claude")
		h.wantNothing(before)
	})

	t.Run("[TC-PDAGENT-422] an agent file that is not on this machine is kept and this one's is added, up to four", func(t *testing.T) {
		h := newAutoHost(t)
		here := h.binary
		var all []string
		for i := range 4 {
			h.binary = filepath.Join(h.home, fmt.Sprintf("machine%d", i), "pdmux-agent")
			h.program(h.binary)
			h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
			all = append(all, h.binary)
			if _, got := readFolderHooks(h.folder()); !slices.Equal(got, all) {
				t.Fatalf("machine %d: %v", i, got)
			}
			_ = os.Rename(h.binary, h.binary+".away")
		}
		h.binary = here
		before := treeOf(t, h.home)
		h.wantReason(h.run(h.agent(), claudeAt("2.1.348"), false, "claude"), reasonFailed)
		h.wantNothing(before)
		// Back on the third machine, the third file answers.
		_ = os.Rename(all[2]+".away", all[2])
		if out, err := exec.Command("/bin/sh", "-c", folderCommand(t, h.folder(), "Stop")).CombinedOutput(); err != nil || len(out) != 0 {
			t.Fatalf("%v %s", err, out)
		}
		if got := readText(t, filepath.Join(h.home, "called")); got != all[2]+" hook claude\n" {
			t.Fatalf("called %q", got)
		}
	})

	t.Run("[TC-PDAGENT-423] opencode's plugin follows the same rules", func(t *testing.T) {
		opencode := programsAt(map[string]string{"opencode": "1.19.6"})
		path := func(h *autoHost) string { return filepath.Join(h.opencode, "plugins", "pdmux-activity.js") }
		h := newAutoHost(t)
		program := h.run(h.agent(), opencode, false, "opencode")
		if program.State != HookInstalled || *program.By != "agent" || readText(t, path(h)) != opencodePlugin(h.binary) {
			t.Fatalf("%+v", program)
		}
		h.wantReason(program, "")
		before := treeOf(t, h.home)
		h.run(h.agent(), opencode, false, "opencode")
		h.wantNothing(before)

		// Content an earlier agent wrote, which the ledger remembers, is brought up to date.
		old := opencodePluginMarker + "\n// older\n"
		writeFileAt(t, path(h), old, 0o600)
		_ = changeLedger(h.home, func(ledger *hookLedger) error {
			place := ledger.place("opencode", h.opencode)
			place.Sum, place.Content = sumOf([]byte(old)), 0
			return nil
		})
		h.run(h.agent(), opencode, false, "opencode")
		if readText(t, path(h)) != opencodePlugin(h.binary) {
			t.Fatal("older content stayed")
		}
		// Another machine's file: this one is added.
		gone := h.binary
		_ = os.Rename(h.binary, h.binary+".away")
		h.binary = filepath.Join(h.home, "next", "pdmux-agent")
		h.program(h.binary)
		h.run(h.agent(), opencode, false, "opencode")
		if got := opencodeBinaries(readText(t, path(h))); !slices.Equal(got, []string{gone, h.binary}) {
			t.Fatalf("tries %v", got)
		}
		// Deleted: it stays away.
		_ = os.Remove(path(h))
		h.wantReason(h.run(h.agent(), opencode, false, "opencode"), reasonRemoved)
		before = treeOf(t, h.home)
		h.wantReason(h.run(h.agent(), opencode, false, "opencode"), reasonRemoved)
		h.wantNothing(before)

		for want, set := range map[string]func(h *autoHost){
			reasonTaken: func(h *autoHost) { writeFileAt(t, path(h), "export const Mine = 1;\n", 0o644) },
			reasonEdited: func(h *autoHost) {
				writeFileAt(t, path(h), opencodePlugin(h.binary)+"// and mine\n", 0o644)
			},
			reasonSymlink: func(h *autoHost) { _ = os.Symlink(t.TempDir(), filepath.Dir(path(h))) },
		} {
			h := newAutoHost(t)
			set(h)
			before := treeOf(t, h.home)
			h.wantReason(h.run(h.agent(), opencode, false, "opencode"), want)
			h.run(h.agent(), opencode, true, "opencode")
			h.wantNothing(before)
		}
		h = newAutoHost(t)
		before = treeOf(t, h.home)
		h.wantReason(h.run(h.agent(), programsAt(map[string]string{"opencode": "1.18.28"}), false, "opencode"), reasonOldCLI)
		h.wantReason(h.run(h.agent(), programsAt(map[string]string{"opencode": ""}), false, "opencode"), reasonPending)
		h.wantNothing(before)
	})

	t.Run("[TC-PDAGENT-424] Codex's files are never written by the agent; it says a person's trust is needed until a hook ran", func(t *testing.T) {
		codex := programsAt(map[string]string{"codex": "0.178.0"})
		h := newAutoHost(t)
		before := treeOf(t, h.home)
		h.wantReason(h.run(h.agent(), codex, false, "codex"), reasonNeedsTrust)
		h.wantNothing(before)
		if out, code := runHooks(t, h.home, h.binary, "install", "--provider", "codex"); code != 0 {
			t.Fatal(out)
		}
		h.wantReason(h.run(h.agent(), codex, false, "codex"), reasonNeedsTrust)
		h.agent().hookStore().MarkSeen("codex", time.Now())
		program := h.run(h.agent(), codex, false, "codex")
		h.wantReason(program, "")
		if program.SeenAt == nil || time.Now().Unix()-*program.SeenAt > 60 || *program.By != "person" {
			t.Fatalf("%+v", program)
		}
	})

	t.Run("[TC-PDAGENT-426] with the agent file gone, the hook does nothing and is no error", func(t *testing.T) {
		h := newAutoHost(t)
		h.run(h.agent(), claudeAt("2.1.348"), false, "claude")
		if err := os.Remove(h.binary); err != nil {
			t.Fatal(err)
		}
		for _, event := range h.events() {
			child := exec.Command("/bin/sh", "-c", folderCommand(t, h.folder(), event))
			child.Stdin = strings.NewReader(`{"hook_event_name":"Stop"}`)
			if out, err := child.CombinedOutput(); err != nil || len(out) != 0 {
				t.Fatalf("%s: %v %q", event, err, out)
			}
		}
	})

	t.Run("[TC-PDPROTO-063] the agent sends its file's path only when a shell reads it as it is", func(t *testing.T) {
		h := newAutoHost(t)
		agent := h.agent()
		for path, sent := range map[string]bool{
			"/opt/pdmux/bin/pdmux-agent": true, "/home/a.b/c+d@e_f-1/pdmux-agent": true,
			"/opt/a b/pdmux-agent": false, "/opt/$(x)/pdmux-agent": false, "/opt/a'b/pdmux-agent": false, "/opt/\u00e9/pdmux-agent": false,
			"relative/pdmux-agent": false, "": false, "/opt/a\n/pdmux-agent": false, "/opt/pdmux-agent\n": false,
			"/" + strings.Repeat("a", 255): true, "/" + strings.Repeat("a", 256): false,
		} {
			agent.Executable = path
			if state := agent.Look(t.Context(), nil); (state.Bin != nil) != sent || sent && *state.Bin != path {
				t.Fatalf("%q: %v", path, state.Bin)
			}
		}
	})
}

// age rewrites the folder as an agent of another content number would have left it.
func (h *autoHost) age(content int, ignore string) {
	h.t.Helper()
	folder, _ := readClaudeFolder(h.folder())
	writeFileAt(h.t, filepath.Join(h.folder(), folderIgnore), ignore, 0o600)
	folder.marker.Content = content
	folder.marker.Files[folderIgnore] = []string{sumOf([]byte(ignore))}
	writeFileAt(h.t, filepath.Join(h.folder(), folderMarkerName), string(prettyJSON(folder.marker)), 0o600)
}

func folderCommand(t *testing.T, folder, event string) string {
	t.Helper()
	var file struct {
		Hooks map[string][]hookGroup `json:"hooks"`
	}
	if err := json.Unmarshal([]byte(readText(t, filepath.Join(folder, folderHooks))), &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Hooks[event]) != 1 {
		t.Fatalf("no one hook for %s", event)
	}
	return file.Hooks[event][0].Hooks[0].Command
}

// TestHookKilledHelper is not a test: it is the agent that TestHooksKilled kills.
func TestHookKilledHelper(t *testing.T) {
	step, err := strconv.Atoi(os.Getenv("PDMUX_TEST_KILL_AT"))
	if err != nil {
		t.Skip("run by TestHooksKilled")
	}
	h := &autoHost{t: t, home: os.Getenv("PDMUX_TEST_KILL_HOME")}
	h.binary, h.managed = filepath.Join(h.home, "opt", "pdmux-agent"), filepath.Join(h.home, "managed")
	agent := h.agent()
	agent.beforeSwap = func(string) {
		if step--; step == 0 {
			_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
			select {}
		}
	}
	agent.Install(t.Context(), claudeAt(os.Getenv("PDMUX_TEST_KILL_VERSION")), false)
}

func TestHooksKilled(t *testing.T) {
	t.Run("[TC-PDAGENT-421] killed at any step, what is there is nothing or a whole folder of the agent's, and the next start finishes", func(t *testing.T) {
		for _, c := range []struct {
			name, from, to string
			steps          int
		}{{"a first install", "", "2.1.348", 1}, {"an update", "2.1.200", "2.1.348", 5}} {
			for step := 1; step <= c.steps; step++ {
				h := newAutoHost(t)
				theirs := h.theirs()
				if c.from != "" {
					h.run(h.agent(), claudeAt(c.from), false, "claude")
				}
				child := exec.Command(os.Args[0], "-test.run=^TestHookKilledHelper$")
				child.Env = append(os.Environ(), "PDMUX_TEST_KILL_AT="+strconv.Itoa(step), "PDMUX_TEST_KILL_HOME="+h.home, "PDMUX_TEST_KILL_VERSION="+c.to)
				var out bytes.Buffer
				child.Stdout, child.Stderr = &out, &out
				_ = child.Run()
				if status, ok := child.ProcessState.Sys().(syscall.WaitStatus); !ok || !status.Signaled() {
					t.Fatalf("%s, step %d was not killed: %s", c.name, step, out.String())
				}
				folder, err := readClaudeFolder(h.folder())
				if err != nil || folder.edited || folder.there && (!folder.ours || len(folder.events) == 0) || c.from != "" && !folder.there {
					t.Fatalf("%s, step %d left %+v %v", c.name, step, folder, err)
				}
				program := h.run(h.agent(), claudeAt(c.to), false, "claude")
				h.wantReason(program, "")
				folder, _ = readClaudeFolder(h.folder())
				if program.State != HookInstalled || folder.unfinished || folder.edited {
					t.Fatalf("%s, step %d was not finished: %+v %+v", c.name, step, program, folder)
				}
				if h.theirs() != theirs {
					t.Fatalf("%s, step %d: something was left behind:\n%s", c.name, step, h.theirs())
				}
			}
		}
	})
}
