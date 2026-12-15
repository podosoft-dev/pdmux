package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// startWith starts claude in bypass in folder with consent, the CLI asking
// stages, and returns the result and the keys pressed after the command line.
func startWith(t *testing.T, folder string, consent startConsent, stages ...*stage) (protocol.DispatchResult, []string) {
	t.Helper()
	cli := &dialogsCLI{stages: stages, after: at("idle", "claude")}
	seen, err := quick().start(context.Background(), cli, "claude", "haiku", "", "bypass", folder, consent)
	return dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err), cli.keysAfterStart(t)
}

// homeQuestion is the recorded question about the home folder, naming home.
func homeQuestion(t *testing.T, home string) *stage {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "activity", "testdata", "screens", "cl-folder-trust-home.txt"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")[1:]
	for i, line := range lines {
		if strings.TrimSpace(line) == "/home/user" {
			lines[i] = " " + home
		}
	}
	return newStage(lines, "No, exit", "Yes, I trust this folder")
}

func TestDispatchStartFolderTrustHome(t *testing.T) {
	home, project := ownHome(t)

	t.Run("[TC-PDAGENT-310] the home folder, a folder above it and the root wait, whatever the question says, and nothing is pressed", func(t *testing.T) {
		for _, folder := range []string{home, filepath.Dir(home), filepath.Dir(filepath.Dir(home)), "/"} {
			for name, question := range map[string]*stage{"plain": trustQuestion(t, "cl-folder-trust", folder), "home": homeQuestion(t, folder)} {
				result, keys := startIn(t, folder, question, warningStage(t))
				if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || deref(result.FolderTrustWhy) != "home" ||
					deref(result.FolderTrustFolder) != folder || !strings.Contains(result.Message, "the home folder or a folder above it") {
					t.Errorf("%s, %s question: keys %q, result %+v", folder, name, keys, result)
				}
			}
		}
		// The home folder named through a link is still the home folder.
		link := filepath.Join(physicalDir(t), "to-home")
		if err := os.Symlink(home, link); err != nil {
			t.Fatal(err)
		}
		if result, keys := startIn(t, link, trustQuestion(t, "cl-folder-trust", home)); len(keys) != 0 || deref(result.FolderTrustWhy) != "home" {
			t.Fatalf("home through a link: keys %q, result %+v", keys, result)
		}
		// A folder in the home folder, holding nothing, is still answered.
		folder := project(t)
		if result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder)); result.Code != "ok" || len(keys) != 2 || deref(result.FolderTrustFolder) != folder {
			t.Fatalf("a folder in the home folder: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-339] a home folder named through a link is resolved: it still waits, and its own settings are the account's", func(t *testing.T) {
		place(t, home, ".claude/settings.json")
		t.Cleanup(func() { _ = os.RemoveAll(filepath.Join(home, ".claude")) })
		link := filepath.Join(physicalDir(t), "home-link")
		if err := os.Symlink(home, link); err != nil {
			t.Fatal(err)
		}
		t.Setenv("HOME", link)
		for _, folder := range []string{home, link} {
			result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", home))
			if result.Code != "START_WAITING" || len(keys) != 0 || deref(result.FolderTrustWhy) != "home" || len(result.FolderTrustDeclares) != 0 {
				t.Errorf("the home folder as %s: keys %q, result %+v", folder, keys, result)
			}
		}
		folder := project(t)
		if result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder)); result.Code != "ok" || len(keys) != 2 {
			t.Fatalf("a folder in a home named through a link: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-311] the CLI words its question about the home folder its own way, and the plain question's pattern does not take it", func(t *testing.T) {
		trust, _ := quick().startDialogs("claude")
		if trust == nil {
			t.Fatal("the claude profile has no folder-trust question")
		}
		question := homeQuestion(t, home)
		if _, ok := trust.Match(question.lines); ok {
			t.Fatal("the plain pattern took the home folder's wording: only the home rule may stop it, and the screen pins the wording")
		}
		if _, ok := trust.Declared(question.lines); !ok {
			t.Fatal("the home folder's question is not read as a folder-trust question")
		}
		if !strings.Contains(strings.Join(question.lines, "\n"), "This is your home folder, so Yes\n lasts for this session only.") {
			t.Fatal("the recorded wording changed")
		}
	})
}

func TestDispatchStartFolderTrustBelow(t *testing.T) {
	_, project := ownHome(t)

	t.Run("[TC-PDAGENT-312] a .claude or an .mcp.json in any folder below waits and says it is below; in the folder itself it is the folder's", func(t *testing.T) {
		for _, c := range []struct {
			name, why string
			files     []string
			want      []string
		}{
			{"a child's hooks settings", "below", []string{"c/.claude/settings.local.json"}, []string{"settings"}},
			{"a child's skills folder", "below", []string{"c/.claude/skills/x/SKILL.md"}, []string{"settings"}},
			{"a grandchild's servers", "below", []string{"c/d/.mcp.json"}, []string{"mcp"}},
			{"a file called .claude below", "below", []string{"c/.claude"}, []string{"settings"}},
			{"both below", "below", []string{"a/.mcp.json", "b/c/.claude/"}, []string{"settings", "mcp"}},
			{"a skills folder in the folder", "", []string{".claude/skills/x/SKILL.md"}, []string{"settings"}},
			{"servers in the folder and settings below", "", []string{".mcp.json", "c/.claude/settings.json"}, []string{"settings", "mcp"}},
		} {
			folder := project(t)
			place(t, folder, c.files...)
			result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder), warningStage(t))
			if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || deref(result.FolderTrustWhy) != c.why ||
				!slices.Equal(result.FolderTrustDeclares, c.want) || deref(result.FolderTrustFolder) != folder {
				t.Errorf("%s: keys %q, result %+v", c.name, keys, result)
			}
			if c.why == "below" && !strings.Contains(result.Message, "a folder below it holds") {
				t.Errorf("%s: %q", c.name, result.Message)
			}
		}
		// Other names, however deep, are not reasons.
		folder := project(t)
		place(t, folder, "src/a/b/c/main.go", ".git/HEAD", "docs/claude.md", "x/.mcp.json.bak", "y/.claudex/")
		if result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder)); result.Code != "ok" || len(keys) != 2 {
			t.Fatalf("other names: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-335] a .claude or an .mcp.json spelled in any letter case counts, below and in the folder", func(t *testing.T) {
		for _, c := range []struct {
			name, why string
			files     []string
			want      []string
		}{
			{"a child's .Claude settings", "below", []string{"c/.Claude/settings.json"}, []string{"settings"}},
			{"a grandchild's .MCP.json", "below", []string{"c/d/.MCP.json"}, []string{"mcp"}},
			{"a child's .cLaUdE file", "below", []string{"c/.cLaUdE"}, []string{"settings"}},
			{"a .CLAUDE folder in the folder", "", []string{".CLAUDE/"}, []string{"settings"}},
			{"a .Mcp.Json in the folder", "", []string{".Mcp.Json"}, []string{"mcp"}},
		} {
			folder := project(t)
			place(t, folder, c.files...)
			result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder))
			if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || deref(result.FolderTrustWhy) != c.why ||
				!slices.Equal(result.FolderTrustDeclares, c.want) {
				t.Errorf("%s: keys %q, result %+v", c.name, keys, result)
			}
		}
		// Only the case is ignored: a name that differs otherwise is still not a reason.
		folder := project(t)
		place(t, folder, "a/.claudes/", "b/.mcp.jsonx", "c/_claude/")
		if result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder)); result.Code != "ok" || len(keys) != 2 {
			t.Fatalf("near names: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-338] the look goes into folders whose names start with a dot", func(t *testing.T) {
		for _, files := range [][]string{{".cache/.claude/settings.json"}, {".hidden/deeper/.mcp.json"}, {".git/hooks/.claude/"}} {
			folder := project(t)
			place(t, folder, files...)
			result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder))
			if result.Code != "START_WAITING" || len(keys) != 0 || deref(result.FolderTrustWhy) != "below" || len(result.FolderTrustDeclares) != 1 {
				t.Errorf("%q: keys %q, result %+v", files, keys, result)
			}
		}
	})

	t.Run("[TC-PDAGENT-313] a look that reaches its bound waits, and the bound is what was measured", func(t *testing.T) {
		if lookBelowEntries != 2000 || lookBelowFor != 250*time.Millisecond {
			t.Fatalf("the bound moved from what was measured: %d entries, %s", lookBelowEntries, lookBelowFor)
		}
		folder := project(t)
		for i := range 30 {
			place(t, folder, filepath.Join("d"+strconv.Itoa(i), "f"))
		}
		if look := lookBelow(folder, 59, time.Minute); look.unlooked != "the look below it stopped at 59 entries" {
			t.Fatalf("59 entries: %+v", look)
		}
		if look := lookBelow(folder, 60, time.Minute); look.unlooked != "" {
			t.Fatalf("60 entries: %+v", look)
		}
		if look := lookBelow(folder, 60, 0); !strings.HasPrefix(look.unlooked, "the look below it took longer than") {
			t.Fatalf("no time: %+v", look)
		}
		// What was found before the bound still says why.
		place(t, folder, "d0/.mcp.json")
		if look := lookBelow(folder, 59, time.Minute); !slices.Equal(look.below, []string{"mcp"}) {
			t.Fatalf("found before the bound: %+v", look)
		}
		big := project(t)
		for i := range lookBelowEntries + 1 {
			place(t, big, "f"+strconv.Itoa(i))
		}
		result, keys := startIn(t, big, trustQuestion(t, "cl-folder-trust", big))
		if result.Code != "START_WAITING" || len(keys) != 0 || deref(result.FolderTrustWhy) != "unlooked" || len(result.FolderTrustDeclares) != 0 ||
			!strings.Contains(result.Message, "stopped at 2000 entries") {
			t.Fatalf("past the bound: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-314] a link below to a folder waits, the look does not follow it; a link to a file and a broken one do not", func(t *testing.T) {
		elsewhere := physicalDir(t)
		place(t, elsewhere, ".claude/settings.json", "file")
		folder := project(t)
		if err := os.Symlink(elsewhere, filepath.Join(folder, "linked")); err != nil {
			t.Fatal(err)
		}
		result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder))
		if result.Code != "START_WAITING" || len(keys) != 0 || deref(result.FolderTrustWhy) != "unlooked" || !strings.Contains(result.Message, "a link below it leads to a folder") {
			t.Fatalf("a link to a folder: keys %q, result %+v", keys, result)
		}
		files := project(t)
		if err := os.Symlink(filepath.Join(elsewhere, "file"), filepath.Join(files, "to-file")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(elsewhere, "gone"), filepath.Join(files, "broken")); err != nil {
			t.Fatal(err)
		}
		if result, keys := startIn(t, files, trustQuestion(t, "cl-folder-trust", files)); result.Code != "ok" || len(keys) != 2 {
			t.Fatalf("links to a file and to nothing: keys %q, result %+v", keys, result)
		}
	})
}

