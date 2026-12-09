package activity

import (
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestBuiltinProfilesCompile(t *testing.T) {
	t.Run("[TC-PDAUTO-006] every built-in profile compiles from the embedded copy", func(t *testing.T) {
		defs, err := protocol.BuiltinAIProfiles()
		if err != nil {
			t.Fatal(err)
		}
		profiles, problems := Compile(defs)
		if len(problems) > 0 || len(profiles) != len(defs) || len(Builtin()) != 4 {
			t.Fatalf("problems = %+v, %d of %d compiled", problems, len(profiles), len(defs))
		}
	})
}

func TestCompile(t *testing.T) {
	t.Run("[TC-PDAUTO-006] a pattern RE2 refuses disables that profile alone, and the built-in of its id stays", func(t *testing.T) {
		bad := `[z-a]`
		profiles, problems := Compile([]protocol.AiProfile{
			{ID: "first", Names: []string{"first"}, Rules: []protocol.AiProfileRule{{State: StateBusy, Pattern: `\bworking\b`}}},
			{ID: "codex", Names: []string{"codex"}, Prompt: &bad},
			// Lookahead is not RE2: a JavaScript habit the agent cannot run.
			{ID: "third", Names: []string{"third"}, Rules: []protocol.AiProfileRule{{State: StateIdle, Pattern: `^(?=> )`}}},
			{ID: "fourth", Names: []string{"fourth"}, Launch: &protocol.AiProfileLaunch{Command: "fourth", Model: []string{}, Permission: []protocol.AiProfilePermission{{Mode: "bypass", Args: []string{"--yes"}}}, EnterDelayMs: 100}},
		})
		ids := []string{}
		for _, profile := range profiles {
			ids = append(ids, profile.ID)
		}
		if strings.Join(ids, ",") != "first,fourth" || len(problems) != 2 || problems[0].ID != "codex" || problems[1].ID != "third" {
			t.Fatalf("compiled %v, problems %+v", ids, problems)
		}
		if !strings.HasPrefix(problems[0].Message, "prompt: ") || !strings.HasPrefix(problems[1].Message, "rule 1: ") {
			t.Fatalf("problems do not say where: %+v", problems)
		}
		if launch := profiles[1].Launch; launch.Model != nil || launch.Permission["bypass"][0] != "--yes" || launch.EnterDelay.Milliseconds() != 100 {
			t.Fatalf("launch = %+v", launch)
		}

		merged := Merge(Builtin(), profiles)
		names := []string{}
		for _, profile := range merged {
			names = append(names, profile.ID)
		}
		if strings.Join(names, ",") != "claude,codex,opencode,gemini,first,fourth" {
			t.Fatalf("merged = %v", names)
		}
		if codex, _ := Match(merged, []string{"codex"}); codex.Prompt == nil || codex.Launch == nil {
			t.Fatal("the built-in codex went with the override that did not compile")
		}
	})

	t.Run("[TC-PDAUTO-006] a server profile with a built-in's id replaces it in place", func(t *testing.T) {
		server, problems := Compile([]protocol.AiProfile{{ID: "gemini", Names: []string{"gemini"}, Rules: []protocol.AiProfileRule{{State: StateIdle, Pattern: `^> `}}}})
		merged := Merge(Builtin(), server)
		if len(problems) != 0 || len(merged) != 4 || merged[3].ID != "gemini" || len(merged[3].Rules) != 1 {
			t.Fatalf("merged = %+v, problems %+v", merged, problems)
		}
	})
}
