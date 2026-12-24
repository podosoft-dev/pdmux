package protocol

// Does the generated seeder really produce what zod produces?
//
// The interesting failures are not "a default is wrong" — they are "a default is
// INVISIBLE". `.default({})` on an object serialises as a literal `{}` with the
// nested values nowhere in the document, and a `default` sitting next to a `$ref`
// is a keyword a JSON-Schema validator is REQUIRED to ignore. So neither the
// schema nor the validator can tell you that `agentHello.update` should arrive as
// `{canRestart: false, restartMode: "none"}`. Only resolving it by type does.
//
// These tests therefore re-derive the expected defaults from the schema
// themselves — recursively, and without reusing a line of the generator — and
// compare against what the package actually produces. The registry below is
// written out by hand for the same reason: if it were derived, a new `$def` would
// be missing from both sides at once and the test would pass.

import (
	"encoding/json"
	"reflect"
	"testing"
)

// objectUnderTest gives the two ways a value of a contract type comes into
// existence: decoded from a frame that omitted every optional key, and built in
// Go through the generated constructor. Both must land on the same value —
// otherwise the agent normalises its own frames differently from the ones it
// reads.
type objectUnderTest struct {
	zero   func() any // pointer to a zero value, to unmarshal `{}` into
	seeded func() any // the NewXxx constructor
}

