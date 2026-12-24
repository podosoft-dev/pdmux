package protocol

import (
	"strings"
	"testing"
)

func TestAiCliFrames(t *testing.T) {
	t.Run("[TC-PDHOST-121] a hello that says nothing of AI CLIs leaves the field out", func(t *testing.T) {
		hello := AgentHello{ProtocolVersion: 1, AgentVersion: "0.1.60", Hostname: "build-1", OS: "linux", Arch: "amd64", Capabilities: []AgentCapability{}, Update: AgentUpdateAbility{RestartMode: "none"}}
		raw, err := EncodeUpstream(&HelloFrame{Hello: hello})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "aiClis") {
			t.Fatalf("an agent that installs none speaks of them: %s", raw)
		}
		hello.AiClis = &AgentAiCliAbility{Install: true}
		if raw, err = EncodeUpstream(&HelloFrame{Hello: hello}); err != nil || !strings.Contains(string(raw), `"aiClis":{"install":true}`) {
			t.Fatalf("%s %v", raw, err)
		}
	})

	t.Run("[TC-PDHOST-121] an answer leaves out what it has nothing to say of", func(t *testing.T) {
		raw, err := EncodeUpstream(&AiCliStateFrame{State: AgentAiCliState{SyncID: testSyncID, Items: []AgentAiCliItemState{{ProgramID: "claude", Revision: testRevision, State: "waiting"}}}})
		if err != nil {
			t.Fatal(err)
		}
		for _, field := range []string{"version", "code", "inUse"} {
			if strings.Contains(string(raw), field) {
				t.Errorf("%s: %s", field, raw)
			}
		}
	})
}