func TestDispatchStartFolderTrustReported(t *testing.T) {
	_, project := ownHome(t)

	t.Run("[TC-PDAGENT-315] the folder judged is the resolved one, reported when the start answers and when it waits", func(t *testing.T) {
		target := project(t)
		link := filepath.Join(project(t), "link")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		// The CLI names the physical folder (measured with 2.1.346).
		result, keys := startIn(t, link, trustQuestion(t, "cl-folder-trust", target))
		if result.Code != "ok" || len(keys) != 2 || !result.FolderTrustAccepted || deref(result.FolderTrustFolder) != target {
			t.Fatalf("through a link: keys %q, result %+v", keys, result)
		}
		data, err := json.Marshal(result)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(data), `"folderTrustFolder":`+quoted(t, target)) || strings.Contains(string(data), `"folderTrustWhy"`) {
			t.Fatalf("on the wire: %s", data)
		}
		place(t, target, "c/.mcp.json")
		if result, _ := startIn(t, link, trustQuestion(t, "cl-folder-trust", target)); deref(result.FolderTrustFolder) != target || result.FolderTrustAccepted {
			t.Fatalf("waiting through a link: %+v", result)
		}
	})

	t.Run("[TC-PDAGENT-316] a folder the result cannot name is not answered, and the agent never reports one the server refuses", func(t *testing.T) {
		var table struct {
			Rows []struct {
				Name, Folder  string
				Agent, Server bool
			}
		}
		data, err := os.ReadFile(filepath.Join("testdata", "folder-trust-folder-values.json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, &table); err != nil {
			t.Fatal(err)
		}
		for _, row := range table.Rows {
			if got := reportableFolder(row.Folder); got != row.Agent || (got && !row.Server) {
				t.Errorf("%s: reportable %v, the table says agent %v, server %v", row.Name, got, row.Agent, row.Server)
			}
		}
		hidden := filepath.Join(project(t), "a‮b")
		if err := os.Mkdir(hidden, 0o755); err != nil {
			t.Fatal(err)
		}
		result, keys := startIn(t, hidden, trustQuestion(t, "cl-folder-trust", hidden))
		if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustFolder != nil || !strings.Contains(result.Message, "cannot be put in the record") {
			t.Fatalf("a folder with U+202E: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-317] a question left for another reason names no folder: another folder, or a wording it does not take", func(t *testing.T) {
		folder := project(t)
		other := project(t)
		if result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", other)); len(keys) != 0 || result.FolderTrustFolder != nil || result.FolderTrustWhy != nil {
			t.Fatalf("another folder: keys %q, result %+v", keys, result)
		}
		lines := recordedScreen(t, "cl-folder-trust", folder)
		for i, line := range lines {
			lines[i] = strings.Replace(line, "Quick safety check", "A newer check", 1)
		}
		if result, keys := startIn(t, folder, newStage(lines, "No, exit", "Yes, I trust this folder")); len(keys) != 0 || result.FolderTrustFolder != nil {
			t.Fatalf("a wording it does not take: keys %q, result %+v", keys, result)
		}
	})
}
func TestDispatchStartJudges(t *testing.T) {
	home, project := ownHome(t)
	judge := startConsent{bypassWarning: true, folderTrust: true, judge: true}

	t.Run("[TC-PDAGENT-309] a start that judges presses nothing at the folder question and says what a start with the consent would do", func(t *testing.T) {
		folder := project(t)
		result, keys := startWith(t, folder, judge, trustQuestion(t, "cl-folder-trust", folder), warningStage(t))
		if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || deref(result.FolderTrustFolder) != folder ||
			result.FolderTrustWhy != nil || len(result.FolderTrustDeclares) != 0 || result.BypassWarningWouldAccept != nil ||
			!strings.Contains(result.Message, "a start with the consent would answer it; this one only judges") {
			t.Fatalf("would answer: keys %q, result %+v", keys, result)
		}
		place(t, folder, "c/.claude/settings.json")
		if result, keys := startWith(t, folder, judge, trustQuestion(t, "cl-folder-trust", folder)); len(keys) != 0 || deref(result.FolderTrustWhy) != "below" || deref(result.FolderTrustFolder) != folder ||
			!strings.Contains(result.Message, "a folder below it holds") {
			t.Fatalf("would wait: keys %q, result %+v", keys, result)
		}
		if result, keys := startWith(t, home, judge, homeQuestion(t, home)); len(keys) != 0 || deref(result.FolderTrustWhy) != "home" {
			t.Fatalf("the home folder: keys %q, result %+v", keys, result)
		}
		// Another folder named: nothing said about what a start would do.
		other := project(t)
		if result, keys := startWith(t, other, judge, trustQuestion(t, "cl-folder-trust", folder)); len(keys) != 0 || result.FolderTrustFolder != nil {
			t.Fatalf("another folder: keys %q, result %+v", keys, result)
		}
		// The dispatch's field is the judge, with both consents to judge with; the accept fields beside it change nothing.
		for _, command := range []protocol.AgentDispatch{
			{JudgeStartQuestions: true},
			{JudgeStartQuestions: true, AcceptFolderTrust: true, AcceptBypassWarning: true},
		} {
			if got := startConsentOf(command); got != judge {
				t.Errorf("%+v: %+v", command, got)
			}
		}
		if got := startConsentOf(protocol.AgentDispatch{AcceptFolderTrust: true}); got != (startConsent{folderTrust: true}) {
			t.Errorf("accept alone: %+v", got)
		}
	})

	t.Run("[TC-PDAGENT-321] a start that judges presses nothing at the bypass warning and says a start with the consent would accept it", func(t *testing.T) {
		folder := project(t)
		result, keys := startWith(t, folder, judge, warningStage(t))
		if result.Code != "START_WAITING" || len(keys) != 0 || result.BypassWarningAccepted || result.BypassWarningWouldAccept == nil || !*result.BypassWarningWouldAccept ||
			result.FolderTrustFolder != nil {
			t.Fatalf("the warning: keys %q, result %+v", keys, result)
		}
		data, err := json.Marshal(result)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(data), `"bypassWarningWouldAccept":true`) {
			t.Fatalf("on the wire: %s", data)
		}
		// Without the judge the warning is pressed as before, and the result says nothing of judging.
		result, keys = startWith(t, folder, startConsent{bypassWarning: true}, warningStage(t))
		if result.Code != "ok" || len(keys) == 0 || !result.BypassWarningAccepted || result.BypassWarningWouldAccept != nil {
			t.Fatalf("a real start: keys %q, result %+v", keys, result)
		}
	})
}
