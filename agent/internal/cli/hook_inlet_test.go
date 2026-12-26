//go:build linux || darwin

package cli

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
)

const inletText = "修正 🚀 \u2028 'now' \"$HOME\"\nline two"

// inletRun runs the helper with an agent that answers each connection as conns says.
func (h *waitHost) inletRun(conns func(n int, hello local.Inlet, each func(local.InletPrompt) error) (local.Response, error), argv ...string) (stdout string, opened int) {
	h.t.Helper()
	was := openInlet
	h.t.Cleanup(func() { openInlet = was })
	openInlet = func(ctx context.Context, _ string, hello local.Inlet, each func(local.InletPrompt) error) (local.Response, error) {
		opened++
		return conns(opened, hello, each)
	}
	var out, errs bytes.Buffer
	code := Main(h.t.Context(), append([]string{"hook"}, argv...), Deps{Stdin: strings.NewReader(""), Stdout: &out, Stderr: &errs, Env: h.env, LocalAsk: func(context.Context, string, local.Request) (local.Response, error) {
		h.t.Error("the helper asked something")
		return local.Response{}, nil
	}})
	if code != 0 || errs.Len() != 0 {
		h.t.Errorf("exit %d, stderr %q", code, errs.String())
	}
	return out.String(), opened
}

func TestHookInlet(t *testing.T) {
	t.Run("[TC-PDCOORD-341] prints each prompt as one line of ASCII, opens again when the agent restarts, and comes back after another one took its place", func(t *testing.T) {
		h := newWaitHost(t)
		out, opened := h.inletRun(func(n int, hello local.Inlet, each func(local.InletPrompt) error) (local.Response, error) {
			if hello != (local.Inlet{CLI: "claude", PID: 777}) {
				t.Errorf("said %+v", hello)
			}
			switch n {
			case 1:
				return local.Response{Code: local.CodeOK}, each(local.InletPrompt{ID: "one", Conversation: "talk", Text: inletText})
			case 2, 3:
				return local.Response{}, local.ErrUnreachable
			case 4:
				return local.Response{Code: local.CodeInletReplaced}, nil
			}
			return local.Response{Code: local.CodeOK}, errReaderGone
		}, "claude", "inlet")
		var got local.InletPrompt
		// The empty line asks whether anybody still reads this one.
		if strings.Count(out, "\n") != 2 || !strings.HasSuffix(out, "\n\n") || json.Unmarshal([]byte(out), &got) != nil || got.Text != inletText || opened != 5 || h.clock.slept[len(h.clock.slept)-1] != hookInletAgain {
			t.Fatalf("%d opened, printed %q", opened, out)
		}
		for _, r := range out {
			if r >= 0x80 {
				t.Fatalf("not ASCII: %q", out)
			}
		}
	})

	// held runs a helper whose connection stays open until the helper itself ends.
	held := func(t *testing.T, h *waitHost, stdout io.Writer) {
		t.Helper()
		was, alive, look := openInlet, hookInletAlive, hookInletLook
		t.Cleanup(func() { openInlet, hookInletAlive, hookInletLook = was, alive, look })
		hookInletAlive, hookInletLook = 5*time.Millisecond, 5*time.Millisecond
		openInlet = func(ctx context.Context, _ string, _ local.Inlet, _ func(local.InletPrompt) error) (local.Response, error) {
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
				t.Error("it did not end by itself")
			}
			return local.Response{Code: local.CodeOK}, errReaderGone
		}
		if code := Main(t.Context(), []string{"hook", "claude", "inlet"}, Deps{Stdin: strings.NewReader(""), Stdout: stdout, Stderr: io.Discard, Env: h.env}); code != 0 {
			t.Errorf("exit %d", code)
		}
	}

	t.Run("[TC-PDCOORD-341] finds a reader that is gone by an empty line, with no prompt on its way", func(t *testing.T) {
		held(t, newWaitHost(t), brokenPipe{})
	})

	t.Run("[TC-PDCOORD-341] ends with its CLI, also when another process has its number", func(t *testing.T) {
		h := newWaitHost(t)
		held(t, h, &onFirstWrite{do: func() { h.alive.Store(false) }})
		h = newWaitHost(t)
		var born atomic.Value
		born.Store("then")
		hookCLIStarted = func(int) (string, error) { return born.Load().(string), nil }
		held(t, h, &onFirstWrite{do: func() { born.Store("now") }})
	})

	t.Run("[TC-PDCOORD-346] stands beside no CLI that runs inside another one", func(t *testing.T) {
		h := newWaitHost(t)
		state := t.TempDir()
		t.Setenv("PDMUX_STATE_DIR", state)
		path := filepath.Join(state, "claude")
		writeCLI(t, path, "#!/bin/bash\nsleep 30 &\necho $!\nread -r _\nkill $!\n")
		outer := exec.Command(path)
		stdin, err := outer.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		stdout, err := outer.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := outer.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = stdin.Close(); _ = outer.Wait() })
		line, _ := bufio.NewReader(stdout).ReadString('\n')
		inner, err := strconv.Atoi(strings.TrimSpace(line))
		if err != nil {
			t.Fatal(err)
		}
		hookCLIProcess = func(string) (int, bool) { return inner, true }
		opens := func(of int) int {
			key, _ := activity.KeyFromEnv(func(name string) string { return h.env[name] })
			if err := (&activity.HookStore{Dir: activity.DefaultHookDir()}).Write(key, activity.HookRecord{Adapter: "claude", State: activity.StateBusy, PID: of, Boot: activity.BootID(), At: time.Now().UnixMilli()}); err != nil {
				t.Fatal(err)
			}
			_, opened := h.inletRun(func(int, local.Inlet, func(local.InletPrompt) error) (local.Response, error) {
				return local.Response{Code: local.CodeOK}, errReaderGone
			}, "claude", "inlet")
			return opened
		}
		if got := opens(outer.Process.Pid); got != 0 {
			t.Errorf("inside: opened %d times", got)
		}
		if got := opens(inner); got != 1 {
			t.Errorf("the terminal's own: opened %d times", got)
		}
	})

	t.Run("[TC-PDCOORD-341] ends when nobody reads it", func(t *testing.T) {
		h := newWaitHost(t)
		if _, opened := h.inletRun(func(int, local.Inlet, func(local.InletPrompt) error) (local.Response, error) {
			return local.Response{Code: local.CodeOK}, errReaderGone
		}, "claude", "inlet"); opened != 1 {
			t.Errorf("opened %d times", opened)
		}
		if err := (&inletOut{out: brokenPipe{}}).line(&local.InletPrompt{}); !errors.Is(err, errReaderGone) {
			t.Errorf("%v", err)
		}
	})

	t.Run("[TC-PDCOORD-348] stands beside no CLI that has no person, no terminal or no way in", func(t *testing.T) {
		for name, change := range map[string]func(h *waitHost) []string{
			"claude -p": func(h *waitHost) []string { h.args = []string{"claude", "-p"}; return []string{"claude", "inlet"} },
			"opencode serve": func(h *waitHost) []string {
				h.args = []string{"opencode", "serve"}
				return []string{"opencode", "inlet"}
			},
			"codex": func(h *waitHost) []string { return []string{"codex", "inlet"} },
			"detached": func(h *waitHost) []string {
				hookCLIDetached = func(int) bool { return true }
				return []string{"claude", "inlet"}
			},
			"no terminal": func(h *waitHost) []string { h.env = map[string]string{}; return []string{"claude", "inlet"} },
			"no CLI above": func(h *waitHost) []string {
				hookCLIProcess = func(string) (int, bool) { return 0, false }
				return []string{"claude", "inlet"}
			},
		} {
			h := newWaitHost(t)
			argv := change(h)
			if out, opened := h.inletRun(func(int, local.Inlet, func(local.InletPrompt) error) (local.Response, error) {
				return local.Response{Code: local.CodeOK}, errReaderGone
			}, argv...); out != "" || opened != 0 {
				t.Errorf("%s: opened %d, %q", name, opened, out)
			}
		}
	})

	t.Run("[TC-PDCOORD-345] what became of a prompt is said again until the agent that restarts hears it", func(t *testing.T) {
		h := newWaitHost(t)
		var said []local.Request
		ask := func(_ context.Context, _ string, request local.Request) (local.Response, error) {
			said = append(said, request)
			switch len(said) {
			case 1:
				return local.Response{}, local.ErrUnreachable
			case 2:
				return local.Response{Code: local.CodeNotInSession}, nil
			}
			return local.Response{Code: local.CodeOK}, nil
		}
		code := Main(t.Context(), []string{"hook", "claude", "inlet", "one", "taken"}, Deps{Stdin: strings.NewReader(""), Stdout: &bytes.Buffer{}, Stderr: &bytes.Buffer{}, Env: h.env, LocalAsk: ask})
		if code != 0 || len(said) != 3 || said[2].Op != local.OpInletAck || *said[2].Inlet != (local.Inlet{ID: "one", Outcome: "taken"}) {
			t.Fatalf("exit %d, said %+v", code, said)
		}
		said = nil
		never := func(_ context.Context, _ string, request local.Request) (local.Response, error) {
			said = append(said, request)
			return local.Response{}, local.ErrUnreachable
		}
		Main(t.Context(), []string{"hook", "claude", "inlet", "one", "taken"}, Deps{Stdin: strings.NewReader(""), Stdout: &bytes.Buffer{}, Stderr: &bytes.Buffer{}, Env: h.env, LocalAsk: never})
		if len(said) != 20 {
			t.Errorf("tried %d times", len(said))
		}
	})
}