var objectDefs = map[string]objectUnderTest{
	"agentLocalRequest":       {func() any { return new(AgentLocalRequest) }, func() any { v := NewAgentLocalRequest(); return &v }},
	"agentLocalResult":        {func() any { return new(AgentLocalResult) }, func() any { v := NewAgentLocalResult(); return &v }},
	"localClaim":              {func() any { return new(LocalClaim) }, func() any { v := NewLocalClaim(); return &v }},
	"localClaimCheck":         {func() any { return new(LocalClaimCheck) }, func() any { v := NewLocalClaimCheck(); return &v }},
	"localClaimCheckResult":   {func() any { return new(LocalClaimCheckResult) }, func() any { v := NewLocalClaimCheckResult(); return &v }},
	"localClaimOverlap":       {func() any { return new(LocalClaimOverlap) }, func() any { v := NewLocalClaimOverlap(); return &v }},
	"localClaimPair":          {func() any { return new(LocalClaimPair) }, func() any { v := NewLocalClaimPair(); return &v }},
	"localClaimRelease":       {func() any { return new(LocalClaimRelease) }, func() any { v := NewLocalClaimRelease(); return &v }},
	"localClaimReleaseResult": {func() any { return new(LocalClaimReleaseResult) }, func() any { v := NewLocalClaimReleaseResult(); return &v }},
	"localClaimSet":           {func() any { return new(LocalClaimSet) }, func() any { v := NewLocalClaimSet(); return &v }},
	"localClaimSetResult":     {func() any { return new(LocalClaimSetResult) }, func() any { v := NewLocalClaimSetResult(); return &v }},
	"localConversation":       {func() any { return new(LocalConversation) }, func() any { v := NewLocalConversation(); return &v }},
	"localConversationResult": {func() any { return new(LocalConversationResult) }, func() any { v := NewLocalConversationResult(); return &v }},
	"localGrantCheck":         {func() any { return new(LocalGrantCheck) }, func() any { v := NewLocalGrantCheck(); return &v }},
	"localGrantCheckResult":   {func() any { return new(LocalGrantCheckResult) }, func() any { v := NewLocalGrantCheckResult(); return &v }},
	"localNote":               {func() any { return new(LocalNote) }, func() any { v := NewLocalNote(); return &v }},
	"localNoteAck":            {func() any { return new(LocalNoteAck) }, func() any { v := NewLocalNoteAck(); return &v }},
	"localNoteAckResult":      {func() any { return new(LocalNoteAckResult) }, func() any { v := NewLocalNoteAckResult(); return &v }},
	"localNoteList":           {func() any { return new(LocalNoteList) }, func() any { v := NewLocalNoteList(); return &v }},
	"localNoteListResult":     {func() any { return new(LocalNoteListResult) }, func() any { v := NewLocalNoteListResult(); return &v }},
	"localNoteSend":           {func() any { return new(LocalNoteSend) }, func() any { v := NewLocalNoteSend(); return &v }},
	"localNoteSendResult":     {func() any { return new(LocalNoteSendResult) }, func() any { v := NewLocalNoteSendResult(); return &v }},
	"localNoteTarget":         {func() any { return new(LocalNoteTarget) }, func() any { v := NewLocalNoteTarget(); return &v }},
	"localNoteTargets":        {func() any { return new(LocalNoteTargets) }, func() any { v := NewLocalNoteTargets(); return &v }},
	"localNoteTargetEntry":    {func() any { return new(LocalNoteTargetEntry) }, func() any { v := NewLocalNoteTargetEntry(); return &v }},
	"localNoteTargetsResult":  {func() any { return new(LocalNoteTargetsResult) }, func() any { v := NewLocalNoteTargetsResult(); return &v }},
	"localNoteReceiver":       {func() any { return new(LocalNoteReceiver) }, func() any { v := NewLocalNoteReceiver(); return &v }},
	"localNoteSent":           {func() any { return new(LocalNoteSent) }, func() any { v := NewLocalNoteSent(); return &v }},
	"localNoteFate":           {func() any { return new(LocalNoteFate) }, func() any { v := NewLocalNoteFate(); return &v }},
	"localNoteSentResult":     {func() any { return new(LocalNoteSentResult) }, func() any { v := NewLocalNoteSentResult(); return &v }},
	"localSession":            {func() any { return new(LocalSession) }, func() any { v := NewLocalSession(); return &v }},
	"fsTransferEntry":         {func() any { return new(FsTransferEntry) }, func() any { v := NewFsTransferEntry(); return &v }},
	"fsTransferRequest":       {func() any { return new(FsTransferRequest) }, func() any { v := NewFsTransferRequest(); return &v }},
	"fsTransferResult":        {func() any { return new(FsTransferResult) }, func() any { v := NewFsTransferResult(); return &v }},
	"agentCloudflaredConfig":  {func() any { return new(AgentCloudflaredConfig) }, func() any { v := NewAgentCloudflaredConfig(); return &v }},
	"agentConfig":             {func() any { return new(AgentConfig) }, func() any { v := NewAgentConfig(); return &v }},
	"agentConnectorAbility":   {func() any { return new(AgentConnectorAbility) }, func() any { v := NewAgentConnectorAbility(); return &v }},
	"agentAiCliAbility":       {func() any { return new(AgentAiCliAbility) }, func() any { v := NewAgentAiCliAbility(); return &v }},
	"agentAiCliState":         {func() any { return new(AgentAiCliState) }, func() any { v := NewAgentAiCliState(); return &v }},
	"agentAiClis":             {func() any { return new(AgentAiClis) }, func() any { v := NewAgentAiClis(); return &v }},
	"agentCredentialAbility":  {func() any { return new(AgentCredentialAbility) }, func() any { v := NewAgentCredentialAbility(); return &v }},
	"agentCredentialState":    {func() any { return new(AgentCredentialState) }, func() any { v := NewAgentCredentialState(); return &v }},
	"agentCredentials":        {func() any { return new(AgentCredentials) }, func() any { v := NewAgentCredentials(); return &v }},
	"agentTerminalAbility":    {func() any { return new(AgentTerminalAbility) }, func() any { v := NewAgentTerminalAbility(); return &v }},
	"agentDiagnostic":         {func() any { return new(AgentDiagnostic) }, func() any { v := NewAgentDiagnostic(); return &v }},
	"agentHello":              {func() any { return new(AgentHello) }, func() any { v := NewAgentHello(); return &v }},
	"agentServiceConfig":      {func() any { return new(AgentServiceConfig) }, func() any { v := NewAgentServiceConfig(); return &v }},
	"agentExec":               {func() any { return new(AgentExec) }, func() any { v := NewAgentExec(); return &v }},
	"agentCommandAbility":     {func() any { return new(AgentCommandAbility) }, func() any { v := NewAgentCommandAbility(); return &v }},
	"agentJobStart":           {func() any { return new(AgentJobStart) }, func() any { v := NewAgentJobStart(); return &v }},
	"agentJobState":           {func() any { return new(AgentJobState) }, func() any { v := NewAgentJobState(); return &v }},
	"agentDispatch":           {func() any { return new(AgentDispatch) }, func() any { v := NewAgentDispatch(); return &v }},
	"dispatchResult":          {func() any { return new(DispatchResult) }, func() any { v := NewDispatchResult(); return &v }},
	"sessionCheck":            {func() any { return new(SessionCheck) }, func() any { v := NewSessionCheck(); return &v }},
	"sessionCheckResult":      {func() any { return new(SessionCheckResult) }, func() any { v := NewSessionCheckResult(); return &v }},
	"sessionCheckRule":        {func() any { return new(SessionCheckRule) }, func() any { v := NewSessionCheckRule(); return &v }},
	"sessionCheckInput":       {func() any { return new(SessionCheckInput) }, func() any { v := NewSessionCheckInput(); return &v }},
	"sessionCheckVerdict":     {func() any { return new(SessionCheckVerdict) }, func() any { v := NewSessionCheckVerdict(); return &v }},
	"agentUpdate":             {func() any { return new(AgentUpdate) }, func() any { v := NewAgentUpdate(); return &v }},
	"agentUpdateAbility":      {func() any { return new(AgentUpdateAbility) }, func() any { v := NewAgentUpdateAbility(); return &v }},
	"agentUsage":              {func() any { return new(AgentUsage) }, func() any { v := NewAgentUsage(); return &v }},
	"commitDetail":            {func() any { return new(CommitDetail) }, func() any { v := NewCommitDetail(); return &v }},
	"cloudflaredStatus":       {func() any { return new(CloudflaredStatus) }, func() any { v := NewCloudflaredStatus(); return &v }},
	"diffFile":                {func() any { return new(DiffFile) }, func() any { v := NewDiffFile(); return &v }},
	"gitCommit":               {func() any { return new(GitCommit) }, func() any { v := NewGitCommit(); return &v }},
	"gitHead":                 {func() any { return new(GitHead) }, func() any { v := NewGitHead(); return &v }},
	"gitRef":                  {func() any { return new(GitRef) }, func() any { v := NewGitRef(); return &v }},
	"gitRemoteCheck":          {func() any { return new(GitRemoteCheck) }, func() any { v := NewGitRemoteCheck(); return &v }},
	"gitRemoteRef":            {func() any { return new(GitRemoteRef) }, func() any { v := NewGitRemoteRef(); return &v }},
	"gitBlob":                 {func() any { return new(GitBlob) }, func() any { v := NewGitBlob(); return &v }},
	"gitTree":                 {func() any { return new(GitTree) }, func() any { v := NewGitTree(); return &v }},
	"gitTreeEntry":            {func() any { return new(GitTreeEntry) }, func() any { v := NewGitTreeEntry(); return &v }},
	"fsDir":                   {func() any { return new(FsDir) }, func() any { v := NewFsDir(); return &v }},
	"fsEntry":                 {func() any { return new(FsEntry) }, func() any { v := NewFsEntry(); return &v }},
	"fsFile":                  {func() any { return new(FsFile) }, func() any { v := NewFsFile(); return &v }},
	"fsChunk":                 {func() any { return new(FsChunk) }, func() any { v := NewFsChunk(); return &v }},
	"fsWrote":                 {func() any { return new(FsWrote) }, func() any { v := NewFsWrote(); return &v }},
	"fsRemoved":               {func() any { return new(FsRemoved) }, func() any { v := NewFsRemoved(); return &v }},
	"fsResolved":              {func() any { return new(FsResolved) }, func() any { v := NewFsResolved(); return &v }},
	"fsResolvedEntry":         {func() any { return new(FsResolvedEntry) }, func() any { v := NewFsResolvedEntry(); return &v }},
	"gitStatusFile":           {func() any { return new(GitStatusFile) }, func() any { v := NewGitStatusFile(); return &v }},
	"gitUncommitted":          {func() any { return new(GitUncommitted) }, func() any { v := NewGitUncommitted(); return &v }},
	"heartbeat":               {func() any { return new(Heartbeat) }, func() any { v := NewHeartbeat(); return &v }},
	"listener":                {func() any { return new(Listener) }, func() any { v := NewListener(); return &v }},
	"aiProfile":               {func() any { return new(AiProfile) }, func() any { v := NewAiProfile(); return &v }},
	"aiProfileAnswers":        {func() any { return new(AiProfileAnswers) }, func() any { v := NewAiProfileAnswers(); return &v }},
	"aiProfileDialog":         {func() any { return new(AiProfileDialog) }, func() any { v := NewAiProfileDialog(); return &v }},
	"aiProfileLaunch":         {func() any { return new(AiProfileLaunch) }, func() any { v := NewAiProfileLaunch(); return &v }},
	"aiProfilePermission":     {func() any { return new(AiProfilePermission) }, func() any { v := NewAiProfilePermission(); return &v }},
	"aiProfileBox":            {func() any { return new(AiProfileBox) }, func() any { v := NewAiProfileBox(); return &v }},
	"aiProfileRule":           {func() any { return new(AiProfileRule) }, func() any { v := NewAiProfileRule(); return &v }},
	"aiProgram":               {func() any { return new(AiProgram) }, func() any { v := NewAiProgram(); return &v }},
	"aiPrograms":              {func() any { return new(AiPrograms) }, func() any { v := NewAiPrograms(); return &v }},
	"hookProgram":             {func() any { return new(HookProgram) }, func() any { v := NewHookProgram(); return &v }},
	"hookState":               {func() any { return new(HookState) }, func() any { v := NewHookState(); return &v }},
	"muxActivity":             {func() any { return new(MuxActivity) }, func() any { v := NewMuxActivity(); return &v }},
	"muxAsk":                  {func() any { return new(MuxAsk) }, func() any { v := NewMuxAsk(); return &v }},
	"muxBackground":           {func() any { return new(MuxBackground) }, func() any { v := NewMuxBackground(); return &v }},
	"muxConversation":         {func() any { return new(MuxConversation) }, func() any { v := NewMuxConversation(); return &v }},
	"muxHumanInput":           {func() any { return new(MuxHumanInput) }, func() any { v := NewMuxHumanInput(); return &v }},
	"muxSession":              {func() any { return new(MuxSession) }, func() any { v := NewMuxSession(); return &v }},
	"sessionNotice":           {func() any { return new(SessionNotice) }, func() any { v := NewSessionNotice(); return &v }},
	"repoSnapshot":            {func() any { return new(RepoSnapshot) }, func() any { v := NewRepoSnapshot(); return &v }},
	"resource":                {func() any { return new(Resource) }, func() any { v := NewResource(); return &v }},
	"serviceProbe":            {func() any { return new(ServiceProbe) }, func() any { v := NewServiceProbe(); return &v }},
	"terminalTarget":          {func() any { return new(TerminalTarget) }, func() any { v := NewTerminalTarget(); return &v }},
	"execContext":             {func() any { return new(ExecContext) }, func() any { v := NewExecContext(); return &v }},
	"execOutput":              {func() any { return new(ExecOutput) }, func() any { v := NewExecOutput(); return &v }},
	"execResult":              {func() any { return new(ExecResult) }, func() any { v := NewExecResult(); return &v }},
	"updateStatus":            {func() any { return new(UpdateStatus) }, func() any { v := NewUpdateStatus(); return &v }},
	"usageWindow":             {func() any { return new(UsageWindow) }, func() any { v := NewUsageWindow(); return &v }},
	"workingDiff":             {func() any { return new(WorkingDiff) }, func() any { v := NewWorkingDiff(); return &v }},
}

