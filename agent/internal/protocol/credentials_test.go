package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

const (
	testSyncID     = "7b2f9c10-4d3e-4a5b-9c6d-1e2f3a4b5c6d"
	testCredential = "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"
	testRevision   = "5d6e7f80-1a2b-4c3d-8e4f-5a6b7c8d9e0f"
)

func TestCredentialFrames(t *testing.T) {
	t.Run("[TC-PDHOST-106] a refused frame never says the value in its error, which is logged", func(t *testing.T) {
		const secret = "s3cr3t-\U0001F511-value"
		item := func(change func(map[string]any)) map[string]any {
			one := map[string]any{"id": testCredential, "revision": testRevision, "kind": "file", "path": "a", "replace": true, "value": secret}
			change(one)
			return one
		}
		for name, change := range map[string]func(map[string]any){
			"too long":     func(one map[string]any) { one["value"] = strings.Repeat(secret, 2000) },
			"not a text":   func(one map[string]any) { one["value"] = []string{secret} },
			"another kind": func(one map[string]any) { one["kind"] = "later" },
			"no id":        func(one map[string]any) { delete(one, "id") },
			"no revision":  func(one map[string]any) { one["revision"] = "1" },
			"no replace":   func(one map[string]any) { delete(one, "replace") },
		} {
			raw, err := json.Marshal(map[string]any{"type": "credentials", "credentials": map[string]any{"syncId": testSyncID, "items": []any{item(change)}}})
			if err != nil {
				t.Fatal(err)
			}
			_, err = DecodeDownstream(raw)
			if err == nil {
				t.Errorf("%s: accepted", name)
			} else if strings.Contains(err.Error(), "s3cr3t") {
				t.Errorf("%s: the error carries the value: %.300s", name, err)
			}
		}
	})

	t.Run("[TC-PDHOST-106] a hello that says nothing of credentials leaves the field out", func(t *testing.T) {
		hello := AgentHello{ProtocolVersion: 1, AgentVersion: "0.1.60", Hostname: "build-1", OS: "linux", Arch: "amd64", Capabilities: []AgentCapability{}, Update: AgentUpdateAbility{RestartMode: "none"}}
		raw, err := EncodeUpstream(&HelloFrame{Hello: hello})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "credentials") {
			t.Fatalf("an agent that keeps none speaks of them: %s", raw)
		}
		hello.Credentials = &AgentCredentialAbility{Env: true}
		if raw, err = EncodeUpstream(&HelloFrame{Hello: hello}); err != nil || !strings.Contains(string(raw), `"credentials":{"env":true,"file":false}`) {
			t.Fatalf("%s %v", raw, err)
		}
	})

	t.Run("[TC-PDHOST-106] holding nothing is said, and not being able to say is left out", func(t *testing.T) {
		hello := AgentHello{ProtocolVersion: 1, AgentVersion: "0.1.60", Hostname: "build-1", OS: "linux", Arch: "amd64", Capabilities: []AgentCapability{}, Update: AgentUpdateAbility{RestartMode: "none"}}
		for want, held := range map[string]*[]AgentCredentialHeld{
			`"credentials":{"env":true,"file":true}`:                                     nil,
			`"credentials":{"env":true,"file":true,"held":[]}`:                           {},
			`"held":[{"id":"` + testCredential + `","revision":"` + testRevision + `"}]`: {{ID: testCredential, Revision: testRevision}},
		} {
			hello.Credentials = &AgentCredentialAbility{Env: true, File: true, Held: held}
			raw, err := EncodeUpstream(&HelloFrame{Hello: hello})
			if err != nil || !strings.Contains(string(raw), want) {
				t.Errorf("%s (%v), want %s", raw, err, want)
			}
		}
	})

	t.Run("[TC-PDHOST-106] an answer without a code leaves it out", func(t *testing.T) {
		raw, err := EncodeUpstream(&CredentialStateFrame{State: AgentCredentialState{SyncID: testSyncID, Items: []AgentCredentialItemState{{ID: testCredential, Revision: testRevision, State: "applied"}}}})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "code") {
			t.Fatalf("%s", raw)
		}
	})
}