// onFirstWrite does something once it is written to.
type onFirstWrite struct {
	once sync.Once
	do   func()
}

func (w *onFirstWrite) Write(p []byte) (int, error) { w.once.Do(w.do); return len(p), nil }

type brokenPipe struct{}

func (brokenPipe) Write([]byte) (int, error) { return 0, os.ErrClosed }

// inletAgent is an agent file that prints line as the helper's first run, ends each run with the
// next of codes, and writes what it was told to a file.
func inletAgent(t *testing.T, codes string, prompts ...local.InletPrompt) (agent, said, runs string) {
	t.Helper()
	dir := t.TempDir()
	agent, said, runs = filepath.Join(dir, "the agent"), filepath.Join(dir, "said"), filepath.Join(dir, "runs")
	var lines strings.Builder
	for _, prompt := range prompts {
		raw, _ := json.Marshal(prompt)
		lines.WriteString("\n" + asciiJSON(string(raw)) + "\n")
	}
	writeFileAt(t, dir+"/lines", lines.String(), 0o600)
	writeFileAt(t, agent, `#!/bin/sh
[ "$3" = inlet ] || { cat > /dev/null; exit 0; }
[ -n "$4" ] && { echo "$1 $2 $4 $5" >> '`+said+`'; exit 0; }
echo run >> '`+runs+`'
n=$(($(wc -l < '`+runs+`')))
[ $n = 1 ] && { head -c 30 '`+dir+`/lines'; sleep 0.1; tail -c +31 '`+dir+`/lines'; }
sleep 0.4
exit $(echo `+codes+` | cut -d' ' -f$n)
`, 0o700)
	return agent, said, runs
}