func TestGeneratedDefaults(t *testing.T) {
	defs := schemaDefs(t)

	t.Run("[TC-PDAGENT-047] the registry covers exactly the object types in the contract", func(t *testing.T) {
		// Without this the whole file is only as complete as somebody's memory: a
		// new zod object would simply never be exercised.
		for name, def := range defs {
			if def["type"] != "object" {
				continue
			}
			if _, ok := objectDefs[name]; !ok {
				t.Errorf("$defs/%s is an object in the contract but is not tested here", name)
			}
		}
		for name := range objectDefs {
			if _, ok := defs[name]; !ok {
				t.Errorf("%s is tested here but is no longer in the contract", name)
			}
		}
	})

	t.Run("[TC-PDAGENT-047] decoding a frame that omits every optional key applies every default", func(t *testing.T) {
		for name, subject := range objectDefs {
			want := expectedDefaults(t, defs, defs[name])
			value := subject.zero()
			if err := json.Unmarshal([]byte(`{}`), value); err != nil {
				t.Fatalf("%s: unmarshalling an empty object: %v", name, err)
			}
			assertDefaults(t, name+" (decoded from {})", want, value)
		}
	})

	t.Run("[TC-PDAGENT-047] the generated constructor produces the same value as decoding", func(t *testing.T) {
		// A frame the agent BUILDS has to normalise like a frame it READS: this is
		// the direction where a nil slice turns into `null` and the server drops
		// the whole frame.
		for name, subject := range objectDefs {
			want := expectedDefaults(t, defs, defs[name])
			assertDefaults(t, name+" (from its constructor)", want, subject.seeded())
		}
	})

	t.Run("[TC-PDAGENT-047] a nested object default resolves to that type's defaults, not to {}", func(t *testing.T) {
		// The trap this whole generator exists for. The schema literally says
		// `"default": {}`, so a seeder that copies the JSON value leaves
		// restartMode at Go's zero "" — which is not a legal value of the enum and
		// is not what the server stores for every agent built before remote update.
		frame, err := DecodeUpstream([]byte(`{
			"type": "hello",
			"hello": {
				"protocolVersion": 1, "agentVersion": "0.1.0",
				"hostname": "h", "os": "linux", "arch": "amd64"
			}
		}`))
		if err != nil {
			t.Fatalf("decoding a hello without `update`: %v", err)
		}
		hello, ok := frame.(*HelloFrame)
		if !ok {
			t.Fatalf("decoded %T, want *HelloFrame", frame)
		}
		if hello.Hello.Update.RestartMode != RestartNone {
			t.Errorf("update.restartMode = %q, want %q", hello.Hello.Update.RestartMode, RestartNone)
		}
		if hello.Hello.Update.CanRestart {
			t.Error("update.canRestart = true, want false: an agent that never announced the ability cannot be restarted")
		}
		if hello.Hello.Capabilities == nil {
			t.Error("capabilities is nil, so it would marshal as null and the host would never register")
		}
	})

	t.Run("[TC-PDAGENT-047] defaults reach elements nested inside slices", func(t *testing.T) {
		// A top-level pre-seed cannot do this: the elements do not exist until the
		// decoder creates them. `x`/`y` default to a SPACE, and " M" (unstaged
		// modification) is a different fact from "M ".
		frame, err := DecodeUpstream([]byte(`{
			"type": "repos", "ts": 1784000000,
			"repos": [{
				"path": "/srv/pdmux", "name": "pdmux", "ts": 1784000000,
				"uncommitted": { "files": [ { "path": "a.ts", "y": "M" } ] }
			}]
		}`))
		if err != nil {
			t.Fatalf("decoding: %v", err)
		}
		repos, ok := frame.(*ReposFrame)
		if !ok {
			t.Fatalf("decoded %T, want *ReposFrame", frame)
		}
		snapshot := repos.Repos[0]
		file := snapshot.Uncommitted.Files[0]
		if file.X != " " || file.Y != "M" {
			t.Errorf("status letters = %q/%q, want %q/%q", file.X, file.Y, " ", "M")
		}
		// The snapshot is itself a slice element, so its own non-zero and slice
		// defaults are the same question one level up.
		if snapshot.Limit != 300 {
			t.Errorf("limit = %d, want 300: a repo the agent has only just found falls back to the contract's window", snapshot.Limit)
		}
		if snapshot.Commits == nil || snapshot.Refs == nil || snapshot.Details == nil {
			t.Error("a slice default inside a slice element is nil, so it would marshal as null")
		}
	})

	t.Run("[TC-PDAGENT-047] a key the contract leaves absent stays absent", func(t *testing.T) {
		// The mirror image of every other case here: `label` and `session` have no
		// default at all, so zod leaves the KEY MISSING. Sending "" instead is a
		// different normalised frame.
		window := NewUsageWindow()
		window.Key = "session"
		encoded, err := json.Marshal(window)
		if err != nil {
			t.Fatal(err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(encoded, &decoded); err != nil {
			t.Fatal(err)
		}
		if _, present := decoded["label"]; present {
			t.Errorf("usageWindow carries a `label` key it was never given: %s", encoded)
		}
		if _, present := decoded["usedPct"]; !present {
			t.Errorf("usageWindow dropped `usedPct`, which defaults to null and must travel: %s", encoded)
		}
	})
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

func schemaDefs(t *testing.T) map[string]map[string]any {
	t.Helper()
	var document struct {
		Defs map[string]map[string]any `json:"$defs"`
	}
	if err := json.Unmarshal(SchemaJSON(), &document); err != nil {
		t.Fatalf("reading the embedded contract: %v", err)
	}
	if len(document.Defs) == 0 {
		t.Fatal("the embedded contract has no $defs")
	}
	return document.Defs
}

// expectedDefaults derives, straight from the schema, the value every defaulted
// property must hold when the key is absent — resolving an object default to the
// referenced type's own defaults rather than to the `{}` the document shows.
func expectedDefaults(t *testing.T, defs map[string]map[string]any, def map[string]any) map[string]any {
	t.Helper()
	out := map[string]any{}
	properties, _ := def["properties"].(map[string]any)
	for name, raw := range properties {
		property, _ := raw.(map[string]any)
		value, ok := property["default"]
		if !ok {
			continue
		}
		if object, isObject := value.(map[string]any); isObject && len(object) == 0 {
			ref, isRef := property["$ref"].(string)
			if !isRef {
				t.Fatalf("property %s defaults to {} but references nothing", name)
			}
			out[name] = expectedDefaults(t, defs, defs[refName(t, ref)])
			continue
		}
		out[name] = value
	}
	return out
}

func refName(t *testing.T, ref string) string {
	t.Helper()
	const prefix = "#/$defs/"
	if len(ref) <= len(prefix) || ref[:len(prefix)] != prefix {
		t.Fatalf("unexpected $ref %q", ref)
	}
	return ref[len(prefix):]
}

// assertDefaults compares the defaulted keys of a marshalled value against the
// schema. Comparing after a round trip through JSON is deliberate: it is the wire
// bytes the two languages have to agree on, not the Go representation.
func assertDefaults(t *testing.T, what string, want map[string]any, value any) {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("%s: %v", what, err)
	}
	var got map[string]any
	if err := json.Unmarshal(encoded, &got); err != nil {
		t.Fatalf("%s: %v", what, err)
	}
	for key, expected := range want {
		actual, present := got[key]
		if !present {
			t.Errorf("%s: %s is missing; the contract defaults it to %s", what, key, mustJSON(expected))
			continue
		}
		if !reflect.DeepEqual(actual, expected) {
			t.Errorf("%s: %s = %s, want %s", what, key, mustJSON(actual), mustJSON(expected))
		}
	}
}

func mustJSON(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		return "<unencodable>"
	}
	return string(encoded)
}