func runNode(t *testing.T, source string) string {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	cmd := exec.Command(node, "--input-type=module")
	cmd.Env = []string{"HOME=" + t.TempDir(), "PATH=/usr/bin:/bin"}
	cmd.Stdin = strings.NewReader(source)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestInletMod(t *testing.T) {
	// The parts of Claude Code's `$` the mod uses, with its answers as measured (2.1.358).
	host := func(mod, submit, status, interactive string) string {
		return mod + `
import { spawn } from "node:child_process";
const run = (argv) => new Promise((done) => spawn(argv[0], argv.slice(1), { stdio: "ignore" }).on("close", (exitCode) => done({ exitCode })));
const $ = {
  session: { id: async () => "talk", info: async () => ({ state: { status: "` + status + `" } }) },
  process: { run, spawn: ({ argv }) => {
    spawned++;
    const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "ignore"] });
    let end; const result = new Promise((done) => { end = done; });
    child.on("close", (code) => end({ code, signal: null }));
    child.stdout.setEncoding("utf8");
    const stream = (async function* () { for await (const text of child.stdout) yield { stream: "stdout", text }; })();
    stream.result = result;
    return stream;
  } },
  clock: { sleep: () => new Promise((done) => setTimeout(done, 5)) },
  prompt: { submit: async (request) => { console.log(JSON.stringify(request)); ` + submit + ` } },
};
let spawned = 0;
const handlers = {};
register((name, handler) => { handlers[name] = handler; });
if (await handlers["session.start"]($, { isInteractive: ` + interactive + ` }, async () => "below") !== "below") throw Error("the session's start was changed");
await new Promise((done) => setTimeout(done, 1500));
`
	}
	prompt := local.InletPrompt{ID: "one", Conversation: "talk", Text: inletText}

	t.Run("[TC-PDCOORD-341] the mod submits the text whole as the person's and says what Claude Code did with it", func(t *testing.T) {
		for name, c := range map[string]struct {
			prompt               local.InletPrompt
			submit, status, want string
			submits              bool
		}{
			"taken":                {prompt, "return { text: request.text };", "idle", "taken", true},
			"a background agent":   {prompt, "return { text: request.text };", "busy", "taken", true},
			"stopped by a person":  {prompt, `return { drop: "stopped" };`, "idle", "later", true},
			"unknown":              {prompt, `throw Error("x");`, "idle", "unsure", true},
			"a dialog is open":     {prompt, "return { text: request.text };", "waiting", "later", false},
			"another conversation": {local.InletPrompt{ID: "one", Conversation: "left", Text: "x"}, "return { text: request.text };", "idle", "gone", false},
		} {
			agent, said, _ := inletAgent(t, "0", c.prompt)
			out := runNode(t, host(inletMod([]string{"/no/agent", agent}), c.submit, c.status, "true"))
			var request struct {
				Text   string `json:"text"`
				AsUser bool   `json:"asUser"`
			}
			if c.submits && (json.Unmarshal([]byte(out), &request) != nil || request.Text != inletText || !request.AsUser) || !c.submits && out != "" {
				t.Errorf("%s: submitted %q", name, out)
			}
			if got := readText(t, said); got != "hook claude one "+c.want+"\n" {
				t.Errorf("%s: said %q", name, got)
			}
		}
	})

	t.Run("[TC-PDCOORD-341] a helper that dies is started again, one that ended by itself is not, and a run with no person has none", func(t *testing.T) {
		for codes, want := range map[string]int{"0": 1, "137 1 0": 3} {
			agent, _, runs := inletAgent(t, codes)
			runNode(t, host(inletMod([]string{agent}), "", "idle", "true"))
			if got := strings.Count(readText(t, runs), "run"); got != want {
				t.Errorf("%s: %d runs", codes, got)
			}
		}
		agent, _, runs := inletAgent(t, "0")
		runNode(t, host(inletMod([]string{agent}), "", "idle", "false"))
		if _, err := os.Stat(runs); err == nil {
			t.Error("a helper beside a run with no person")
		}
		// The agent was removed: nothing runs, and nothing is tried again.
		runNode(t, host(inletMod([]string{"/no/agent"}), "", "idle", "true")+`if (spawned !== 1) throw Error("started " + spawned + " times");`)
	})
}

func TestOpencodeInlet(t *testing.T) {
	t.Run("[TC-PDCOORD-343] the plugin puts the text in the conversation it was written in as a person's, and says what opencode did", func(t *testing.T) {
		for name, c := range map[string]struct {
			conversation, status, answer, want string
			submits                            bool
		}{
			"taken":                {"top", "{}", "{ response: { ok: true, status: 204 } }", "taken", true},
			"gone":                 {"top", "{}", "{ response: { ok: false, status: 404 } }", "gone", true},
			"unknown":              {"top", "{}", "{ error: {}, response: { ok: false, status: 500 } }", "unsure", true},
			"busy":                 {"top", `{ top: { type: "busy" } }`, "{}", "later", false},
			"another conversation": {"other", "{}", "{}", "gone", false},
			"a subagent's":         {"sub", "{}", "{}", "gone", false},
		} {
			agent, said, _ := inletAgent(t, "0", local.InletPrompt{ID: "one", Conversation: c.conversation, Text: inletText})
			out := runNode(t, opencodePlugin(agent)+`
const plugin = await PdmuxActivity({ client: { session: {
  get: async ({ path: { id } }) => ({ data: { id, parentID: id === "sub" ? "top" : undefined } }),
  status: async () => ({ data: `+c.status+` }),
  promptAsync: async (request) => { console.log(JSON.stringify(request)); return `+c.answer+`; },
} } });
await plugin["chat.message"]({}, { message: { id: "m", sessionID: "top", role: "user" }, parts: [] });
await new Promise((done) => setTimeout(done, 1500));
`)
			var request struct {
				Path struct{ ID string }
				Body struct{ Parts []map[string]any }
			}
			if c.submits && (json.Unmarshal([]byte(out), &request) != nil || request.Path.ID != "top" || len(request.Body.Parts) != 1 || len(request.Body.Parts[0]) != 2 || request.Body.Parts[0]["text"] != inletText) || !c.submits && out != "" {
				t.Errorf("%s: put in %q", name, out)
			}
			if got := readText(t, said); got != "hook opencode one "+c.want+"\n" {
				t.Errorf("%s: said %q", name, got)
			}
		}
	})
}

func TestOpencodeInletQuestion(t *testing.T) {
	t.Run("[TC-PDCOORD-356] the plugin puts no text in while a question is open, whatever opencode says of the session", func(t *testing.T) {
		agent, said, _ := inletAgent(t, "0", local.InletPrompt{ID: "one", Conversation: "top", Text: inletText})
		out := runNode(t, opencodePlugin(agent)+`
const plugin = await PdmuxActivity({ client: { session: {
  get: async ({ path: { id } }) => ({ data: { id } }),
  status: async () => ({ data: {} }),
  promptAsync: async () => { console.log("submitted"); return { response: { ok: true } }; },
} } });
await plugin.event({ event: { type: "question.asked", properties: { id: "q", sessionID: "top", questions: [] } } });
await plugin["chat.message"]({}, { message: { id: "m", sessionID: "top", role: "user" }, parts: [] });
await new Promise((done) => setTimeout(done, 1500));
`)
		if got := readText(t, said); out != "" || got != "hook opencode one later\n" {
			t.Errorf("put in %q, said %q", out, got)
		}
	})
}

func TestOpencodeQuestion(t *testing.T) {
	t.Run("[TC-PDCOORD-356] the plugin tells of a question until it is answered, rejected or its turn is over, and nothing else hides it", func(t *testing.T) {
		source := strings.Replace(opencodePlugin("/no/agent"), `import { spawn } from "node:child_process";`, `
const events = [];
const spawn = () => ({ on() {}, stdin: { on() {}, end: (payload) => events.push(JSON.parse(payload)) } });
`, 1)
		runNode(t, source+`
const plugin = await PdmuxActivity();
const send = (type, properties) => plugin.event({ event: { type, properties } });
const ask = (id, sessionID) => send("question.asked", { id, sessionID, questions: [{ question: id, header: "h", options: [] }] });
const told = (name, want) => {
  const got = events.splice(0).map((e) => e.event === "question.asked" ? e.state + ":" + e.id + ":" + e.questions[0].question : e.state).join(" ");
  if (got !== want) throw Error(name + ": " + got);
};
const status = (type, sessionID) => send("session.status", { sessionID, status: { type } });
await status("busy", "top");
told("before", "idle busy");
await ask("q1", "top");
await status("busy", "top");
await status("idle", "sub");
await send("session.idle", { sessionID: "sub" });
told("open", "waiting:q1:q1");
await ask("q2", "sub");
await send("question.replied", { sessionID: "sub", requestID: "q2", answers: [["Red"]] });
told("another one answered", "waiting:q2:q2 waiting:q1:q1");
await send("question.rejected", { sessionID: "top", requestID: "q1" });
await send("question.rejected", { sessionID: "top", requestID: "unknown" });
told("rejected", "busy");
await ask("q3", "top");
await status("idle", "top");
told("turn over", "waiting:q3:q3 idle");
`)
	})
}

func TestHooksInlet(t *testing.T) {
	modules := func(t *testing.T, h *autoHost) []string {
		var file struct{ Modules []string }
		if err := json.Unmarshal([]byte(readText(t, filepath.Join(h.folder(), folderHooks))), &file); err != nil {
			t.Fatal(err)
		}
		return file.Modules
	}

	t.Run("[TC-PDCOORD-349] the mod goes in with the agent's hooks for a Claude Code that can load it, status names it, and uninstall takes it out", func(t *testing.T) {
		h := newAutoHost(t)
		h.run(h.agent(), claudeAt("2.1.332"), false, "claude")
		if got := modules(t, h); len(got) != 0 {
			t.Errorf("an older Claude Code: %v", got)
		}
		h.run(h.agent(), claudeAt("2.1.358"), false, "claude")
		if got := modules(t, h); len(got) != 1 || got[0] != "./inlet.js" || !strings.Contains(readText(t, filepath.Join(h.folder(), folderInlet)), h.binary) {
			t.Errorf("installed: %v", got)
		}
		if out, _ := h.hand("2.1.358", nil, "hooks", "status"); !strings.Contains(out, "claude    takes what you write in pdmux's chat") {
			t.Errorf("status: %s", out)
		}
		before := treeOf(t, h.home)
		h.run(h.agent(), claudeAt("2.1.358"), false, "claude")
		h.wantNothing(before)
		h.hand("2.1.358", nil, "hooks", "uninstall")
		if _, err := os.Lstat(h.folder()); !os.IsNotExist(err) {
			t.Error("still there after uninstall")
		}
	})

	t.Run("[TC-PDCOORD-349] a host with hooks off gets none, one that had it loses it, and a folder of the person's stays as it is", func(t *testing.T) {
		h := newAutoHost(t)
		before := h.theirs()
		h.run(h.agent(), claudeAt("2.1.358"), true, "claude")
		if _, err := os.Lstat(h.folder()); !os.IsNotExist(err) {
			t.Error("written on a host with hooks off")
		}
		h.run(h.agent(), claudeAt("2.1.358"), false, "claude")
		h.run(h.agent(), claudeAt("2.1.358"), true, "claude")
		if _, err := os.Lstat(h.folder()); !os.IsNotExist(err) || h.theirs() != before {
			t.Error("left after hooks went off")
		}
		writeFileAt(t, filepath.Join(h.folder(), folderInlet), "mine", 0o600)
		tree := treeOf(t, h.folder())
		h.wantReason(h.run(h.agent(), claudeAt("2.1.358"), false, "claude"), reasonTaken)
		if treeOf(t, h.folder()) != tree {
			t.Error("the person's folder changed")
		}
	})

	t.Run("[TC-PDCOORD-349] the folder of an agent from before the mod is brought up to date, also when that was cut off, and an edited one is not", func(t *testing.T) {
		// As content 2 was left: without the file, which its marker does not name.
		older := func(t *testing.T) *autoHost {
			h := newAutoHost(t)
			h.run(h.agent(), claudeAt("2.1.358"), false, "claude")
			if err := os.Remove(filepath.Join(h.folder(), folderInlet)); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(h.folder(), folderMarkerName)
			var marker folderMarker
			if err := json.Unmarshal([]byte(readText(t, path)), &marker); err != nil {
				t.Fatal(err)
			}
			marker.Content = 2
			delete(marker.Files, folderInlet)
			writeFileAt(t, filepath.Join(h.folder(), folderPlugin), "{\"name\":\"pdmux-agent\"}\n", 0o600)
			marker.Files[folderPlugin] = []string{sumOf([]byte("{\"name\":\"pdmux-agent\"}\n"))}
			writeFileAt(t, path, string(prettyJSON(marker)), 0o600)
			return h
		}
		whole := func(h *autoHost) bool {
			folder, _ := readClaudeFolder(h.folder())
			_, err := os.Stat(filepath.Join(h.folder(), folderInlet))
			return err == nil && !folder.edited && !folder.unfinished && folder.marker.Content == hookContent
		}
		h := older(t)
		h.wantReason(h.run(h.agent(), claudeAt("2.1.358"), false, "claude"), "")
		if !whole(h) {
			t.Fatal("not brought up to date")
		}

		for stopAt := range 5 {
			h = older(t)
			was, err := readClaudeFolder(h.folder())
			if err != nil || was.edited {
				t.Fatalf("%v %+v", err, was)
			}
			steps := 0
			func() {
				defer func() { _ = recover() }()
				_ = writeClaudeFolder(h.folder(), filepath.Join(h.claude, folderStaging), was, folderEvents("2.1.358"), []string{h.binary}, h.config(), "test", func(string) {
					if steps == stopAt {
						panic("killed")
					}
					steps++
				})
			}()
			h.wantReason(h.run(h.agent(), claudeAt("2.1.358"), false, "claude"), "")
			if !whole(h) {
				t.Errorf("killed at step %d: not finished", stopAt)
			}
		}

		h = older(t)
		writeFileAt(t, filepath.Join(h.folder(), folderInlet), "mine", 0o600)
		h.wantReason(h.run(h.agent(), claudeAt("2.1.358"), false, "claude"), reasonEdited)
	})
}
